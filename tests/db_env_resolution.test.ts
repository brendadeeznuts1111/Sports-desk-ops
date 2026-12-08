/**
 * @file tests/db_env_resolution.test.ts
 * @description Contract for `lib/db.ts`'s PostgreSQL environment resolution, measured against the
 * pinned Bun SQL docs "Database Environment Variables" (1.4.5+a7733435c, 2026-12-08):
 * URL precedence DATABASE_URL -> TLS_DATABASE_URL -> POSTGRES_URL -> PGURL -> PG_URL ->
 * TLS_POSTGRES_DATABASE_URL, field fallbacks, PGDATABASE default = username and PGSSLMODE.
 */

import { describe, expect, test } from "bun:test";

import {
  createConfiguredSql,
  dbEnvRequiresTls,
  resolveDbEnvFields,
  resolveDbEnvUrl,
  resolveDbSslMode,
} from "../lib/db.ts";

const ENV_KEYS = [
  "DATABASE_URL",
  "TLS_DATABASE_URL",
  "POSTGRES_URL",
  "PGURL",
  "PG_URL",
  "TLS_POSTGRES_DATABASE_URL",
  "PGHOST",
  "PGPORT",
  "PGUSERNAME",
  "PGUSER",
  "USER",
  "USERNAME",
  "PGPASSWORD",
  "PGDATABASE",
  "PGAPPNAME",
  "PGSSLMODE",
  "SPORTSDESK_DB_TLS",
] as const;

/** Run a body with a scrubbed env, restoring every variable afterwards. */
function withEnv<T>(
  overrides: Readonly<Record<string, string>>,
  body: () => T,
): T {
  const saved = new Map<string, string | undefined>();
  for (const key of ENV_KEYS) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  try {
    for (const [key, value] of Object.entries(overrides)) {
      process.env[key] = value;
    }
    return body();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe("resolveDbEnvUrl", () => {
  test("follows Bun's documented PostgreSQL URL order", () => {
    expect(
      resolveDbEnvUrl({
        PG_URL: "postgres://u:p@pg-url/db",
        POSTGRES_URL: "postgres://u:p@postgres-url/db",
        DATABASE_URL: "postgres://u:p@database/db",
      }),
    ).toEqual({
      url: "postgres://u:p@database/db",
      variable: "DATABASE_URL",
      tlsImplied: false,
    });

    expect(
      resolveDbEnvUrl({
        TLS_POSTGRES_DATABASE_URL: "postgres://u:p@tls-postgres/db",
        PGURL: "postgres://u:p@pgurl/db",
      }),
    ).toEqual({
      url: "postgres://u:p@pgurl/db",
      variable: "PGURL",
      tlsImplied: false,
    });

    expect(
      resolveDbEnvUrl({ TLS_DATABASE_URL: "postgres://u:p@tls-db/db" }),
    ).toEqual({
      url: "postgres://u:p@tls-db/db",
      variable: "TLS_DATABASE_URL",
      tlsImplied: true,
    });
  });

  test("skips empty values and returns null when nothing is set", () => {
    expect(
      resolveDbEnvUrl({
        DATABASE_URL: "   ",
        POSTGRES_URL: "",
        PGURL: "postgres://u:p@pgurl/db",
      }),
    ).toEqual({
      url: "postgres://u:p@pgurl/db",
      variable: "PGURL",
      tlsImplied: false,
    });
    expect(resolveDbEnvUrl({})).toBeNull();
  });
});

describe("resolveDbSslMode", () => {
  test("defaults to disable, trims and lowercases, and validates the mode", () => {
    expect(resolveDbSslMode({})).toBe("disable");
    expect(resolveDbSslMode({ PGSSLMODE: " VERIFY-FULL " })).toBe(
      "verify-full",
    );
    for (const mode of [
      "disable",
      "allow",
      "prefer",
      "require",
      "verify-ca",
      "verify-full",
    ] as const) {
      expect(resolveDbSslMode({ PGSSLMODE: mode })).toBe(mode);
    }
    expect(() => resolveDbSslMode({ PGSSLMODE: "bogus" })).toThrow(
      /PGSSLMODE must be disable, allow, prefer, require, verify-ca or verify-full/,
    );
  });
});

describe("resolveDbEnvFields", () => {
  test("uses the documented PostgreSQL defaults", () => {
    expect(resolveDbEnvFields({})).toEqual({
      host: "localhost",
      port: 5432,
      username: null,
      password: null,
      database: null,
      applicationName: null,
    });
  });

  test("reads the first documented username variable and defaults database to it", () => {
    expect(
      resolveDbEnvFields({
        PGUSERNAME: "pgusername",
        PGUSER: "pguser",
        USER: "os-user",
        USERNAME: "os-username",
      }),
    ).toMatchObject({
      username: "pgusername",
      database: "pgusername",
    });

    expect(
      resolveDbEnvFields({
        USER: "os-user",
        USERNAME: "os-username",
      }),
    ).toMatchObject({
      username: "os-user",
      database: "os-user",
    });

    expect(
      resolveDbEnvFields({
        PGUSER: "pguser",
        PGDATABASE: "explicit-db",
        PGHOST: "db.internal",
        PGPORT: "6543",
        PGPASSWORD: "",
        PGAPPNAME: "api",
      }),
    ).toEqual({
      host: "db.internal",
      port: 6543,
      username: "pguser",
      password: "",
      database: "explicit-db",
      applicationName: "api",
    });
  });

  test("falls back to the port default for invalid values", () => {
    expect(resolveDbEnvFields({ PGPORT: "not-a-port" }).port).toBe(5432);
    expect(resolveDbEnvFields({ PGPORT: "0" }).port).toBe(5432);
  });
});

describe("dbEnvRequiresTls", () => {
  const tlsUrl = resolveDbEnvUrl({
    TLS_DATABASE_URL: "postgres://u:p@localhost:5432/db",
  });
  const plainUrl = resolveDbEnvUrl({
    DATABASE_URL: "postgres://u:p@localhost:5432/db",
  });

  test("TLS_* URL variables and require/verify modes force TLS", () => {
    expect(dbEnvRequiresTls(tlsUrl, "disable")).toBe(true);
    for (const mode of ["require", "verify-ca", "verify-full"] as const) {
      expect(dbEnvRequiresTls(plainUrl, mode)).toBe(true);
    }
  });

  test("disable/allow/prefer with a plain URL stay local-plaintext eligible", () => {
    for (const mode of ["disable", "allow", "prefer"] as const) {
      expect(dbEnvRequiresTls(plainUrl, mode)).toBe(false);
    }
    expect(dbEnvRequiresTls(null, "disable")).toBe(false);
  });
});

describe("createConfiguredSql env wiring", () => {
  test("consults the documented URL chain, not only DATABASE_URL", () => {
    withEnv({ POSTGRES_URL: "not-a-valid-url" }, () => {
      expect(() => createConfiguredSql()).toThrow(
        "lib/db.ts: invalid POSTGRES_URL",
      );
    });
  });

  test("a TLS_URL on a local host still forces an explicit TLS pool", async () => {
    const result = withEnv(
      {
        TLS_DATABASE_URL:
          "postgres://app:secret@localhost:5432/app?sslmode=require",
      },
      () => createConfiguredSql(),
    );
    expect(result.isDefaultGlobal).toBe(false);
    await result.db.close();
  });
});
