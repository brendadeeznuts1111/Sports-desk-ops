import { describe, expect, test } from "bun:test";
import {
  CANONICAL_SECRETS_SERVICE,
  KeychainTimeoutError,
  LEGACY_SECRETS_SERVICE,
  SecretsService,
} from "../lib/secrets.ts";
import {
  R2_SECRETS_LEGACY_SERVICE,
  R2_SECRETS_SERVICE,
  resolveSecretBackedEnv,
} from "../lib/r2_s3_client.ts";
import {
  loadF402PlayerCredentials,
  SECRET_NAMES,
  SECRETS_SERVICE as LOGIN_SECRETS_SERVICE,
} from "../scripts/capture/f402_login.ts";

type Key = `${string}/${string}`;

/** In-memory keychain keyed `service/name`; records every call. */
function fakeKeychain(seed: Record<Key, string> = {}) {
  const store = new Map<string, string>(Object.entries(seed));
  const gets: string[] = [];
  const sets: string[] = [];
  const deletes: string[] = [];
  return {
    store,
    gets,
    sets,
    deletes,
    async get({ service, name }: { service: string; name: string }) {
      gets.push(service);
      return store.get(`${service}/${name}`) ?? null;
    },
    async set(o: { service: string; name: string; value: string }) {
      sets.push(o.service);
      store.set(`${o.service}/${o.name}`, o.value);
    },
    async delete({ service, name }: { service: string; name: string }) {
      deletes.push(service);
      return store.delete(`${service}/${name}`);
    },
  };
}

const C = CANONICAL_SECRETS_SERVICE;
const L = LEGACY_SECRETS_SERVICE;

describe("SecretsService policy constants", () => {
  test("canonical is the registry UTI and legacy is sportsdesk-ops", () => {
    expect(SecretsService.canonical).toBe("com.bookdeskops.sportsdesk");
    expect(SecretsService.legacy).toBe("sportsdesk-ops");
    expect(SecretsService.readOrder).toEqual([
      "com.bookdeskops.sportsdesk",
      "sportsdesk-ops",
    ]);
  });

  test("back-compat aliases point at the shared policy", () => {
    expect(R2_SECRETS_SERVICE).toBe(C);
    expect(R2_SECRETS_LEGACY_SERVICE).toBe(L);
    expect(LOGIN_SECRETS_SERVICE).toBe(L);
  });
});

describe("SecretsService.get / getWithSource", () => {
  test("reads the canonical service and stops there", async () => {
    const kc = fakeKeychain({ [`${C}/TOKEN`]: "canon" });
    expect(await SecretsService.get(kc, "TOKEN")).toBe("canon");
    expect(kc.gets).toEqual([C]);
  });

  test("falls back to sportsdesk-ops when canonical is missing", async () => {
    const kc = fakeKeychain({ [`${L}/TOKEN`]: "old" });
    expect(await SecretsService.getWithSource(kc, "TOKEN")).toEqual({
      value: "old",
      service: L,
    });
    expect(kc.gets).toEqual([C, L]);
  });

  test("canonical takes precedence when both services hold the entry", async () => {
    const kc = fakeKeychain({ [`${C}/TOKEN`]: "canon", [`${L}/TOKEN`]: "old" });
    expect(await SecretsService.getWithSource(kc, "TOKEN")).toEqual({
      value: "canon",
      service: C,
    });
  });

  test("a blank canonical value does not shadow the legacy one", async () => {
    const kc = fakeKeychain({ [`${C}/TOKEN`]: "", [`${L}/TOKEN`]: "old" });
    expect(await SecretsService.get(kc, "TOKEN")).toBe("old");
  });

  test("returns null when neither service has the entry", async () => {
    const kc = fakeKeychain();
    expect(await SecretsService.get(kc, "TOKEN")).toBeNull();
    expect(kc.gets).toEqual([C, L]);
  });

  test("entries are scoped by name", async () => {
    const kc = fakeKeychain({ [`${L}/OTHER`]: "x" });
    expect(await SecretsService.get(kc, "TOKEN")).toBeNull();
  });

  test("a canonical keychain error propagates instead of reading legacy", async () => {
    const reader = {
      async get({ service }: { service: string; name: string }) {
        if (service === C) throw new Error("locked");
        return "old";
      },
    };
    await expect(SecretsService.get(reader, "TOKEN")).rejects.toThrow("locked");
  });

  test("a hung keychain surfaces KeychainTimeoutError", async () => {
    const reader = { get: () => new Promise<string | null>(() => {}) };
    await expect(SecretsService.get(reader, "TOKEN", 5)).rejects.toBeInstanceOf(
      KeychainTimeoutError,
    );
  });
});

describe("SecretsService.set", () => {
  test("writes only the canonical service", async () => {
    const kc = fakeKeychain();
    await SecretsService.set(kc, "TOKEN", "v1");
    expect(kc.sets).toEqual([C]);
    expect(kc.store.get(`${C}/TOKEN`)).toBe("v1");
    expect(kc.store.has(`${L}/TOKEN`)).toBe(false);
  });

  test("a write shadows an older legacy entry on the next read", async () => {
    const kc = fakeKeychain({ [`${L}/TOKEN`]: "old" });
    await SecretsService.set(kc, "TOKEN", "new");
    expect(await SecretsService.get(kc, "TOKEN")).toBe("new");
    expect(kc.store.get(`${L}/TOKEN`)).toBe("old");
  });

  test("passes persist: local", async () => {
    const seen: unknown[] = [];
    await SecretsService.set(
      {
        async set(o) {
          seen.push(o);
        },
      },
      "TOKEN",
      "v",
    );
    expect(seen).toEqual([
      { service: C, name: "TOKEN", value: "v", persist: "local" },
    ]);
  });
});

describe("SecretsService.delete", () => {
  test("clears both services so the fallback cannot resurrect it", async () => {
    const kc = fakeKeychain({ [`${C}/TOKEN`]: "a", [`${L}/TOKEN`]: "b" });
    expect(await SecretsService.delete(kc, "TOKEN")).toBe(true);
    expect(kc.deletes).toEqual([C, L]);
    expect(await SecretsService.get(kc, "TOKEN")).toBeNull();
  });

  test("reports true when only the legacy entry existed", async () => {
    const kc = fakeKeychain({ [`${L}/TOKEN`]: "b" });
    expect(await SecretsService.delete(kc, "TOKEN")).toBe(true);
  });

  test("reports false when nothing existed", async () => {
    expect(await SecretsService.delete(fakeKeychain(), "TOKEN")).toBe(false);
  });
});

describe("resolveSecretBackedEnv routes through SecretsService", () => {
  test("fills from canonical, falls back to legacy, env wins", async () => {
    const kc = fakeKeychain({
      [`${C}/R2_ACCESS_KEY_ID`]: "canon-access",
      [`${L}/R2_ACCESS_KEY_ID`]: "old-access",
      [`${L}/R2_SECRET_ACCESS_KEY`]: "old-secret",
      [`${C}/CLOUDFLARE_ACCOUNT_ID`]: "keychain-account",
    });
    const env = await resolveSecretBackedEnv(
      { CLOUDFLARE_ACCOUNT_ID: "env-account" },
      kc,
    );
    expect(env.R2_ACCESS_KEY_ID).toBe("canon-access");
    expect(env.R2_SECRET_ACCESS_KEY).toBe("old-secret");
    expect(env.CLOUDFLARE_ACCOUNT_ID).toBe("env-account");
    expect(kc.sets).toEqual([]);
  });
});

describe("F402 player credentials route through SecretsService", () => {
  test("legacy-only entries still resolve", async () => {
    const kc = fakeKeychain({
      [`${L}/${SECRET_NAMES.playerId}`]: "legacy-id",
      [`${L}/${SECRET_NAMES.playerPassword}`]: "legacy-pass",
    });
    const identity = await loadF402PlayerCredentials({}, kc);
    expect(identity.loginId).toBe("legacy-id");
    expect(identity.password).toBe("legacy-pass");
  });

  test("canonical entries win over legacy ones", async () => {
    const kc = fakeKeychain({
      [`${C}/${SECRET_NAMES.playerId}`]: "canon-id",
      [`${L}/${SECRET_NAMES.playerId}`]: "legacy-id",
      [`${C}/${SECRET_NAMES.playerPassword}`]: "canon-pass",
      [`${L}/${SECRET_NAMES.playerPassword}`]: "legacy-pass",
    });
    const identity = await loadF402PlayerCredentials({}, kc);
    expect(identity.loginId).toBe("canon-id");
    expect(identity.password).toBe("canon-pass");
  });
});
