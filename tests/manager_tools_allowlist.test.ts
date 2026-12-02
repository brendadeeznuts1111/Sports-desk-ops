/**
 * Issue #304: Tier A read-only allow-list on the shared Manager Tools fetch path. Every refusal
 * must happen BEFORE fetch is called; the spies below prove no request left the process.
 */
import { afterEach, describe, expect, test } from "bun:test";

import {
  EndpointNotAllowedError,
  MANAGER_READ_REPORT_KINDS,
  MANAGER_TOOLS_ALLOWED_ROUTES,
  MANAGER_TOOLS_ORIGIN,
  assertManagerRequestAllowed,
  guardManagerFetch,
} from "../lib/manager_tools_allowlist.ts";
import {
  fetchManagerJson,
  getJsonWithRetry,
  postJsonWithRetry,
  postManagerJson,
} from "../lib/manager_fetch.ts";
import {
  AJAX_URL,
  SIGNIN_URL,
  bootstrapGanchrowSession,
  fetchBetReportRowsFromPayload,
} from "../scripts/fetch-bet-tally.ts";
import { probeManagerEndpoint } from "../lib/gslive_manager_endpoints.ts";

const ORIGIN = MANAGER_TOOLS_ORIGIN;
const AJAX = `${ORIGIN}/manager-tools/ajax.php`;
const SIGNIN = `${ORIGIN}/api/v3/manager-tools/signin/`;
const PROD = (name: string): string | undefined =>
  name === "NODE_ENV" ? "production" : undefined;

function allowed(request: Parameters<typeof assertManagerRequestAllowed>[0]) {
  return assertManagerRequestAllowed(request, PROD);
}

function refusal(
  request: Parameters<typeof assertManagerRequestAllowed>[0],
): string {
  try {
    assertManagerRequestAllowed(request, PROD);
  } catch (error) {
    expect(error).toBeInstanceOf(EndpointNotAllowedError);
    return (error as EndpointNotAllowedError).reason;
  }
  throw new Error(
    `expected a refusal for ${request.method ?? "GET"} ${request.url}`,
  );
}

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Replace global fetch with a spy that fails the test if it is ever reached. */
function spyGlobalFetch(): { calls: () => number } {
  let calls = 0;
  globalThis.fetch = Object.assign(
    async () => {
      calls += 1;
      return Response.json({ reached: true });
    },
    { preconnect: realFetch.preconnect },
  ) as typeof fetch;
  return { calls: () => calls };
}

describe("allowed read-only routes", () => {
  test("every documented route has a reason and a unique path", () => {
    const paths = MANAGER_TOOLS_ALLOWED_ROUTES.map((route) => route.pathname);
    expect(new Set(paths).size).toBe(paths.length);
    for (const route of MANAGER_TOOLS_ALLOWED_ROUTES)
      expect(route.why.length).toBeGreaterThan(0);
  });

  test("report kinds, vocab, config, common, i18n, live data", () => {
    for (const kind of MANAGER_READ_REPORT_KINDS) {
      expect(
        allowed({
          url: `${ORIGIN}/manager-tools/reports/?from=1&to=2&kind=${kind}&partnerId=9001`,
        }),
      ).toBe("reports");
    }
    expect(
      allowed({ url: `${ORIGIN}/manager-tools/reports/periods/index.php` }),
    ).toBe("report-periods");
    expect(allowed({ url: `${ORIGIN}/manager-tools/partnerConfig/` })).toBe(
      "partner-config",
    );
    expect(allowed({ url: `${ORIGIN}/api/v3/manager-tools/common/` })).toBe(
      "common",
    );
    expect(
      allowed({
        url: `${ORIGIN}/manager-tools/translations/v2/getI18nResources/index.php?lng=en&ns=translation&appId=2`,
      }),
    ).toBe("i18n");
    expect(
      allowed({
        url: `${ORIGIN}/live/data?countries=true&leagues=true&sports=true`,
      }),
    ).toBe("live-data");
  });

  test("ajax getBetReport (object or serialised body) and the checkSession probe", () => {
    expect(
      allowed({ method: "POST", url: AJAX, body: { action: "getBetReport" } }),
    ).toBe("getBetReport");
    expect(
      allowed({
        method: "post",
        url: AJAX,
        body: JSON.stringify({ action: "getBetReport", sId: "" }),
      }),
    ).toBe("getBetReport");
    expect(
      allowed({ method: "POST", url: SIGNIN, body: { checkSession: true } }),
    ).toBe("checkSession");
  });
});

describe("blocked by construction", () => {
  test("known writes and unapproved ajax actions", () => {
    for (const action of [
      "addBetLogEntries",
      "logout",
      "getBetLog",
      "getEventLog",
      "settleBet",
      "regrade",
      "cancelBet",
      "voidBet",
    ]) {
      expect(
        refusal({ method: "POST", url: AJAX, body: { action } }),
      ).toContain(action);
    }
    expect(
      refusal({ method: "POST", url: AJAX, body: { action: "updateLimits" } }),
    ).toContain("looks like a write");
    expect(
      refusal({
        method: "POST",
        url: AJAX,
        body: { action: "getSomethingElse" },
      }),
    ).toContain("not allow-listed");
    expect(refusal({ method: "POST", url: AJAX, body: {} })).toContain(
      "<missing>",
    );
    expect(refusal({ method: "POST", url: AJAX, body: "not json" })).toContain(
      "<missing>",
    );
    expect(
      refusal({
        method: "POST",
        url: `${AJAX}?action=logout`,
        body: { action: "getBetReport" },
      }),
    ).toContain("logout");
  });

  test("the /api/Log/ surface, whatever the casing or method", () => {
    expect(refusal({ url: `${ORIGIN}/api/Log/anything` })).toContain(
      "/api/Log/",
    );
    expect(
      refusal({ method: "POST", url: `${ORIGIN}/API/LOG/`, body: {} }),
    ).toContain("/api/Log/");
  });

  test("credential sign-in and anything but the bare checkSession probe", () => {
    expect(
      refusal({
        method: "POST",
        url: SIGNIN,
        body: { username: "SYNTH_USER", password: "x" },
      }),
    ).toContain("credential");
    expect(
      refusal({
        method: "POST",
        url: SIGNIN,
        body: { checkSession: true, extra: 1 },
      }),
    ).toContain("checkSession");
    expect(
      refusal({ method: "POST", url: SIGNIN, body: { checkSession: false } }),
    ).toContain("checkSession");
    expect(refusal({ url: SIGNIN })).toContain("only POST");
  });

  test("unexpected methods, hosts, schemes, paths, kinds and credentials in URLs", () => {
    for (const method of ["PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"]) {
      expect(refusal({ method, url: AJAX })).toContain(`method ${method}`);
    }
    expect(
      refusal({
        url: "https://example.invalid/manager-tools/reports/?kind=summary-report",
      }),
    ).toContain("not the Manager Tools origin");
    expect(
      refusal({
        url: "http://plive.sportswidgets.pro/manager-tools/partnerConfig/",
      }),
    ).toContain("not the Manager Tools origin");
    expect(
      refusal({
        url: "https://plive.sportswidgets.pro:8443/manager-tools/partnerConfig/",
      }),
    ).toContain("not the Manager Tools origin");
    // Built at runtime: a userinfo literal would trip the repo's URL-credential audit.
    const withUserinfo = new URL(`${ORIGIN}/manager-tools/partnerConfig/`);
    withUserinfo.username = "synthetic";
    expect(refusal({ url: withUserinfo.href })).toContain("credentials");
    expect(refusal({ url: `${ORIGIN}/manager-tools/getLines.php` })).toContain(
      "not on the read-only allow-list",
    );
    expect(refusal({ url: `${ORIGIN}/Manager-Tools/ajax.php` })).toContain(
      "not on the read-only allow-list",
    );
    expect(refusal({ url: AJAX })).toContain("only POST");
    expect(
      refusal({ url: `${ORIGIN}/manager-tools/reports/?kind=delete-report` }),
    ).toContain("delete-report");
    expect(refusal({ url: `${ORIGIN}/manager-tools/reports/` })).toContain(
      "kind",
    );
    expect(
      refusal({ url: `${ORIGIN}/manager-tools/partnerConfig/?action=save` }),
    ).toContain("action");
    expect(
      refusal({
        method: "GET",
        url: `${ORIGIN}/manager-tools/partnerConfig/`,
        body: { a: 1 },
      }),
    ).toContain("no body");
    expect(refusal({ url: "not a url" })).toContain("does not parse");
  });

  test("loopback stand-ins are accepted only under bun test", () => {
    expect(refusal({ url: "http://127.0.0.1:9/anything" })).toContain(
      "loopback",
    );
    expect(
      assertManagerRequestAllowed(
        { url: "http://127.0.0.1:9/anything" },
        () => "test",
      ),
    ).toBe("loopback-test");
    // The deny-list still applies on loopback.
    expect(() =>
      assertManagerRequestAllowed(
        {
          method: "POST",
          url: "http://127.0.0.1:9/ajax.php",
          body: { action: "logout" },
        },
        () => "test",
      ),
    ).toThrow(EndpointNotAllowedError);
  });
});

describe("refusals happen before fetch", () => {
  test("lib/manager_fetch.ts: a blocked write never reaches the network", async () => {
    const spy = spyGlobalFetch();
    await expect(
      postManagerJson(AJAX, "GSID=synthetic", { action: "addBetLogEntries" }),
    ).rejects.toBeInstanceOf(EndpointNotAllowedError);
    await expect(
      postJsonWithRetry(AJAX, "GSID=synthetic", { action: "logout" }, "t"),
    ).rejects.toBeInstanceOf(EndpointNotAllowedError);
    await expect(
      fetchManagerJson(`${ORIGIN}/api/Log/`, "GSID=synthetic"),
    ).rejects.toBeInstanceOf(EndpointNotAllowedError);
    await expect(
      fetchManagerJson(
        `${ORIGIN}/manager-tools/partnerConfig/`,
        "GSID=synthetic",
        { method: "DELETE" },
      ),
    ).rejects.toBeInstanceOf(EndpointNotAllowedError);
    await expect(
      getJsonWithRetry("https://example.invalid/x", "GSID=synthetic", "t"),
    ).rejects.toBeInstanceOf(EndpointNotAllowedError);
    expect(spy.calls()).toBe(0);
  });

  test("lib/manager_fetch.ts: an allowed read goes through", async () => {
    const spy = spyGlobalFetch();
    const res = await postManagerJson(AJAX, "GSID=synthetic", {
      action: "getBetReport",
    });
    expect(res.ok).toBe(true);
    expect(spy.calls()).toBe(1);
  });

  test("scripts/fetch-bet-tally.ts: getBetReport and the session probe are guarded", async () => {
    let calls = 0;
    const fetchImpl = async (): Promise<Response> => {
      calls += 1;
      return Response.json({ rows: [], ganchrowSessionId: "synthetic-gate" });
    };
    const payload = { action: "getBetReport", from: 1, to: 2 };
    await expect(
      fetchBetReportRowsFromPayload({
        payload,
        cookieHeader: "GSID=synthetic",
        fetchImpl,
        url: "https://example.invalid/manager-tools/ajax.php",
      }),
    ).rejects.toBeInstanceOf(EndpointNotAllowedError);
    await expect(
      fetchBetReportRowsFromPayload({
        payload,
        cookieHeader: "GSID=synthetic",
        fetchImpl,
        url: `${ORIGIN}/manager-tools/getLines.php`,
      }),
    ).rejects.toBeInstanceOf(EndpointNotAllowedError);
    expect(calls).toBe(0);

    await fetchBetReportRowsFromPayload({
      payload,
      cookieHeader: "GSID=synthetic",
      fetchImpl,
    });
    expect(
      await bootstrapGanchrowSession({
        cookieHeader: "GSID=synthetic",
        fetchImpl,
      }),
    ).toBe("synthetic-gate");
    expect(calls).toBe(2);
    expect(AJAX_URL).toBe(AJAX);
    expect(SIGNIN_URL).toBe(SIGNIN);
  });

  test("guardManagerFetch wraps any fetch implementation", async () => {
    let calls = 0;
    const guarded = guardManagerFetch(async () => {
      calls += 1;
      return new Response("{}");
    });
    await expect(
      guarded(AJAX, {
        method: "POST",
        body: JSON.stringify({ action: "getEventLog" }),
      }),
    ).rejects.toBeInstanceOf(EndpointNotAllowedError);
    expect(calls).toBe(0);
    await guarded(AJAX, {
      method: "POST",
      body: JSON.stringify({ action: "getBetReport" }),
    });
    expect(calls).toBe(1);
  });

  test("endpoint probes build only allow-listed URLs", async () => {
    const seen: string[] = [];
    const result = await probeManagerEndpoint("summary-report", {
      cookieHeader: "",
      partnerId: 9001,
      window: { fromEpochSec: 1, toEpochSec: 2 },
      fetchImpl: (async (input: string | URL | Request) => {
        seen.push(String(input));
        return Response.json([]);
      }) as typeof fetch,
    });
    expect(result.status).toBe("ok");
    expect(seen).toHaveLength(1);
    expect(() =>
      assertManagerRequestAllowed({ url: seen[0] ?? "" }, PROD),
    ).not.toThrow();
  });
});

describe("getBetReport dateFilterBy", () => {
  const AJAX = `${MANAGER_TOOLS_ORIGIN}/manager-tools/ajax.php`;

  test("calcTime and logTime pass; betTime, empty and null are refused before fetch", () => {
    for (const dateFilterBy of ["calcTime", "logTime"]) {
      expect(
        assertManagerRequestAllowed(
          {
            method: "POST",
            url: AJAX,
            body: { action: "getBetReport", dateFilterBy },
          },
          PROD,
        ),
      ).toBe("getBetReport");
    }
    for (const dateFilterBy of ["betTime", "", null]) {
      expect(() =>
        assertManagerRequestAllowed(
          {
            method: "POST",
            url: AJAX,
            body: JSON.stringify({ action: "getBetReport", dateFilterBy }),
          },
          PROD,
        ),
      ).toThrow(EndpointNotAllowedError);
    }
  });

  test("a body without dateFilterBy keeps its existing verdict", () => {
    expect(
      assertManagerRequestAllowed(
        { method: "POST", url: AJAX, body: { action: "getBetReport" } },
        PROD,
      ),
    ).toBe("getBetReport");
  });
});
