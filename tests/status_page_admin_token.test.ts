/**
 * @file tests/status_page_admin_token.test.ts
 * @description `static/status.html` admin-token input: typed by the operator, kept in
 * sessionStorage only, sent as a Bearer header to `/api/status` alone, never embedded in the
 * file, and a minimal `{restricted:true}` payload renders without errors. Fake token values only.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";

const ROOT = resolve(import.meta.dir, "..");
const html = readFileSync(resolve(ROOT, "static/status.html"), "utf8");
const FAKE_TOKEN = "fake-admin-token-0000";

describe("static/status.html admin token contract", () => {
  test("keeps the token in sessionStorage only and never in the file", () => {
    expect(html).toContain("sessionStorage");
    expect(html).not.toContain("localStorage");
    expect(html).not.toMatch(/document\.cookie/);
    expect(html).toMatch(
      /id="admin-token"[^>]*type="password"|type="password"[^>]*id="admin-token"/s,
    );
    expect(html).not.toMatch(/Bearer\s+[A-Za-z0-9_-]{12,}/);
  });
});

type Recorded = { path: string; headers: Record<string, string> };

function stubElement(): unknown {
  const store: Record<string | symbol, unknown> = {
    children: [],
    style: {},
    classList: { add() {}, remove() {}, toggle() {} },
    dataset: {},
    value: "",
    hidden: false,
  };
  return new Proxy(store, {
    get(target, key) {
      if (key in target) return target[key];
      if (key === "then") return undefined;
      return () => stubElement();
    },
    set(target, key, value) {
      target[key] = value;
      return true;
    },
  });
}

async function loadPage(respond: (path: string) => unknown): Promise<{
  calls: Recorded[];
  refreshAll: () => Promise<void>;
  writeStoredToken: (value: string) => void;
  state: { status: { data: { restricted?: boolean } } };
}> {
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
  const elements = new Map<string, unknown>();
  const session = new Map<string, string>();
  const calls: Recorded[] = [];
  const documentStub = {
    getElementById(id: string) {
      if (!elements.has(id)) elements.set(id, stubElement());
      return elements.get(id);
    },
    createElement: () => stubElement(),
    createTextNode: () => stubElement(),
    addEventListener() {},
    querySelector: () => stubElement(),
    querySelectorAll: () => [],
    visibilityState: "visible",
    body: stubElement(),
  };
  const globals: Record<string, unknown> = {
    document: documentStub,
    window: { location: { host: "test" } },
    sessionStorage: {
      getItem: (k: string) => session.get(k) ?? null,
      setItem: (k: string, v: string) => void session.set(k, v),
      removeItem: (k: string) => void session.delete(k),
    },
    navigator: { clipboard: {} },
    Node: class {},
    performance,
    AbortController,
    Response,
    console,
    setTimeout,
    clearTimeout,
    Promise,
    setInterval: () => 0,
    fetch: (path: string, init?: { headers?: Record<string, string> }) => {
      calls.push({ path, headers: init?.headers ?? {} });
      return Promise.resolve(new Response(JSON.stringify(respond(path))));
    },
  };
  const api = runInNewContext(
    `${script}\n;({ state, refreshAll, writeStoredToken });`,
    globals,
  ) as Awaited<ReturnType<typeof loadPage>>;
  await Bun.sleep(100);
  return { ...api, calls };
}

describe("static/status.html with a restricted /api/status", () => {
  const respond = (path: string): unknown =>
    path === "/api/status"
      ? {
          ok: true,
          status: "serving",
          restricted: true,
          timestamp: "2026-01-01T00:00:00.000Z",
        }
      : { ok: true };

  test("renders the minimal payload without throwing and sends no Authorization without a token", async () => {
    const page = await loadPage(respond);
    expect(page.state.status.data.restricted).toBe(true);
    const status = page.calls.filter((c) => c.path === "/api/status");
    expect(status.length).toBeGreaterThan(0);
    for (const call of status)
      expect(call.headers.Authorization).toBeUndefined();
  });

  test("a typed token goes out as a Bearer header on /api/status only", async () => {
    const page = await loadPage(respond);
    page.calls.length = 0;
    page.writeStoredToken(FAKE_TOKEN);
    await page.refreshAll();
    const withAuth = page.calls.filter(
      (c) => c.headers.Authorization !== undefined,
    );
    expect(withAuth.map((c) => c.path)).toEqual(["/api/status"]);
    expect(withAuth[0]?.headers.Authorization).toBe(`Bearer ${FAKE_TOKEN}`);
  });
});
