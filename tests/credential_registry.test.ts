import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  CREDENTIAL_REGISTRY_PATH,
  CredentialRegistryDriftError,
  CredentialRegistryDuplicateStoreError,
  assertCredentialRegistryInStep,
  credentialRegistryDrift,
  loadCredentialRegistry,
  parseCredentialRegistry,
  type CredentialRegistry,
} from "../lib/credential_registry.ts";
import { SECRET_MANIFEST } from "../lib/secret_manifest.ts";

async function rawRegistry(): Promise<Record<string, unknown>> {
  const raw: unknown = await Bun.file(CREDENTIAL_REGISTRY_PATH).json();
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("registry is not an object");
  }
  return { ...raw };
}

function withoutCredential(
  registry: CredentialRegistry,
  name: string,
): CredentialRegistry {
  const credentials = { ...registry.credentials };
  delete credentials[name];
  return { ...registry, credentials };
}

describe("desk credential registry", () => {
  test("is in step with lib/secret_manifest.ts", async () => {
    const registry = await assertCredentialRegistryInStep();
    for (const secret of SECRET_MANIFEST) {
      expect(
        registry.credentials[String(secret.envName)]?.secretManifest,
      ).toEqual({ keychainName: secret.keychainName });
    }
  });

  test("the checked-in file parses cleanly with every key and list sorted", async () => {
    const text = await Bun.file(CREDENTIAL_REGISTRY_PATH).text();
    const problems: string[] = [];
    parseCredentialRegistry(JSON.parse(text), problems);
    expect(problems).toEqual([]);
  });

  test("a manifest envName missing from the registry is named", async () => {
    const registry = await loadCredentialRegistry();
    const problems = credentialRegistryDrift(
      withoutCredential(registry, "TELEGRAM_BOT_TOKEN"),
    );
    expect(problems).toContain(
      "envName TELEGRAM_BOT_TOKEN is in lib/secret_manifest.ts but not in the registry",
    );
  });

  test("a keychainName that disagrees with the manifest is named", async () => {
    const registry = await loadCredentialRegistry();
    const entry = registry.credentials.F402_PASSWORD;
    if (entry === undefined) throw new Error("F402_PASSWORD missing");
    const drifted: CredentialRegistry = {
      ...registry,
      credentials: {
        ...registry.credentials,
        F402_PASSWORD: {
          ...entry,
          secretManifest: { keychainName: "F402_PASSWORD" },
          storage: entry.storage.filter(
            (s) => s.store !== "keychain:sportsdesk-ops",
          ),
        },
      },
    };
    const problems = credentialRegistryDrift(drifted);
    expect(problems).toContain(
      "F402_PASSWORD: registry keychainName F402_PASSWORD != manifest f402-password",
    );
    expect(problems).toContain(
      "keychainName f402-password (F402_PASSWORD) is not recorded under keychain:com.bookdeskops.sportsdesk or keychain:sportsdesk-ops",
    );
  });

  test("a missing active repo or a false complete claim is named", async () => {
    const registry = await loadCredentialRegistry();
    const { "brendadeeznuts1111/dotfiles": _dropped, ...rest } =
      registry.coverage.activeRepos;
    expect(
      credentialRegistryDrift({
        ...registry,
        coverage: { ...registry.coverage, activeRepos: rest },
      }),
    ).toContain(
      "coverage.activeRepos is missing active repo brendadeeznuts1111/dotfiles",
    );
    expect(
      credentialRegistryDrift({
        ...registry,
        coverage: { ...registry.coverage, status: "complete" },
      }),
    ).toContain("coverage.status is complete but a repo still lists gaps");
  });

  test("a repo outside the active set is named", async () => {
    const registry = await loadCredentialRegistry();
    const entry = registry.credentials.TELEGRAM_BOT_TOKEN;
    if (entry === undefined) throw new Error("TELEGRAM_BOT_TOKEN missing");
    const problems = credentialRegistryDrift({
      ...registry,
      credentials: {
        ...registry.credentials,
        TELEGRAM_BOT_TOKEN: {
          ...entry,
          repos: [...entry.repos, "z/not-active"],
        },
      },
    });
    expect(problems).toContain("repo z/not-active is not an active repo");
  });

  test("an entry claiming the manifest without a manifest envName is named", async () => {
    const registry = await loadCredentialRegistry();
    const problems = credentialRegistryDrift(
      registry,
      SECRET_MANIFEST.slice(1),
    );
    expect(problems).toContain(
      `${String(SECRET_MANIFEST[0]?.envName)}: registry claims secretManifest but lib/secret_manifest.ts has no such envName`,
    );
  });

  test("unsorted properties and value-shaped property names fail parsing", async () => {
    const raw = await rawRegistry();
    const { owner, ...rest } = raw;
    const problems: string[] = [];
    parseCredentialRegistry({ ...rest, owner, value: "x" }, problems);
    expect(problems).toContain("$: properties are not sorted");
    expect(problems).toContain(
      "$.value: property name suggests a value; the registry is names-only",
    );
  });

  test("a credential listing the same store twice fails with CredentialRegistryDuplicateStoreError", async () => {
    // Start from the checked-in JSON and add back the f402-api-token fallback
    // under the canonical document-proxy service, in sorted position.
    const raw = await rawRegistry();
    const credentials = raw.credentials as Record<
      string,
      { storage: { name?: string; store: string }[] }
    >;
    const entry = credentials.F402_API_TOKEN;
    if (entry === undefined) throw new Error("F402_API_TOKEN missing");
    const key = (s: { name?: string; store: string }) =>
      `${s.store}\0${s.name ?? ""}`;
    entry.storage = [
      ...entry.storage,
      {
        name: "f402-api-token",
        store: "keychain:com.bookdeskops.document-proxy",
      },
    ].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
    const problems: string[] = [];
    const duplicated = parseCredentialRegistry(raw, problems);
    expect(problems).toEqual([]);
    if (duplicated === null)
      throw new Error("duplicated registry did not parse");
    expect(credentialRegistryDrift(duplicated)).toContain(
      "CredentialRegistryDuplicateStoreError: F402_API_TOKEN lists store keychain:com.bookdeskops.document-proxy more than once",
    );
    const file = path.join(
      tmpdir(),
      `credential-registry-duplicate-${process.pid}.json`,
    );
    await Bun.write(file, JSON.stringify(raw, null, 2));
    try {
      const error = await assertCredentialRegistryInStep(file).catch(
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(CredentialRegistryDuplicateStoreError);
      expect((error as Error).name).toBe(
        "CredentialRegistryDuplicateStoreError",
      );
    } finally {
      await Bun.file(file).delete();
    }
  });

  test("drift surfaces as CredentialRegistryDriftError", async () => {
    const file = path.join(
      tmpdir(),
      `credential-registry-drift-${process.pid}.json`,
    );
    const raw = await rawRegistry();
    await Bun.write(file, JSON.stringify({ ...raw, schemaVersion: 2 }));
    try {
      await expect(loadCredentialRegistry(file)).rejects.toBeInstanceOf(
        CredentialRegistryDriftError,
      );
    } finally {
      await Bun.file(file).delete();
    }
  });
});
