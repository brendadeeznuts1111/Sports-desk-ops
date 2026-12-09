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

type RawObject = Record<string, unknown>;

function rawObject(value: unknown): RawObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("expected an object");
  }
  return { ...(value as RawObject) };
}

function rawEntry(raw: RawObject, name: string): RawObject {
  return rawObject(rawObject(raw.credentials)[name]);
}

function withEntry(raw: RawObject, name: string, entry: unknown): RawObject {
  return {
    ...raw,
    credentials: { ...rawObject(raw.credentials), [name]: entry },
  };
}

/** Parse and drift problems together, the same list the CLI prints. */
function allProblems(raw: unknown): string[] {
  const problems: string[] = [];
  const registry = parseCredentialRegistry(raw, problems);
  if (registry !== null) problems.push(...credentialRegistryDrift(registry));
  return problems;
}

describe("credential registry shape validation", () => {
  test("a registry that is not an object is rejected", () => {
    expect(allProblems([])).toContain("$: registry must be an object");
    expect(allProblems(null)).toContain("$: registry must be an object");
  });

  test("owner, policy and schemaVersion are checked", async () => {
    const raw = await rawRegistry();
    expect(allProblems({ ...raw, owner: 7 })).toContain(
      "$: owner and policy must be strings and schemaVersion must be 1",
    );
    expect(allProblems({ ...raw, schemaVersion: "1" })).toContain(
      "$: owner and policy must be strings and schemaVersion must be 1",
    );
  });

  test("browserSignIn needs a store and a systems list", async () => {
    const raw = await rawRegistry();
    expect(allProblems({ ...raw, browserSignIn: { store: 1 } })).toContain(
      "$.browserSignIn needs a store and a systems list",
    );
  });

  test("stores, credentials and coverage must be objects", async () => {
    const raw = await rawRegistry();
    expect(allProblems({ ...raw, stores: [] })).toContain(
      "$: stores and credentials must be objects",
    );
    expect(allProblems({ ...raw, coverage: "partial" })).toContain(
      "$.coverage needs status (complete or partial) and activeRepos",
    );
  });

  test("each coverage repo needs a method and a gaps list", async () => {
    const raw = await rawRegistry();
    const coverage = rawObject(raw.coverage);
    const activeRepos = {
      ...rawObject(coverage.activeRepos),
      "brendadeeznuts1111/dotfiles": { method: "scan" },
    };
    expect(
      allProblems({ ...raw, coverage: { ...coverage, activeRepos } }),
    ).toContain(
      "$.coverage.activeRepos.brendadeeznuts1111/dotfiles needs a method string and a gaps string array",
    );
  });

  test("each store needs kind and description", async () => {
    const raw = await rawRegistry();
    const stores = {
      ...rawObject(raw.stores),
      "env-only": { kind: "process-environment" },
    };
    expect(allProblems({ ...raw, stores })).toContain(
      "$.stores.env-only needs kind and description strings",
    );
  });

  test("entry fields are type-checked", async () => {
    const raw = await rawRegistry();
    const entry = rawEntry(raw, "TELEGRAM_BOT_TOKEN");
    const cases: [RawObject, string][] = [
      [
        { ...entry, kind: "secret" },
        "$.credentials.TELEGRAM_BOT_TOKEN.kind must be config, credential or identifier",
      ],
      [
        { ...entry, rotation: "bot" },
        "$.credentials.TELEGRAM_BOT_TOKEN.rotation must be owner-only or not-applicable",
      ],
      [
        { ...entry, repos: "bw496915-cmyk/Sports-desk-ops" },
        "$.credentials.TELEGRAM_BOT_TOKEN.repos must be a string array",
      ],
      [
        { ...entry, storage: [] },
        "$.credentials.TELEGRAM_BOT_TOKEN.storage must list at least one store",
      ],
      [
        { ...entry, storage: [{ store: 3 }] },
        '$.credentials.TELEGRAM_BOT_TOKEN.storage[0]: storage needs a string "store"',
      ],
      [
        { ...entry, storage: [{ name: 3, store: "env-only" }] },
        "$.credentials.TELEGRAM_BOT_TOKEN.storage[0].name must be a string",
      ],
      [
        { ...entry, storage: [{ store: "env-only", updatedAt: 3 }] },
        "$.credentials.TELEGRAM_BOT_TOKEN.storage[0].updatedAt must be a string",
      ],
      [
        { ...entry, aliases: [1] },
        "$.credentials.TELEGRAM_BOT_TOKEN.aliases must be a string array",
      ],
      [
        { ...entry, note: 5 },
        "$.credentials.TELEGRAM_BOT_TOKEN.note must be a string",
      ],
      [
        { ...entry, secretManifest: { keychainName: 9 } },
        "$.credentials.TELEGRAM_BOT_TOKEN.secretManifest.keychainName must be a string or null",
      ],
    ];
    for (const [changed, problem] of cases) {
      expect(
        allProblems(withEntry(raw, "TELEGRAM_BOT_TOKEN", changed)),
      ).toContain(problem);
    }
    expect(
      allProblems(withEntry(raw, "TELEGRAM_BOT_TOKEN", "not an entry")),
    ).toContain("$.credentials.TELEGRAM_BOT_TOKEN: entry must be an object");
  });
});

describe("credential registry drift rules", () => {
  function driftOf(registry: CredentialRegistry): string[] {
    return credentialRegistryDrift(registry);
  }

  function replaceEntry(
    registry: CredentialRegistry,
    name: string,
    patch: Partial<CredentialRegistry["credentials"][string]>,
  ): CredentialRegistry {
    const entry = registry.credentials[name];
    if (entry === undefined) throw new Error(`${name} missing`);
    return {
      ...registry,
      credentials: { ...registry.credentials, [name]: { ...entry, ...patch } },
    };
  }

  test("browserSignIn store and systems order are checked", async () => {
    const registry = await loadCredentialRegistry();
    expect(
      driftOf({
        ...registry,
        browserSignIn: { ...registry.browserSignIn, store: "vault:nowhere" },
      }),
    ).toContain("browserSignIn.store vault:nowhere is not a declared store");
    expect(
      driftOf({
        ...registry,
        browserSignIn: {
          ...registry.browserSignIn,
          systems: [...registry.browserSignIn.systems].reverse(),
        },
      }),
    ).toContain("browserSignIn.systems is not sorted");
  });

  test("unsorted repos, aliases and storage are named", async () => {
    const registry = await loadCredentialRegistry();
    const problems = driftOf(
      replaceEntry(registry, "R2_ACCESS_KEY_ID", {
        repos: [
          "bw496915-cmyk/Sports-desk-ops",
          "brendadeeznuts1111/bookdeskops",
        ],
        aliases: ["S3_ACCESS_KEY_ID", "AWS_ACCESS_KEY_ID"],
        storage: [{ store: "env-only" }, { store: "1password:SportsDesk" }],
      }),
    );
    expect(problems).toContain("R2_ACCESS_KEY_ID: repos are not sorted");
    expect(problems).toContain("R2_ACCESS_KEY_ID: aliases are not sorted");
    expect(problems).toContain(
      "R2_ACCESS_KEY_ID: storage is not sorted by store then name",
    );
  });

  test("rotation must match the kind", async () => {
    const registry = await loadCredentialRegistry();
    expect(
      driftOf(
        replaceEntry(registry, "TELEGRAM_BOT_TOKEN", {
          rotation: "not-applicable",
        }),
      ),
    ).toContain(
      "TELEGRAM_BOT_TOKEN: rotation must be owner-only for a credential",
    );
    expect(
      driftOf(
        replaceEntry(registry, "TRUST_PROXY", { rotation: "owner-only" }),
      ),
    ).toContain("TRUST_PROXY: rotation must be not-applicable for a config");
  });

  test("an undeclared store is named", async () => {
    const registry = await loadCredentialRegistry();
    expect(
      driftOf(
        replaceEntry(registry, "TELEGRAM_BOT_TOKEN", {
          storage: [{ store: "keychain:undeclared" }],
        }),
      ),
    ).toContain(
      "TELEGRAM_BOT_TOKEN: store keychain:undeclared is not declared in stores",
    );
  });

  test("an entry missing its manifest block is named", async () => {
    const registry = await loadCredentialRegistry();
    const entry = registry.credentials.TELEGRAM_BOT_TOKEN;
    if (entry === undefined) throw new Error("TELEGRAM_BOT_TOKEN missing");
    const { secretManifest: _dropped, ...rest } = entry;
    expect(
      driftOf({
        ...registry,
        credentials: { ...registry.credentials, TELEGRAM_BOT_TOKEN: rest },
      }),
    ).toContain("TELEGRAM_BOT_TOKEN: registry entry is missing secretManifest");
  });

  test("alias and storage mismatches with the manifest are named", async () => {
    const registry = await loadCredentialRegistry();
    expect(
      driftOf(
        replaceEntry(registry, "R2_ACCESS_KEY_ID", {
          aliases: ["AWS_ACCESS_KEY_ID"],
        }),
      ),
    ).toContain(
      "R2_ACCESS_KEY_ID: aliases [AWS_ACCESS_KEY_ID] != manifest [AWS_ACCESS_KEY_ID, S3_ACCESS_KEY_ID]",
    );
    expect(
      driftOf(
        replaceEntry(registry, "F402_BEARER_TOKEN", {
          storage: [{ store: "box-env" }],
        }),
      ),
    ).toContain(
      "F402_BEARER_TOKEN: manifest says environment-only but registry has no env-only store",
    );
    expect(
      driftOf(
        replaceEntry(registry, "TELEGRAM_BOT_TOKEN", {
          secretManifest: { keychainName: null },
          storage: [{ store: "env-only" }],
        }),
      ),
    ).toContain(
      "keychainName TELEGRAM_BOT_TOKEN (TELEGRAM_BOT_TOKEN) is not recorded under keychain:com.bookdeskops.sportsdesk or keychain:sportsdesk-ops",
    );
  });
});

describe("check:credential-registry CLI", () => {
  test("prints the ok line on the checked-in registry", async () => {
    const proc = Bun.spawn(
      [process.execPath, "run", "scripts/check_credential_registry.ts"],
      {
        cwd: path.resolve(import.meta.dir, ".."),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited,
    ]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain("check:credential-registry ok:");
  });
});
