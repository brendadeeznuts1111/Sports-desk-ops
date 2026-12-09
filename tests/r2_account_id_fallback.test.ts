import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import {
  getR2Config,
  verifyR2Connection,
} from "../services/sportsdesk_r2_sync.ts";

const env = Bun.env as Record<string, string | undefined>;
const NAMES = ["CLOUDFLARE_ACCOUNT_ID", "R2_ENDPOINT"] as const;
const SYNTHETIC_ACCOUNT_ID = "0123456789abcdef0123456789abcdef";

describe("R2 config has no hard-coded Cloudflare account ID", () => {
  const saved = new Map<string, string | undefined>();

  beforeEach(() => {
    for (const name of NAMES) {
      saved.set(name, env[name]);
      delete env[name];
    }
  });

  afterEach(() => {
    for (const name of NAMES) {
      const value = saved.get(name);
      if (value === undefined) delete env[name];
      else env[name] = value;
    }
  });

  test("account ID and endpoint stay empty when nothing is injected", () => {
    const cfg = getR2Config();
    expect(cfg.accountId).toBe("");
    expect(cfg.endpoint).toBe("");
  });

  test("the endpoint is derived from CLOUDFLARE_ACCOUNT_ID", () => {
    env.CLOUDFLARE_ACCOUNT_ID = ` ${SYNTHETIC_ACCOUNT_ID} `;
    const cfg = getR2Config();
    expect(cfg.accountId).toBe(SYNTHETIC_ACCOUNT_ID);
    expect(cfg.endpoint).toBe(
      `https://${SYNTHETIC_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    );
  });

  test("an explicit R2_ENDPOINT wins over the derived one", () => {
    env.CLOUDFLARE_ACCOUNT_ID = SYNTHETIC_ACCOUNT_ID;
    env.R2_ENDPOINT = "https://r2.example.test";
    expect(getR2Config().endpoint).toBe("https://r2.example.test");
  });

  test("verifyR2Connection fails with ERR_CF_ACCOUNT_ID_MISSING and sends no request", async () => {
    const errors = spyOn(console, "error").mockImplementation(() => {});
    const originalFetch = globalThis.fetch;
    let fetched = 0;
    globalThis.fetch = (() => {
      fetched += 1;
      return Promise.reject(new Error("unexpected fetch"));
    }) as unknown as typeof fetch;
    try {
      expect(await verifyR2Connection(50)).toBe(false);
      expect(fetched).toBe(0);
      expect(String(errors.mock.calls[0]?.[0])).toContain(
        "ERR_CF_ACCOUNT_ID_MISSING",
      );
    } finally {
      globalThis.fetch = originalFetch;
      errors.mockRestore();
    }
  });
});
