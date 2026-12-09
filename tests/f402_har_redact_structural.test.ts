import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  prepareRedactedHarText,
  redactHarJsonText,
} from "../lib/f402_har_redact_stream.ts";
import { sweepRedactedCaptureText } from "../lib/f402_har_redaction_sweep.ts";

// All values are fake and carry a marker so a leak is easy to grep for.
const FAKE = {
  cookie: "sid-fakecookie-AAAA1111",
  setCookie: "sid-fakesetcookie-BBBB2222",
  basic: "ZmFrZXVzZXI6ZmFrZXBhc3M",
  apiKey: "fakeapikey-CCCC3333",
  query: "faketokenquery-DDDD4444",
  param: "fakeformtoken-EEEE5555",
  json: "fakejsonsecret-FFFF6666",
  redirect: "fakeredirect-GGGG7777",
  cookieJar: "fakejarvalue-HHHH8888",
};

function rawDevToolsHar() {
  return {
    log: {
      version: "1.2",
      entries: [
        {
          request: {
            method: "POST",
            url: `https://example.test/api/x?token=${FAKE.query}&page=2`,
            headers: [
              { name: "Cookie", value: `session=${FAKE.cookie}; theme=dark` },
              { name: "Authorization", value: `Basic ${FAKE.basic}` },
              { name: "X-Api-Key", value: FAKE.apiKey },
              { name: "Accept", value: "application/json" },
            ],
            cookies: [{ name: "anything", value: FAKE.cookieJar }],
            queryString: [
              { name: "token", value: FAKE.query },
              { name: "page", value: "2" },
            ],
            postData: {
              mimeType: "application/x-www-form-urlencoded",
              params: [{ name: "access_token", value: FAKE.param }],
              text: `access_token=${FAKE.param}&keep=1`,
            },
          },
          response: {
            status: 302,
            redirectURL: `https://example.test/next?api_key=${FAKE.redirect}`,
            headers: [
              { name: "Set-Cookie", value: `sid=${FAKE.setCookie}; HttpOnly` },
              {
                name: "Location",
                value: `https://example.test/next?api_key=${FAKE.redirect}`,
              },
              { name: "Content-Type", value: "application/json" },
            ],
            cookies: [{ name: "sid", value: FAKE.setCookie }],
            content: { mimeType: "application/json", text: "{}" },
          },
        },
        {
          request: {
            method: "POST",
            url: "https://example.test/json",
            headers: [],
            postData: {
              mimeType: "application/json",
              text: JSON.stringify({ access_token: FAKE.json, keep: "ok" }),
            },
          },
          response: { status: 200, headers: [] },
        },
      ],
    },
  };
}

describe("structural HAR redaction", () => {
  const redacted = redactHarJsonText(
    `${JSON.stringify(rawDevToolsHar(), null, 2)}\n`,
  );

  test("no fake secret value survives", () => {
    for (const value of Object.values(FAKE)) {
      expect(redacted).not.toContain(value);
    }
  });

  test("benign values and shape are kept", () => {
    const har = JSON.parse(redacted);
    const [first] = har.log.entries;
    expect(first.request.url).toBe(
      "https://example.test/api/x?token=REDACTED&page=2",
    );
    const accept = first.request.headers.find(
      (h: { name: string }) => h.name === "Accept",
    );
    expect(accept.value).toBe("application/json");
    expect(first.request.queryString[1]).toEqual({ name: "page", value: "2" });
    expect(first.request.postData.text).toContain("keep=1");
    expect(redacted.endsWith("\n")).toBe(true);
    expect(JSON.parse(har.log.entries[1].request.postData.text)).toEqual({
      access_token: "[REDACTED]",
      keep: "ok",
    });
  });

  test("header names are matched case-insensitively", () => {
    const har = {
      log: {
        entries: [
          {
            request: {
              url: "https://example.test/",
              headers: [
                { name: "COOKIE", value: "a=fakecase-IIII9999" },
                { name: "x-API-key", value: "fakecase-JJJJ0000" },
              ],
            },
            response: { headers: [] },
          },
        ],
      },
    };
    const out = redactHarJsonText(JSON.stringify(har));
    expect(out).not.toContain("fakecase");
  });

  test("redacted output passes the sweep and redaction is idempotent", () => {
    expect(sweepRedactedCaptureText(redacted)).toEqual([]);
    expect(redactHarJsonText(redacted)).toBe(redacted);
  });

  test("prepareRedactedHarText (live-capture path) still works", () => {
    const live = {
      log: {
        entries: [
          {
            request: {
              method: "POST",
              url: "https://example.test/cloud/api/Manager/ListAgents",
              headers: [{ name: "x-requested-with", value: "XMLHttpRequest" }],
            },
            response: {
              status: 200,
              headers: [{ name: "content-type", value: "application/json" }],
              content: { mimeType: "application/json", text: "{}" },
            },
          },
        ],
      },
    };
    const prepared = prepareRedactedHarText(live);
    expect(JSON.parse(prepared.redactedText)).toEqual(live);
  });

  test("non-JSON text falls back to the text passes", () => {
    expect(
      redactHarJsonText("Authorization: Bearer abcdefghijkl"),
    ).not.toContain("abcdefghijkl");
  });
});

describe("HAR sweep structural check", () => {
  test("flags raw DevTools exports that the text rules missed", () => {
    const raw = JSON.stringify(rawDevToolsHar(), null, 2);
    const codes = sweepRedactedCaptureText(raw).map((v) => v.code);
    expect(codes).toContain("unredacted_har_field");
    const details = sweepRedactedCaptureText(raw)
      .map((v) => v.detail)
      .join("\n");
    expect(details).toContain('header "X-Api-Key"');
    expect(details).toContain('queryString "token"');
    expect(details).not.toContain(FAKE.apiKey);
  });

  test("flags a plain Cookie header and a credential query value", () => {
    const har = {
      log: {
        entries: [
          {
            request: {
              url: "https://example.test/?token=fakesweep-KKKK1111",
              headers: [{ name: "cookie", value: "k=fakesweep-LLLL2222" }],
            },
            response: {},
          },
        ],
      },
    };
    const violations = sweepRedactedCaptureText(JSON.stringify(har));
    expect(
      violations.filter((v) => v.code === "unredacted_har_field").length,
    ).toBe(2);
  });

  test("the committed redacted HAR still passes", () => {
    const path =
      "docs/evidence/captures/har/manager-boot-pipeline-proven.redacted.har.json";
    expect(sweepRedactedCaptureText(readFileSync(path, "utf8"))).toEqual([]);
  });
});
