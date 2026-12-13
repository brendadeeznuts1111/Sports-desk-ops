/**
 * @file tests/f402_origin_defaults.test.ts
 * @description Pins the default portal origin for the entry points that bypass
 * the ticker daemon. The `.com` host answers HTTP 403 for a session minted
 * against `.net` (2026-12-13 unauthorized loop), so a default that drifts back
 * is a silent outage rather than a style question.
 */

import { describe, expect, test } from "bun:test";

import {
  PLAYERS_MODE,
  resolveF402ProbeHost,
} from "../lib/f402_hierarchy_config.ts";
import { DEFAULT_F402_ORIGIN, resolveF402Origin } from "../lib/f402_origin.ts";
import { fetchWebLog } from "../lib/f402_weblog_fetch.ts";

const NET = "https://www.fantasy402.net";
const json = (payload: unknown): Response =>
  new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

describe("default portal origin", () => {
  test("is the .net origin the live session is minted against", () => {
    expect(DEFAULT_F402_ORIGIN).toBe(NET);
    expect(DEFAULT_F402_ORIGIN).not.toContain("fantasy402.com");
    void PLAYERS_MODE; // module loads its env knobs without a portal default
  });

  test("F402_BASE_URL wins; blank means unset; one trailing slash is dropped", () => {
    expect(resolveF402Origin({})).toBe(NET);
    expect(resolveF402Origin({ F402_BASE_URL: "   " })).toBe(NET);
    expect(resolveF402Origin({ F402_BASE_URL: " https://mock.test/ " })).toBe(
      "https://mock.test",
    );
  });

  test("hierarchy probe host defaults to .net, not the .com host", () => {
    expect(resolveF402ProbeHost({})).toBe(NET);
    expect(
      resolveF402ProbeHost({ F402_PROBE_HOST: "https://probe.test/" }),
    ).toBe("https://probe.test");
    expect(resolveF402ProbeHost({ F402_BASE_URL: "https://mock.test" })).toBe(
      "https://mock.test",
    );
  });

  test("weblog fetch targets the .net origin when F402_BASE_URL is blank", async () => {
    // `types/env.d.ts` declares these keys readonly; mutate the object anyway.
    const saved = process.env.F402_BASE_URL;
    Object.assign(process.env, { F402_BASE_URL: "" });
    try {
      let seen = "";
      await fetchWebLog({
        token: "t".repeat(32),
        request: { mode: "A", date: "2026-11-02", customerId: "BB7884" },
        fetchImpl: async (url) => {
          seen = url;
          return json([{ LoginID: "x" }]);
        },
      });
      expect(seen).toBe(NET + "/cloud/api/Manager/getWebLog");
    } finally {
      if (saved === undefined) {
        Reflect.deleteProperty(process.env, "F402_BASE_URL");
      } else {
        Object.assign(process.env, { F402_BASE_URL: saved });
      }
    }
  });
});
