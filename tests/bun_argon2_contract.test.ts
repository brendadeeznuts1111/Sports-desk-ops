/**
 * @file tests/bun_argon2_contract.test.ts
 * @description Pins the exact `node:crypto.argon2Sync` tag for the small-parameter example.
 * The tag is deterministic and matches Node 26.14; `memory` is in KiB.
 */

import { describe, expect, test } from "bun:test";

const crypto = (await import("node:crypto")) as unknown as {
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
