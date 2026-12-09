import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  buildWebLogBody,
  buildWebLogFormBody,
  buildWebLogFormFields,
  F402WebLogFetchError,
  fetchAndPersistWebLog,
  fetchWebLog,
  formatWebLogDate,
  maskHeadersForTrace,
  maskSecretValue,
  explainWebLogListParseFailure,
  OBSERVED_WEBLOG_WIRE_ORDER,
  parseWebLogFormBody,
  parseWebLogListPayload,
  resolveF402BearerToken,
} from "../lib/f402_weblog_fetch.ts";

const json = (payload: unknown): Response =>
  new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
const modeRequest = (mode: "A" | "B" | "C" | "I") => ({
  mode,
  date: "2026-11-02",
  customerId: mode === "B" ? "0" : "BB7884",
  ...(mode === "I" ? { ip: "203.0.113.7" } : {}),
});

describe("f402 weblog fetch", () => {
  test("formats A/B dates as MM/DD/YYYY and C as YYYY-MM-DD", () => {
    expect(formatWebLogDate("A", "2026-11-02")).toBe("11/02/2026");
    expect(formatWebLogDate("B", "2026-11-02")).toBe("11/02/2026");
    expect(formatWebLogDate("C", "2026-11-02")).toBe("2026-11-02");
    expect(() => formatWebLogDate("C", "11/02/2026")).toThrow(
      F402WebLogFetchError,
    );
  });

  test("buildWebLogBody rejects a Mode C MM/DD/YYYY date before a request is sent", () => {
    expect(() =>
      buildWebLogBody({
        mode: "C",
        date: "11/02/2026",
        customerId: "BB7884",
        agentId: "AG",
        agentOwner: "OWNER",
      }),
    ).toThrow(F402WebLogFetchError);
    expect(() =>
      buildWebLogBody({
        mode: "C",
        date: "11/02/2026",
        customerId: "BB7884",
        agentId: "AG",
        agentOwner: "OWNER",
      }),
    ).toThrow(/Mode C date must be YYYY-MM-DD/);
    expect(() =>
      buildWebLogBody({
        mode: "A",
        date: "11/02/2026",
        agentId: "AG",
        agentOwner: "OWNER",
      }),
    ).toThrow(/A date must be YYYY-MM-DD input/);
  });

  test("parseWebLogListPayload accepts array, LIST array, and LIST JSON string", () => {
    expect(parseWebLogListPayload([{ LoginID: "x" }])).toHaveLength(1);
    expect(parseWebLogListPayload({ LIST: [{ LoginID: "y" }] })).toHaveLength(
      1,
    );
    expect(parseWebLogListPayload({ LIST: "", INFO: "" })).toEqual([]);
    expect(
      parseWebLogListPayload({
        LIST: JSON.stringify([{ LoginID: "z" }]),
        INFO: "",
      }),
    ).toHaveLength(1);
    expect(parseWebLogListPayload({ LIST: "not-json", INFO: "x" })).toBeNull();
    expect(explainWebLogListParseFailure({ rows: [] })).toMatch(/missing LIST/);
    expect(explainWebLogListParseFailure({ LIST: "not-json" })).toMatch(
      /LIST string/,
    );
  });

  test("builds all four wire bodies", () => {
    for (const mode of ["A", "B", "C", "I"] as const) {
      const body = buildWebLogBody({
        ...modeRequest(mode),
        agentId: "AG",
        agentOwner: "OWNER",
      });
      expect(body.type).toBe(mode);
      expect(body.operation).toBe("getWebLog");
      expect(body.RRO).toBe("1");
      expect(body.actions).toBe("ALL");
      expect(body.agentID).toBe("AG");
      expect(body.agentOwner).toBe("OWNER");
      if (mode === "I") {
        expect(body.customerID).toBe("0");
        expect(body.ip).toBe("203.0.113.7");
        expect(body.start).toBe("2026-11-02");
        expect(body.end).toBe("2026-11-02");
      } else if (mode === "C") {
        expect(body.start).toBe("2026-11-02");
        expect(body.end).toBe("2026-11-02");
      } else {
        expect(body.start).toBe("11/02/2026");
        expect(body.end).toBe("11/02/2026");
      }
    }
  });

  test("defaults agentOwner to agentID so scoped queries are not silently empty", () => {
    const scoped = buildWebLogFormFields({
      mode: "A",
      date: "2026-12-04",
      customerId: "WILDUR4810",
      agentId: "BILLY666",
    });
    expect(scoped.agentID).toBe("BILLY666");
    expect(scoped.agentOwner).toBe("BILLY666");

    const explicit = buildWebLogFormFields({
      mode: "C",
      date: "2026-12-04",
      customerId: "cust99",
      agentId: "AG",
      agentOwner: "OWNERv",
    });
    expect(explicit.agentOwner).toBe("OWNERv");
  });

  test("posts the mode body and rejects 200 HTML traps without clobbering the capture", async () => {
    for (const mode of ["A", "B", "C", "I"] as const) {
      let seen: { url?: string; init?: RequestInit } = {};
      const result = await fetchWebLog({
        token: "t".repeat(32),
        request: modeRequest(mode),
        baseUrl: "https://mock.test",
        fetchImpl: async (url, init) => {
          seen = { url, init };
          return json([{ LoginID: "x" }]);
        },
      });
      expect(seen.url).toBe("https://mock.test/cloud/api/Manager/getWebLog");
      expect(
        (seen.init?.headers as Record<string, string> | undefined)
          ?.authorization,
      ).toBe(`Bearer ${"t".repeat(32)}`);
      const form = new URLSearchParams(String(seen.init?.body));
      expect(form.get("type")).toBe(mode);
      expect(
        (seen.init?.headers as Record<string, string> | undefined)?.[
          "content-type"
        ],
      ).toContain("application/x-www-form-urlencoded");
      expect(seen.init?.redirect).toBe("manual");
      expect(result.rows).toHaveLength(1);
    }

    await expect(
      fetchWebLog({
        token: "t".repeat(32),
        request: modeRequest("B"),
        baseUrl: "https://mock.test",
        fetchImpl: async () =>
          new Response("", {
            status: 302,
            headers: { location: "https://mock.test/login" },
          }),
      }),
    ).rejects.toThrow(/redirect HTTP 302/);

    await expect(
      fetchWebLog({
        token: "t".repeat(32),
        request: modeRequest("B"),
        baseUrl: "https://mock.test",
        fetchImpl: async () => json({ rows: [{ LoginID: "x" }] }),
      }),
    ).rejects.toThrow(/missing LIST/);

    const dir = mkdtempSync(join(tmpdir(), "weblog-fetch-"));
    try {
      const path = join(dir, "capture-A-2026-11-02.jsonl");
      writeFileSync(path, '{"sentinel":true}\n');
      await expect(
        fetchAndPersistWebLog({
          token: "t".repeat(32),
          request: modeRequest("A"),
          capturePath: path,
          fetchImpl: async () =>
            new Response("<!DOCTYPE html>login", {
              status: 200,
              headers: { "content-type": "text/html" },
            }),
        }),
      ).rejects.toThrow(/HTML\/XML login trap/);
      expect(readFileSync(path, "utf8")).toBe('{"sentinel":true}\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects short/zero tokens", () => {
    for (const token of ["", "0", "short"]) {
      expect(() =>
        resolveF402BearerToken({
          cliToken: token,
          environment: {},
          readSession: () => null,
        }),
      ).toThrow();
    }
  });

  test("emits observed 10-field wire order, multi-day Mode C range, lowercase ip echo, and distinct agentOwner", () => {
    const modeBBody = buildWebLogFormBody({
      mode: "B",
      date: "2026-10-28",
      agentId: "MASTER01",
      agentOwner: "MASTER01",
    });
    expect(modeBBody).toBe(
      "agentID=MASTER01&customerID=0&start=10%2F28%2F2026&end=10%2F28%2F2026&type=B&actions=ALL&ip=&operation=getWebLog&RRO=1&agentOwner=MASTER01",
    );

    const fixturePath = resolve(
      import.meta.dir,
      "fixtures/f402-weblog-mode-c-observed-2026-11-20.json",
    );
    const observedFixture = JSON.parse(readFileSync(fixturePath, "utf8")) as {
      wireOrder: readonly string[];
      fields: Record<string, string>;
    };
    const expectedFixtureBody = new URLSearchParams(
      Object.entries(observedFixture.fields),
    ).toString();
    const builtFromPlaceholders = buildWebLogFormBody({
      mode: "C",
      date: observedFixture.fields.start!,
      endDate: observedFixture.fields.end!,
      agentId: observedFixture.fields.agentID!,
      agentOwner: observedFixture.fields.agentOwner!,
      customerId: observedFixture.fields.customerID!,
      ip: observedFixture.fields.ip!,
    });
    expect(builtFromPlaceholders).toBe(expectedFixtureBody);

    const modeCBody = buildWebLogFormBody({
      mode: "C",
      date: "2026-11-06",
      endDate: "2026-11-20",
      customerId: "CUST99",
      agentId: "MASTER01",
      agentOwner: "MASTER01v",
    });
    expect(modeCBody).toBe(
      "agentID=MASTER01&customerID=CUST99&start=2026-11-06&end=2026-11-20&type=C&actions=ALL&ip=cust99&operation=getWebLog&RRO=1&agentOwner=MASTER01v",
    );

    const parsedC = parseWebLogFormBody(modeCBody);
    expect(parsedC.wireFieldOrder).toEqual([...OBSERVED_WEBLOG_WIRE_ORDER]);
    expect(parsedC.wireFieldOrder).toEqual([...observedFixture.wireOrder]);
    expect(parsedC.matchesObservedWireOrder).toBe(true);
    expect(parsedC.hasDistinctAgentOwner).toBe(true);
    expect(parsedC.agentOwner).toBe("MASTER01v");
    expect(parsedC.isDateRange).toBe(true);
    expect(parsedC.modeCIpMatchesCustomer).toBe(true);
    expect(parsedC.isActivityStream).toBe(false);

    const parsedA = parseWebLogFormBody(
      buildWebLogFormBody({
        mode: "A",
        date: "2026-11-20",
        customerId: "CUST99",
        agentId: "MASTER01",
        agentOwner: "MASTER01",
      }),
    );
    expect(parsedA.isActivityStream).toBe(true);
    expect(parsedA.modeCIpMatchesCustomer).toBeNull();
    expect(parsedA.hasDistinctAgentOwner).toBe(false);

    expect(() =>
      buildWebLogFormBody({
        mode: "C",
        date: "2026-11-20",
        endDate: "2026-11-06",
        customerId: "CUST99",
      }),
    ).toThrow(/cannot precede/);

    expect(() => parseWebLogFormBody("operation=other&type=C")).toThrow(
      /Invalid getWebLog form operation/,
    );
    expect(() => parseWebLogFormBody("operation=getWebLog&type=Z")).toThrow(
      /Invalid getWebLog mode type/,
    );
  });
});

describe("F402_FETCH_VERBOSE masking", () => {
  // Fake values only; a marker makes a leak easy to grep for.
  const FAKE_TOKEN = `fakebearer-${"A1b2C3d4".repeat(4)}`;
  const FAKE_COOKIE = "fakecookie-Z9y8X7w6V5u4";

  test("maskSecretValue keeps first 4 and last 2 characters only", () => {
    expect(maskSecretValue("abcdefghijklmnop")).toBe("abcd…op");
    expect(maskSecretValue("short")).toBe("<redacted len=5>");
  });

  test("maskHeadersForTrace masks bearer and cookie values", () => {
    const masked = maskHeadersForTrace({
      authorization: `Bearer ${FAKE_TOKEN}`,
      cookie: `cf_clearance=${FAKE_COOKIE}; theme=darkmodeonly`,
      accept: "application/json",
    });
    const text = JSON.stringify(masked);
    expect(text).not.toContain(FAKE_TOKEN);
    expect(text).not.toContain(FAKE_COOKIE);
    expect(masked.authorization).toStartWith("Bearer fake");
    expect(masked.accept).toBe("application/json");
  });

  test("verbose trace and redirect error never carry the token, cookie or query", async () => {
    const lines: string[] = [];
    const original = console.error;
    const previous = process.env["F402_FETCH_VERBOSE"];
    console.error = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    Reflect.set(process.env, "F402_FETCH_VERBOSE", "1");
    let message = "";
    let init: (RequestInit & { verbose?: unknown }) | undefined;
    try {
      await fetchWebLog({
        token: FAKE_TOKEN,
        cookieHeader: `cf_clearance=${FAKE_COOKIE}`,
        request: modeRequest("B"),
        baseUrl: "https://mock.test",
        fetchImpl: async (_url, requestInit) => {
          init = requestInit as RequestInit & { verbose?: unknown };
          return new Response("", {
            status: 302,
            headers: {
              location: `https://mock.test/login?token=${FAKE_COOKIE}`,
            },
          });
        },
      });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    } finally {
      console.error = original;
      if (previous === undefined) {
        Reflect.deleteProperty(process.env, "F402_FETCH_VERBOSE");
      } else {
        Reflect.set(process.env, "F402_FETCH_VERBOSE", previous);
      }
    }
    const all = `${lines.join("\n")}\n${message}`;
    expect(lines.length).toBeGreaterThan(0);
    expect(all).not.toContain(FAKE_TOKEN);
    expect(all).not.toContain(FAKE_COOKIE);
    expect(message).toContain("redirect HTTP 302");
    expect(message).not.toContain("F402_FETCH_VERBOSE");
    // Bun's native verbose fetch would print the headers verbatim, so it must not be requested.
    expect(init?.verbose).toBeUndefined();
  });
});
