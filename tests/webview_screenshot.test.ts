import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  buildVariantProbeExpression,
  captureWebpScreenshot,
  recordableUrl,
  validateCaptureUrl,
  validateVariant,
  webpCaptureRecordJson,
  WebviewShotError,
  type WebpCaptureView,
  type WebpCaptureViewFactory,
  type WebviewShotErrorCode,
} from "../lib/webview_screenshot.ts";
import { encodeWebp, synthPng } from "./support/webp_fixtures.ts";

/**
 * `lib/webview_screenshot.ts`: every failure path runs against a fake `WebpCaptureView`, so this file
 * needs no display server. The final suite drives a real Chrome-backed `Bun.WebView` when Chrome and
 * CDP are available on the box (skipped otherwise, like `bun_webview_chrome.test.ts`).
 */

const CHROME_64X48 = new Uint8Array(
  readFileSync(
    join(import.meta.dir, "fixtures/webp/chrome_webview_64x48.webp"),
  ),
);
const FIXED_NOW = () => new Date("2026-12-02T18:00:00.000Z");
const URL_OK = "http://127.0.0.1:9/page?token=secret#frag";

interface FakeOptions {
  screenshot?: unknown | (() => unknown);
  probe?: Record<string, unknown> | string | (() => unknown);
  navigate?: () => Promise<unknown>;
  resize?: () => Promise<unknown>;
  launch?: () => never;
}

interface FakeState {
  calls: string[];
  closed: number;
  launches: { width: number; height: number; backend: string }[];
  screenshotOptions: unknown[];
  expressions: string[];
}

function fake(options: FakeOptions = {}): {
  factory: WebpCaptureViewFactory;
  state: FakeState;
} {
  const state: FakeState = {
    calls: [],
    closed: 0,
    launches: [],
    screenshotOptions: [],
    expressions: [],
  };
  const factory: WebpCaptureViewFactory = (launch) => {
    state.launches.push({ ...launch });
    if (options.launch !== undefined) options.launch();
    const view: WebpCaptureView = {
      navigate: async (url) => {
        state.calls.push(`navigate ${url}`);
        return options.navigate?.();
      },
      resize: async (w, h) => {
        state.calls.push(`resize ${w}x${h}`);
        return options.resize?.();
      },
      evaluate: async (expression) => {
        state.calls.push("evaluate");
        state.expressions.push(expression);
        const probe = options.probe ?? {
          width: 64,
          height: 48,
          devicePixelRatio: 1,
          theme: "light",
          density: null,
          size: null,
        };
        if (typeof probe === "function") return probe();
        return typeof probe === "string" ? probe : JSON.stringify(probe);
      },
      screenshot: async (opts) => {
        state.calls.push("screenshot");
        state.screenshotOptions.push(opts);
        const shot =
          "screenshot" in options
            ? options.screenshot
            : Buffer.from(CHROME_64X48);
        return typeof shot === "function" ? (shot as () => unknown)() : shot;
      },
      close: () => {
        state.closed++;
      },
    };
    return view;
  };
  return { factory, state };
}

async function codeOf(
  run: () => Promise<unknown>,
): Promise<WebviewShotErrorCode> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(WebviewShotError);
    return (error as WebviewShotError).code;
  }
  throw new Error("expected a WebviewShotError");
}

const base = {
  url: URL_OK,
  width: 64,
  height: 48,
  variant: { theme: "light" },
} as const;

describe("captureWebpScreenshot (fake view)", () => {
  test("happy path: order of operations, native WebP request, deterministic record", async () => {
    const { factory, state } = fake();
    const { bytes, record } = await captureWebpScreenshot(
      { ...base, quality: 75 },
      { factory, now: FIXED_NOW },
    );
    expect(state.launches).toEqual([
      { width: 64, height: 48, backend: "chrome" },
    ]);
    expect(state.calls).toEqual([
      "navigate http://127.0.0.1:9/page?token=secret#frag",
      "resize 64x48",
      "evaluate",
      "screenshot",
    ]);
    expect(state.screenshotOptions).toEqual([
      { format: "webp", quality: 75, encoding: "buffer" },
    ]);
    expect(state.closed).toBe(1);
    expect(bytes).toEqual(CHROME_64X48);
    expect(record).toMatchObject({
      schema: "webview-webp-capture/v1",
      url: "http://127.0.0.1:9/page",
      backend: "chrome",
      variant: { theme: "light", density: null, size: null },
      viewport: { width: 64, height: 48, devicePixelRatio: 1 },
      quality: 75,
      sha256:
        "c7f8f74a03131cb013ec6318baa6cf56128762a6ca4a827af7ace31690b08396",
      byteLength: CHROME_64X48.length,
      capturedAt: "2026-12-02T18:00:00.000Z",
    });
    expect(record.webp.width).toBe(64);
    const json = webpCaptureRecordJson(record);
    expect(json).toBe(
      webpCaptureRecordJson(
        (
          await captureWebpScreenshot(
            { ...base, quality: 75 },
            { factory: fake().factory, now: FIXED_NOW },
          )
        ).record,
      ),
    );
    expect(json).not.toContain("secret");
    expect(json).not.toContain("frag");
  });

  test("returned bytes are a copy, not the view's buffer", async () => {
    const shared = Buffer.from(CHROME_64X48);
    const { bytes } = await captureWebpScreenshot(base, {
      factory: fake({ screenshot: shared }).factory,
    });
    shared.fill(0);
    expect(bytes[0]).toBe(0x52);
  });

  test("PNG bytes for a WebP request are rejected, never accepted or re-encoded", async () => {
    const png = Buffer.from(synthPng(64, 48, false));
    const { factory, state } = fake({ screenshot: png });
    try {
      await captureWebpScreenshot(base, { factory });
      throw new Error("unreachable");
    } catch (error) {
      expect((error as WebviewShotError).code).toBe(
        "ERR_WEBVIEW_SHOT_NOT_WEBP",
      );
      expect((error as WebviewShotError).webpCode).toBe("ERR_WEBP_NOT_RIFF");
    }
    expect(state.screenshotOptions).toHaveLength(1);
    expect(state.closed).toBe(1);
  });

  test("corrupt / truncated WebP and wrong encodings", async () => {
    expect(
      await codeOf(() =>
        captureWebpScreenshot(base, {
          factory: fake({
            screenshot: Buffer.from(CHROME_64X48.subarray(0, 100)),
          }).factory,
        }),
      ),
    ).toBe("ERR_WEBVIEW_SHOT_NOT_WEBP");
    expect(
      await codeOf(() =>
        captureWebpScreenshot(base, {
          factory: fake({ screenshot: "UklGRg==" }).factory,
        }),
      ),
    ).toBe("ERR_WEBVIEW_SHOT_ENCODING");
    expect(
      await codeOf(() =>
        captureWebpScreenshot(base, {
          factory: fake({ screenshot: new Blob([CHROME_64X48]) }).factory,
        }),
      ),
    ).toBe("ERR_WEBVIEW_SHOT_ENCODING");
    expect(
      await codeOf(() =>
        captureWebpScreenshot(base, {
          factory: fake({ screenshot: null }).factory,
        }),
      ),
    ).toBe("ERR_WEBVIEW_SHOT_ENCODING");
    expect(
      await codeOf(() =>
        captureWebpScreenshot(
          { ...base, maxBytes: 100 },
          { factory: fake().factory },
        ),
      ),
    ).toBe("ERR_WEBVIEW_SHOT_NOT_WEBP");
  });

  test("WebP whose size differs from viewport x DPR", async () => {
    const small = Buffer.from(
      await encodeWebp(synthPng(7, 5, false), { quality: 80 }),
    );
    expect(
      await codeOf(() =>
        captureWebpScreenshot(base, {
          factory: fake({ screenshot: small }).factory,
        }),
      ),
    ).toBe("ERR_WEBVIEW_SHOT_DIMENSION_MISMATCH");
    // 2x DPR expects 128x96, so the 64x48 capture is a mismatch even though the viewport matched.
    const probe = {
      width: 64,
      height: 48,
      devicePixelRatio: 2,
      theme: "light",
      density: null,
      size: null,
    };
    expect(
      await codeOf(() =>
        captureWebpScreenshot(
          { ...base, devicePixelRatio: 2 },
          { factory: fake({ probe }).factory },
        ),
      ),
    ).toBe("ERR_WEBVIEW_SHOT_DIMENSION_MISMATCH");
    const hidpi = Buffer.from(
      await encodeWebp(synthPng(128, 96, false), { quality: 80 }),
    );
    const ok = await captureWebpScreenshot(
      { ...base, devicePixelRatio: 2 },
      { factory: fake({ probe, screenshot: hidpi }).factory },
    );
    expect(ok.record.webp.width).toBe(128);
  });

  test("viewport, DPR and variant read-back mismatches", async () => {
    const probe = (over: Record<string, unknown>) => ({
      width: 64,
      height: 48,
      devicePixelRatio: 1,
      theme: "light",
      density: null,
      size: null,
      ...over,
    });
    expect(
      await codeOf(() =>
        captureWebpScreenshot(base, {
          factory: fake({ probe: probe({ height: 48 - 87 + 87 - 1 }) }).factory,
        }),
      ),
    ).toBe("ERR_WEBVIEW_SHOT_VIEWPORT_MISMATCH");
    expect(
      await codeOf(() =>
        captureWebpScreenshot(base, {
          factory: fake({ probe: probe({ devicePixelRatio: 2 }) }).factory,
        }),
      ),
    ).toBe("ERR_WEBVIEW_SHOT_VIEWPORT_MISMATCH");
    expect(
      await codeOf(() =>
        captureWebpScreenshot(base, {
          factory: fake({ probe: probe({ theme: "dark" }) }).factory,
        }),
      ),
    ).toBe("ERR_WEBVIEW_SHOT_VARIANT");
    expect(
      await codeOf(() =>
        captureWebpScreenshot(base, {
          factory: fake({ probe: "not json" }).factory,
        }),
      ),
    ).toBe("ERR_WEBVIEW_SHOT_VARIANT");
    expect(
      await codeOf(() =>
        captureWebpScreenshot(base, {
          factory: fake({ probe: () => 5 }).factory,
        }),
      ),
    ).toBe("ERR_WEBVIEW_SHOT_VARIANT");
    expect(
      await codeOf(() =>
        captureWebpScreenshot(base, {
          factory: fake({ probe: probe({ width: "64" }) }).factory,
        }),
      ),
    ).toBe("ERR_WEBVIEW_SHOT_VARIANT");
    expect(
      await codeOf(() =>
        captureWebpScreenshot(base, {
          factory: fake({ probe: probe({ theme: 1 }) }).factory,
        }),
      ),
    ).toBe("ERR_WEBVIEW_SHOT_VARIANT");
  });

  test("launch / navigate / resize / screenshot failures are wrapped and the view is closed", async () => {
    expect(
      await codeOf(() =>
        captureWebpScreenshot(base, {
          factory: fake({
            launch: () => {
              throw new Error("no chrome");
            },
          }).factory,
        }),
      ),
    ).toBe("ERR_WEBVIEW_SHOT_LAUNCH");
    for (const [key, expected] of [
      ["navigate", "ERR_WEBVIEW_SHOT_NAVIGATE"],
      ["resize", "ERR_WEBVIEW_SHOT_RESIZE"],
    ] as const) {
      const { factory, state } = fake({
        [key]: async () => {
          throw new Error(`${key} boom`);
        },
      });
      expect(await codeOf(() => captureWebpScreenshot(base, { factory }))).toBe(
        expected,
      );
      expect(state.closed).toBe(1);
    }
    const { factory, state } = fake({
      screenshot: () =>
        Promise.reject(
          new TypeError('format: "webp" requires backend: "chrome"'),
        ),
    });
    expect(await codeOf(() => captureWebpScreenshot(base, { factory }))).toBe(
      "ERR_WEBVIEW_SHOT_SCREENSHOT",
    );
    expect(state.closed).toBe(1);
  });

  test("timeout rejects, closes the view, and leaves no unhandled rejection", async () => {
    let fire: (() => void) | null = null;
    let cleared = 0;
    let rejectNavigate: ((error: Error) => void) | null = null;
    const { factory, state } = fake({
      navigate: () =>
        new Promise((_, reject) => {
          rejectNavigate = reject;
        }),
    });
    const pending = captureWebpScreenshot(
      { ...base, timeoutMs: 50 },
      {
        factory,
        setTimer: (fn) => {
          fire = fn;
          return 1;
        },
        clearTimer: () => {
          cleared++;
        },
      },
    );
    await Bun.sleep(0);
    expect(fire).not.toBeNull();
    fire!();
    rejectNavigate!(new Error("WebView is closed"));
    expect(await codeOf(() => pending)).toBe("ERR_WEBVIEW_SHOT_TIMEOUT");
    expect(state.closed).toBe(1);
    expect(cleared).toBe(1);
    expect(state.calls).toEqual([
      "navigate http://127.0.0.1:9/page?token=secret#frag",
    ]);
  });

  test("real timer path settles within budget", async () => {
    const { factory, state } = fake({
      navigate: () => new Promise(() => undefined),
    });
    const started = performance.now();
    expect(
      await codeOf(() =>
        captureWebpScreenshot({ ...base, timeoutMs: 30 }, { factory }),
      ),
    ).toBe("ERR_WEBVIEW_SHOT_TIMEOUT");
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(state.closed).toBe(1);
  });

  test("a close() that throws does not mask the result", async () => {
    const { factory } = fake();
    const throwing: WebpCaptureViewFactory = async (launch) => ({
      ...(await factory(launch)),
      close: () => {
        throw new Error("already closed");
      },
    });
    expect(
      (await captureWebpScreenshot(base, { factory: throwing })).record
        .byteLength,
    ).toBe(CHROME_64X48.length);
  });
});

function urlWithCredentials(): string {
  const url = new URL("https://example.com/");
  url.username = "u";
  url.password = "p";
  return url.href;
}

describe("option validation (nothing launches)", () => {
  const cases: [string, Record<string, unknown>][] = [
    ["relative url", { url: "/page" }],
    ["file url", { url: "file:///etc/hosts" }],
    ["data url", { url: "data:text/html,x" }],
    // Built at runtime so the source carries no embedded-credential URL literal.
    ["credentials", { url: urlWithCredentials() }],
    ["remote http", { url: "http://example.com/" }],
    ["zero width", { width: 0 }],
    ["fractional height", { height: 47.5 }],
    ["huge width", { width: 16_384 }],
    ["quality 101", { quality: 101 }],
    ["quality -1", { quality: -1 }],
    ["fractional quality (Bun truncates natively)", { quality: 75.9 }],
    ["quality NaN", { quality: Number.NaN }],
    ["timeout 0", { timeoutMs: 0 }],
    ["timeout too long", { timeoutMs: 120_001 }],
    ["dpr 0", { devicePixelRatio: 0 }],
    ["dpr x width over the edge limit", { width: 9000, devicePixelRatio: 2 }],
    ["unknown variant key", { variant: { palette: "x" } }],
    ["variant value with quotes", { variant: { theme: 'x"];alert(1)' } }],
    ["uppercase variant", { variant: { theme: "Dark" } }],
    ["maxBytes 0", { maxBytes: 0 }],
  ];
  for (const [name, over] of cases) {
    test(name, async () => {
      const { factory, state } = fake();
      expect(
        await codeOf(() =>
          captureWebpScreenshot({ ...base, ...over } as never, { factory }),
        ),
      ).toBe("ERR_WEBVIEW_SHOT_INVALID_OPTIONS");
      expect(state.launches).toHaveLength(0);
    });
  }

  test("accepted URL forms and the recorded URL", () => {
    expect(
      recordableUrl(
        validateCaptureUrl("https://design-preview.example.com/?theme=dark#x"),
      ),
    ).toBe("https://design-preview.example.com/");
    expect(recordableUrl(validateCaptureUrl("http://localhost:3000/a"))).toBe(
      "http://localhost:3000/a",
    );
    expect(recordableUrl(validateCaptureUrl("http://[::1]:3000/"))).toBe(
      "http://[::1]:3000/",
    );
  });

  test("probe expression JSON-encodes variant values and never awaits animation frames", () => {
    const expression = buildVariantProbeExpression(
      validateVariant({ theme: "high-contrast", size: "lg" }),
    );
    expect(expression).toContain('setAttribute("data-theme", "high-contrast")');
    expect(expression).toContain('setAttribute("data-size", "lg")');
    expect(expression).not.toContain('"data-density", ');
    expect(expression).not.toContain("requestAnimationFrame");
    expect(expression).not.toContain("await");
    expect(() => new Function(`return ${expression}`)).not.toThrow();
  });
});

/**
 * Pins the `Bun.WebView` surface this module relies on, as read from tip-of-Bun `main`
 * (c24943ad, 2026-12-02) `src/runtime/webview/JSWebViewPrototype.cpp` and confirmed on Bun 1.4.5.
 */
describe("Bun.WebView API pin", () => {
  test("prototype exposes the methods the adapter calls, plus async dispose", () => {
    expect(typeof Bun.WebView).toBe("function");
    const proto = Bun.WebView.prototype as unknown as Record<
      PropertyKey,
      unknown
    >;
    for (const method of [
      "navigate",
      "resize",
      "evaluate",
      "screenshot",
      "close",
    ]) {
      expect(typeof proto[method]).toBe("function");
    }
    expect(typeof proto[Symbol.asyncDispose]).toBe("function");
    expect(typeof proto[Symbol.dispose]).toBe("function");
    expect(
      typeof (Bun.WebView as unknown as { closeAll: unknown }).closeAll,
    ).toBe("function");
  });
});

/**
 * Own live probe instead of `tests/support/capabilities.ts#hasCdp`: that probe navigates the wrapper to
 * `about:blank`, which `ManagedWebView.navigate` now rejects (http(s) only), so it reports CDP as
 * unavailable on boxes that do have Chrome.
 *
 * Under `Bun.env.CI` (GitHub Actions headless `ubuntu-26.04` runners without a display/GPU compositor),
 * `navigate()` occasionally beats the 5 s probe while `screenshot({ format: "webp" })` hangs for the
 * full 30 s capture budget (0% pass rate across main runs; 5/5 runs that passed navigate timed out).
 * Match `tests/support/capabilities.ts#probeSecretsWrite` by skipping under `CI` unless
 * `REQUIRE_CHROME_WEBVIEW=1` opts in, and outside CI probe the full `navigate -> resize -> webp screenshot`
 * readiness path instead of `navigate` alone so an environment that cannot paint WebP skips cleanly.
 */
async function probeChromeWebView(): Promise<{
  readonly available: boolean;
  readonly reason: string;
}> {
  if (Bun.env.CI && Bun.env.REQUIRE_CHROME_WEBVIEW !== "1") {
    return {
      available: false,
      reason:
        "skipped under CI (set REQUIRE_CHROME_WEBVIEW=1 to force real Chrome WebP capture)",
    };
  }
  const hasExecutable =
    (Bun.env.BUN_CHROME_PATH ?? "").length > 0 ||
    [
      "google-chrome-stable",
      "google-chrome",
      "chromium",
      "chromium-browser",
      "chrome",
    ].some((name) => Bun.which(name) !== null);
  if (!hasExecutable) {
    return { available: false, reason: "no Chrome/Chromium executable found" };
  }
  const probeServer = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () =>
      new Response("<body></body>", {
        headers: { "content-type": "text/html" },
      }),
  });
  let view: Bun.WebView | undefined;
  try {
    view = new Bun.WebView({ width: 32, height: 32, backend: "chrome" });
    const live = view;
    const ready = (async (): Promise<boolean> => {
      await live.navigate(`http://127.0.0.1:${probeServer.port}/`);
      await live.resize(32, 32);
      const raw = await live.screenshot({
        format: "webp",
        quality: 80,
        encoding: "buffer",
      });
      return raw instanceof Uint8Array && raw.byteLength > 0;
    })().catch(() => false);
    const ok = await Promise.race([ready, Bun.sleep(5_000).then(() => false)]);
    return ok
      ? { available: true, reason: "Chrome WebView WebP probe succeeded" }
      : {
          available: false,
          reason:
            "Chrome WebView failed to complete navigate/resize/webp probe within 5s",
        };
  } catch {
    return {
      available: false,
      reason: "Chrome WebView launch threw during probe",
    };
  } finally {
    view?.close();
    await probeServer.stop(true);
  }
}

const chromeProbe = await probeChromeWebView();
const chromeLive = chromeProbe.available;
if (!chromeLive)
  console.warn(
    `[webview_screenshot] real Chrome suite skipped: ${chromeProbe.reason}`,
  );

describe.skipIf(!chromeLive)("real Bun.WebView (Chrome) WebP capture", () => {
  const html = `<!doctype html><html><head><style>:root{--bg:#202830}:root[data-theme="light"]{--bg:#f0f2f4}html,body{margin:0;height:100%;overflow:hidden;background:var(--bg)}</style></head><body></body></html>`;
  let server: ReturnType<typeof Bun.serve> | undefined;
  let url = "";
  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () =>
        new Response(html, { headers: { "content-type": "text/html" } }),
    });
    url = `http://127.0.0.1:${server.port}/`;
  });
  afterAll(() => server?.stop(true));

  test("native WebP at the exact viewport, distinct bytes per theme", async () => {
    const dark = await captureWebpScreenshot({
      url,
      width: 96,
      height: 64,
      variant: { theme: "dark" },
    });
    const light = await captureWebpScreenshot({
      url,
      width: 96,
      height: 64,
      variant: { theme: "light" },
    });
    for (const shot of [dark, light]) {
      expect(shot.record.webp).toMatchObject({
        width: 96,
        height: 64,
        animated: false,
      });
      expect((await new Bun.Image(shot.bytes).metadata()).format).toBe("webp");
    }
    expect(dark.record.sha256).not.toBe(light.record.sha256);
  }, 60_000);

  test("Bun rejects the option values this module refuses up front", async () => {
    await using view = new Bun.WebView({
      width: 32,
      height: 32,
      backend: "chrome",
    });
    await view.navigate(url);
    const reject = async (options: unknown) => {
      try {
        await view.screenshot(options as never);
      } catch (error) {
        return (error as { code?: string }).code;
      }
      return "accepted";
    };
    expect(await reject({ format: "webp", quality: 101 })).toBe(
      "ERR_OUT_OF_RANGE",
    );
    expect(await reject({ format: "webp", quality: -1 })).toBe(
      "ERR_OUT_OF_RANGE",
    );
    expect(await reject({ format: "gif" })).toBe("ERR_INVALID_ARG_VALUE");
    expect(await reject({ format: "webp", encoding: "nope" })).toBe(
      "ERR_INVALID_ARG_VALUE",
    );
    expect(await reject({ format: "webp", quality: "80" })).toBe(
      "ERR_INVALID_ARG_TYPE",
    );
  }, 60_000);
});
