/**
 * @file tests/bun_argon2_contract.test.ts
 * @description Pins the exact `node:crypto.argon2Sync` tag for the small-parameter example.
 * The tag is deterministic and matches Node 26.14; `memory` is in KiB.
 */

import { describe, expect, test } from "bun:test";

const crypto = (await import("node:crypto")) as unknown as {
  argon2: (
    algorithm: string,
    options: Record<string, unknown>,
    callback: (error: Error | null, key: Buffer) => void,
  ) => void;
  argon2Sync: (algorithm: string, options: Record<string, unknown>) => Buffer;
};

const OPTIONS = {
  message: "pw",
  nonce: "saltsalt",
  parallelism: 1,
  tagLength: 32,
  memory: 8,
  passes: 1,
};

describe("node:crypto.argon2Sync — small-parameter contract", () => {
  test("argon2id returns a 32-byte Buffer with the deterministic tag", () => {
    const tag = crypto.argon2Sync("argon2id", OPTIONS);
    expect(Buffer.isBuffer(tag)).toBe(true);
    expect(tag).toHaveLength(32);
    expect(tag.toString("hex")).toBe(
      "5781f71ed4cec7f392175307d00382eea60fc32c7b1127004175921a168b6fb4",
    );
  });

  test("a string salt and a Buffer salt produce the same tag", () => {
    const fromString = crypto.argon2Sync("argon2id", OPTIONS);
    const fromBuffer = crypto.argon2Sync("argon2id", {
      ...OPTIONS,
      nonce: Buffer.from("saltsalt"),
    });
    expect(fromBuffer.equals(fromString)).toBe(true);
  });

  test("argon2d, argon2i and argon2id have distinct deterministic tags", () => {
    const expected: Record<string, string> = {
      argon2d:
        "d11ce25c0123b12c332461b6748d6655c213ba8778c308b0afb757fb0fd05cdd",
      argon2i:
        "39d130735d5baf36198f8a9d0431cdda5aa101d80538e2d1bb50dcf135f49f7a",
      argon2id:
        "5781f71ed4cec7f392175307d00382eea60fc32c7b1127004175921a168b6fb4",
    };
    for (const [algorithm, hex] of Object.entries(expected)) {
      expect(crypto.argon2Sync(algorithm, OPTIONS).toString("hex")).toBe(hex);
    }
  });

  test("tagLength 4 and 64 are honored; a Buffer message matches the string", () => {
    expect(
      crypto.argon2Sync("argon2id", { ...OPTIONS, tagLength: 4 }),
    ).toHaveLength(4);
    expect(
      crypto.argon2Sync("argon2id", { ...OPTIONS, tagLength: 64 }),
    ).toHaveLength(64);
    expect(
      crypto
        .argon2Sync("argon2id", {
          ...OPTIONS,
          message: Buffer.from("pw"),
        })
        .equals(crypto.argon2Sync("argon2id", OPTIONS)),
    ).toBe(true);
  });

  test("invalid parameter ranges throw RangeError before hashing", () => {
    const cases: Array<[string, Record<string, unknown>, RegExp]> = [
      ["nonce", { ...OPTIONS, nonce: "short" }, /nonce\.byteLength.*>= 8/],
      ["memory", { ...OPTIONS, memory: 7 }, /parameters\.memory.*>= 8/],
      [
        "parallelism",
        { ...OPTIONS, parallelism: 0 },
        /parameters\.parallelism.*>= 1/,
      ],
      ["passes", { ...OPTIONS, passes: 0 }, /parameters\.passes.*>= 1/],
      [
        "tagLength",
        { ...OPTIONS, tagLength: 0 },
        /parameters\.tagLength.*>= 4/,
      ],
    ];
    for (const [, options, message] of cases) {
      expect(() => crypto.argon2Sync("argon2id", options)).toThrow(message);
    }
  });

  test("the async argon2 path matches the sync tag", async () => {
    const sync = crypto.argon2Sync("argon2id", OPTIONS);
    const asyncTag = await new Promise<Buffer>((resolve, reject) => {
      crypto.argon2("argon2id", OPTIONS, (error, key) => {
        if (error) reject(error);
        else resolve(key);
      });
    });
    expect(asyncTag.equals(sync)).toBe(true);
  });

  test("secret and associatedData are included in the tag and accept Buffers", () => {
    const secret = crypto.argon2Sync("argon2id", {
      ...OPTIONS,
      secret: "secret",
    });
    expect(secret.toString("hex")).toBe(
      "fa7c9d1bc8c33ea06dd0bd809fb3548538912fe371da9c091ab920aa90fece8f",
    );
    expect(
      crypto
        .argon2Sync("argon2id", {
          ...OPTIONS,
          secret: Buffer.from("secret"),
        })
        .equals(secret),
    ).toBe(true);

    const ad = crypto.argon2Sync("argon2id", {
      ...OPTIONS,
      associatedData: "data",
    });
    expect(ad.toString("hex")).toBe(
      "b4ccb8be0f8c3d3be90ceb45165469883237be05a9bec09665c19d174ab4bb15",
    );

    const both = crypto.argon2Sync("argon2id", {
      ...OPTIONS,
      secret: "secret",
      associatedData: "data",
    });
    expect(both.toString("hex")).toBe(
      "6367a4b24565be133c6e2ad8f9e5ad335553f07113922d655f8a9cb8dccfc0b3",
    );
  });

  test("algorithm names are case-sensitive and validated before hashing", () => {
    for (const algorithm of ["argon2", "Argon2id"]) {
      expect(() => crypto.argon2Sync(algorithm, OPTIONS)).toThrow(
        /must be one of: 'argon2d', 'argon2i', 'argon2id'/,
      );
    }
  });

  test("an exactly 8-byte nonce and an empty message are accepted", () => {
    expect(
      crypto.argon2Sync("argon2id", { ...OPTIONS, nonce: "12345678" }),
    ).toHaveLength(32);
    expect(
      crypto.argon2Sync("argon2id", { ...OPTIONS, message: "" }),
    ).toHaveLength(32);
  });

  test("async validation errors throw synchronously", () => {
    expect(() =>
      crypto.argon2("argon2id", { ...OPTIONS, nonce: "short" }, () => {}),
    ).toThrow(/nonce\.byteLength.*>= 8/);
  });

  test("changing the pass or nonce changes the tag", () => {
    const base = crypto.argon2Sync("argon2id", OPTIONS);
    expect(
      crypto
        .argon2Sync("argon2id", { ...OPTIONS, nonce: "salt2salt" })
        .equals(base),
    ).toBe(false);
    expect(
      crypto.argon2Sync("argon2id", { ...OPTIONS, passes: 2 }).equals(base),
    ).toBe(false);
  });
});
