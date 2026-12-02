/**
 * @file lib/webview_screenshot.ts
 * @description Strict `Bun.WebView` WebP capture: native WebP only, exact viewport, parsed + verified bytes.
 *
 * API pinned against Bun 1.4.5 and tip-of-Bun `src/runtime/webview/JSWebViewPrototype.cpp` +
 * `docs/runtime/webview.mdx`:
 *
 * - `screenshot({ format, quality, encoding })`: `format` is `"png" | "jpeg" | "webp"`
 *   (`ERR_INVALID_ARG_VALUE` otherwise); `"webp"` on the WebKit backend throws
 *   `ERR_METHOD_NOT_IMPLEMENTED` (`format: "webp" requires backend: "chrome"`); `quality` must be a
 *   finite number in 0..100 (`ERR_OUT_OF_RANGE`) and is truncated to an integer natively, so this module
 *   only accepts integers; `encoding: "buffer"` returns a Node `Buffer`.
 * - On Chrome the constructor's `width`/`height` size the outer window (inner height is 87 px
 *   shorter on Linux headless), so the exact viewport only exists after a post-navigation `resize()`.
 * - `close()` / `Symbol.asyncDispose` tear the tab down; pending operations reject once closed.
 *
 * Strictness: WebP is always requested natively from the Chrome backend and never re-encoded from a
 * PNG/JPEG fallback; every buffer goes through `parseWebpMetadata` and must match the measured viewport
 * times the device pixel ratio exactly. The browser is reached through `WebpCaptureView` so every failure
 * path is unit-testable without a display server.
 */

import {
  assertWebpMetadata,
  isWebpMetadataError,
  parseWebpMetadata,
  type WebpMetadata,
} from "./webp_metadata.ts";

export type WebviewShotErrorCode =
  | "ERR_WEBVIEW_SHOT_INVALID_OPTIONS"
  | "ERR_WEBVIEW_SHOT_LAUNCH"
  | "ERR_WEBVIEW_SHOT_NAVIGATE"
  | "ERR_WEBVIEW_SHOT_RESIZE"
  | "ERR_WEBVIEW_SHOT_VARIANT"
  | "ERR_WEBVIEW_SHOT_VIEWPORT_MISMATCH"
  | "ERR_WEBVIEW_SHOT_SCREENSHOT"
  | "ERR_WEBVIEW_SHOT_ENCODING"
  | "ERR_WEBVIEW_SHOT_NOT_WEBP"
  | "ERR_WEBVIEW_SHOT_DIMENSION_MISMATCH"
  | "ERR_WEBVIEW_SHOT_TIMEOUT";

export class WebviewShotError extends Error {
  readonly code: WebviewShotErrorCode;
  /** The `ERR_WEBP_*` code when the bytes failed WebP validation. */
  readonly webpCode: string | null;

  constructor(
    code: WebviewShotErrorCode,
    message: string,
    options?: ErrorOptions & { webpCode?: string },
  ) {
    super(`${code}: ${message}`, options);
    this.name = "WebviewShotError";
    this.code = code;
    this.webpCode = options?.webpCode ?? null;
  }
}

/** The slice of `Bun.WebView` this module uses; tests pass a fake. */
export interface WebpCaptureView {
  navigate(url: string): Promise<unknown>;
  resize(width: number, height: number): Promise<unknown>;
  evaluate(expression: string): Promise<unknown>;
  screenshot(options: {
    format: "webp";
    quality: number;
    encoding: "buffer";
  }): Promise<unknown>;
  close(): unknown;
}

export interface WebpCaptureLaunch {
  readonly width: number;
  readonly height: number;
  readonly backend: "chrome";
}

export type WebpCaptureViewFactory = (
  launch: WebpCaptureLaunch,
) => WebpCaptureView | Promise<WebpCaptureView>;

/** Default factory: a real Chrome-backed `Bun.WebView` (WebP needs Chrome on every Bun build). */
export const bunWebViewFactory: WebpCaptureViewFactory = (launch) =>
  new Bun.WebView({
    width: launch.width,
    height: launch.height,
    backend: launch.backend,
  });

/** Design variant applied as `data-*` attributes on `<html>` (`:root[data-theme="light"]` etc.). */
export interface CaptureVariant {
  readonly theme?: string;
  readonly density?: string;
  readonly size?: string;
}

export interface WebpCaptureOptions {
  readonly url: string;
  /** CSS-pixel viewport; must be integers in 1..16383. */
  readonly width: number;
  readonly height: number;
  /** Integer 0..100 (default 80). */
  readonly quality?: number;
  readonly variant?: CaptureVariant;
  /**
   * Expected `devicePixelRatio`; the capture rejects any other ratio. Default 1 so a HiDPI machine
   * cannot silently produce 2x images.
   */
  readonly devicePixelRatio?: number;
  /** Whole-capture budget (launch through parse), default 30 s, max 120 s. */
  readonly timeoutMs?: number;
  /** Byte cap on the screenshot (default 16 MiB). */
  readonly maxBytes?: number;
  /** Allow plain `http:` only for loopback hosts (default). Remote pages must be `https:`. */
  readonly allowRemoteHttp?: false;
}

export interface WebpCaptureDeps {
  readonly factory?: WebpCaptureViewFactory;
  readonly now?: () => Date;
  readonly setTimer?: (fn: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
}

export interface WebpCaptureRecord {
  readonly schema: "webview-webp-capture/v1";
  /** URL with credentials, query and fragment stripped. */
  readonly url: string;
  readonly backend: "chrome";
  readonly variant: {
    readonly theme: string | null;
    readonly density: string | null;
    readonly size: string | null;
  };
  readonly viewport: {
    readonly width: number;
    readonly height: number;
    readonly devicePixelRatio: number;
  };
  readonly quality: number;
  readonly webp: WebpMetadata;
  readonly sha256: string;
  readonly byteLength: number;
  readonly capturedAt: string;
}

export interface WebpCaptureResult {
  readonly bytes: Uint8Array;
  readonly record: WebpCaptureRecord;
}

export const WEBVIEW_SHOT_DEFAULT_QUALITY = 80;
export const WEBVIEW_SHOT_DEFAULT_TIMEOUT_MS = 30_000;
export const WEBVIEW_SHOT_MAX_TIMEOUT_MS = 120_000;
export const WEBVIEW_SHOT_DEFAULT_MAX_BYTES = 16 * 1024 * 1024;
export const WEBVIEW_SHOT_MAX_EDGE = 16_383;
const VARIANT_VALUE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const VARIANT_KEYS = ["theme", "density", "size"] as const;

function invalid(message: string): never {
  throw new WebviewShotError("ERR_WEBVIEW_SHOT_INVALID_OPTIONS", message);
}

function isLoopback(hostname: string): boolean {
  return (
    hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]"
  );
}

/** Validate a capture URL: absolute http(s), no credentials, `http:` only on loopback. */
export function validateCaptureUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    invalid("url must be an absolute http(s) URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:")
    invalid(`url protocol ${url.protocol} is not http(s)`);
  if (url.username !== "" || url.password !== "")
    invalid("url must not carry credentials");
  if (url.protocol === "http:" && !isLoopback(url.hostname))
    invalid("plain http is only allowed for loopback hosts");
  return url;
}

/** The URL as recorded: origin + path only, so tokens in queries never reach a manifest. */
export function recordableUrl(url: URL): string {
  return `${url.origin}${url.pathname}`;
}

export function validateVariant(
  variant: CaptureVariant | undefined,
): WebpCaptureRecord["variant"] {
  const out: Record<(typeof VARIANT_KEYS)[number], string | null> = {
    theme: null,
    density: null,
    size: null,
  };
  if (variant === undefined) return out;
  for (const key of Object.keys(variant)) {
    if (!(VARIANT_KEYS as readonly string[]).includes(key))
      invalid(`unknown variant key ${JSON.stringify(key)}`);
  }
  for (const key of VARIANT_KEYS) {
    const value = variant[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || !VARIANT_VALUE.test(value)) {
      invalid(`variant ${key} must match ${VARIANT_VALUE.source}`);
    }
    out[key] = value;
  }
  return out;
}

function checkInt(
  value: unknown,
  min: number,
  max: number,
  what: string,
): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  ) {
    invalid(
      `${what} must be an integer in ${min}..${max} (got ${String(value)})`,
    );
  }
  return value;
}

/**
 * Expression that applies the variant, forces a synchronous style/layout flush, and reports the measured
 * viewport. Synchronous on purpose: on Bun 1.4.5's Chrome backend `requestAnimationFrame` never fires in
 * the headless tab, so an rAF-based settle hangs the single `evaluate()` slot until the timeout.
 */
export function buildVariantProbeExpression(
  variant: WebpCaptureRecord["variant"],
): string {
  const assignments = VARIANT_KEYS.filter((key) => variant[key] !== null)
    .map(
      (key) =>
        `document.documentElement.setAttribute(${JSON.stringify(`data-${key}`)}, ${JSON.stringify(variant[key])});`,
    )
    .join(" ");
  const readback = VARIANT_KEYS.map(
    (key) =>
      `${key}: document.documentElement.getAttribute(${JSON.stringify(`data-${key}`)})`,
  ).join(", ");
  return (
    `(() => { ${assignments} ` +
    "void document.documentElement.getBoundingClientRect(); void getComputedStyle(document.documentElement).color; " +
    `return JSON.stringify({ width: innerWidth, height: innerHeight, devicePixelRatio: devicePixelRatio, ${readback} }); })()`
  );
}

interface ViewportProbe {
  readonly width: number;
  readonly height: number;
  readonly devicePixelRatio: number;
  readonly theme: string | null;
  readonly density: string | null;
  readonly size: string | null;
}

function parseProbe(raw: unknown): ViewportProbe {
  if (typeof raw !== "string") {
    throw new WebviewShotError(
      "ERR_WEBVIEW_SHOT_VARIANT",
      `viewport probe returned ${typeof raw}, expected a JSON string`,
    );
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    throw new WebviewShotError(
      "ERR_WEBVIEW_SHOT_VARIANT",
      "viewport probe returned invalid JSON",
      { cause: error },
    );
  }
  const v = value as Record<string, unknown>;
  const num = (key: string): number => {
    const n = v[key];
    if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) {
      throw new WebviewShotError(
        "ERR_WEBVIEW_SHOT_VARIANT",
        `viewport probe ${key} is not a positive number`,
      );
    }
    return n;
  };
  const str = (key: string): string | null => {
    const s = v[key];
    if (s === null || typeof s === "string") return s;
    throw new WebviewShotError(
      "ERR_WEBVIEW_SHOT_VARIANT",
      `viewport probe ${key} is not a string or null`,
    );
  };
  return {
    width: num("width"),
    height: num("height"),
    devicePixelRatio: num("devicePixelRatio"),
    theme: str("theme"),
    density: str("density"),
    size: str("size"),
  };
}

function toScreenshotBytes(raw: unknown): Uint8Array {
  // `encoding: "buffer"` returns a Node Buffer (a Uint8Array). Anything else means the contract moved.
  if (raw instanceof Uint8Array) return raw;
  const kind =
    raw === null
      ? "null"
      : typeof raw === "object"
        ? (raw.constructor?.name ?? "object")
        : typeof raw;
  throw new WebviewShotError(
    "ERR_WEBVIEW_SHOT_ENCODING",
    `screenshot({ encoding: "buffer" }) returned ${kind}, expected a Buffer`,
  );
}

function stage<T>(
  code: WebviewShotErrorCode,
  what: string,
  run: () => Promise<T>,
): Promise<T> {
  return run().catch((error: unknown) => {
    if (error instanceof WebviewShotError) throw error;
    throw new WebviewShotError(
      code,
      `${what} failed: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  });
}

/**
 * Capture one WebP screenshot and verify it. Resolves only with bytes that parsed as a strict WebP whose
 * size equals the measured viewport times the expected device pixel ratio; the view is always closed.
 */
export async function captureWebpScreenshot(
  options: WebpCaptureOptions,
  deps: WebpCaptureDeps = {},
): Promise<WebpCaptureResult> {
  const url = validateCaptureUrl(options.url);
  const width = checkInt(options.width, 1, WEBVIEW_SHOT_MAX_EDGE, "width");
  const height = checkInt(options.height, 1, WEBVIEW_SHOT_MAX_EDGE, "height");
  const quality = checkInt(
    options.quality ?? WEBVIEW_SHOT_DEFAULT_QUALITY,
    0,
    100,
    "quality",
  );
  const timeoutMs = checkInt(
    options.timeoutMs ?? WEBVIEW_SHOT_DEFAULT_TIMEOUT_MS,
    1,
    WEBVIEW_SHOT_MAX_TIMEOUT_MS,
    "timeoutMs",
  );
  const maxBytes = checkInt(
    options.maxBytes ?? WEBVIEW_SHOT_DEFAULT_MAX_BYTES,
    1,
    256 * 1024 * 1024,
    "maxBytes",
  );
  const dpr = options.devicePixelRatio ?? 1;
  if (typeof dpr !== "number" || !Number.isFinite(dpr) || dpr <= 0 || dpr > 8)
    invalid("devicePixelRatio must be in (0, 8]");
  const expectedWidth = Math.round(width * dpr);
  const expectedHeight = Math.round(height * dpr);
  if (
    expectedWidth > WEBVIEW_SHOT_MAX_EDGE ||
    expectedHeight > WEBVIEW_SHOT_MAX_EDGE
  ) {
    invalid(
      `viewport x devicePixelRatio (${expectedWidth}x${expectedHeight}) exceeds the WebP edge limit ${WEBVIEW_SHOT_MAX_EDGE}`,
    );
  }
  const variant = validateVariant(options.variant);
  const factory = deps.factory ?? bunWebViewFactory;
  const now = deps.now ?? (() => new Date());
  const setTimer =
    deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer =
    deps.clearTimer ??
    ((handle: unknown) =>
      clearTimeout(handle as ReturnType<typeof setTimeout>));

  let view: WebpCaptureView | null = null;
  let timedOut = false;
  let timer: unknown;
  const closeView = (): void => {
    const current = view;
    view = null;
    if (current === null) return;
    try {
      current.close();
    } catch {
      // Already closed (e.g. by the timeout); nothing left to release.
    }
  };
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimer(() => {
      timedOut = true;
      reject(
        new WebviewShotError(
          "ERR_WEBVIEW_SHOT_TIMEOUT",
          `capture exceeded ${timeoutMs} ms`,
        ),
      );
      // Closing rejects whatever native operation is still pending, so the work promise settles too.
      closeView();
    }, timeoutMs);
  });

  const work = async (): Promise<WebpCaptureResult> => {
    view = await stage("ERR_WEBVIEW_SHOT_LAUNCH", "launch", async () =>
      factory({ width, height, backend: "chrome" }),
    );
    if (timedOut) closeView();
    const active = (): WebpCaptureView => {
      if (view === null)
        throw new WebviewShotError(
          "ERR_WEBVIEW_SHOT_TIMEOUT",
          "view closed by timeout",
        );
      return view;
    };
    await stage("ERR_WEBVIEW_SHOT_NAVIGATE", "navigate", async () =>
      active().navigate(url.href),
    );
    // Chrome's constructor sizes the outer window; only a post-navigation resize sets the inner viewport.
    await stage("ERR_WEBVIEW_SHOT_RESIZE", "resize", async () =>
      active().resize(width, height),
    );
    const probe = parseProbe(
      await stage(
        "ERR_WEBVIEW_SHOT_VARIANT",
        "variant/viewport probe",
        async () => active().evaluate(buildVariantProbeExpression(variant)),
      ),
    );
    for (const key of VARIANT_KEYS) {
      if (variant[key] !== null && probe[key] !== variant[key]) {
        throw new WebviewShotError(
          "ERR_WEBVIEW_SHOT_VARIANT",
          `data-${key} reads back ${JSON.stringify(probe[key])}, expected ${JSON.stringify(variant[key])}`,
        );
      }
    }
    if (probe.width !== width || probe.height !== height) {
      throw new WebviewShotError(
        "ERR_WEBVIEW_SHOT_VIEWPORT_MISMATCH",
        `inner viewport ${probe.width}x${probe.height} != requested ${width}x${height}`,
      );
    }
    if (probe.devicePixelRatio !== dpr) {
      throw new WebviewShotError(
        "ERR_WEBVIEW_SHOT_VIEWPORT_MISMATCH",
        `devicePixelRatio ${probe.devicePixelRatio} != expected ${dpr}`,
      );
    }
    const raw = await stage(
      "ERR_WEBVIEW_SHOT_SCREENSHOT",
      "screenshot",
      async () =>
        active().screenshot({ format: "webp", quality, encoding: "buffer" }),
    );
    // Copy out of a possibly mmap/pooled Buffer so the result outlives the view.
    const bytes = new Uint8Array(toScreenshotBytes(raw));
    let webp: WebpMetadata;
    try {
      webp = parseWebpMetadata(bytes, { maxBytes });
    } catch (error) {
      if (!isWebpMetadataError(error)) throw error;
      throw new WebviewShotError(
        "ERR_WEBVIEW_SHOT_NOT_WEBP",
        `screenshot bytes are not a valid WebP: ${error.message}`,
        { cause: error, webpCode: error.code },
      );
    }
    try {
      assertWebpMetadata(webp, {
        width: expectedWidth,
        height: expectedHeight,
        allowAnimation: false,
      });
    } catch (error) {
      if (!isWebpMetadataError(error)) throw error;
      throw new WebviewShotError(
        "ERR_WEBVIEW_SHOT_DIMENSION_MISMATCH",
        error.message,
        { cause: error, webpCode: error.code },
      );
    }
    return {
      bytes,
      record: {
        schema: "webview-webp-capture/v1",
        url: recordableUrl(url),
        backend: "chrome",
        variant,
        viewport: { width, height, devicePixelRatio: dpr },
        quality,
        webp,
        sha256: webp.sha256,
        byteLength: webp.byteLength,
        capturedAt: now().toISOString(),
      },
    };
  };

  try {
    const pending = work();
    // If the timeout wins, the abandoned work promise still settles (close rejects it); keep that quiet.
    pending.catch(() => undefined);
    return await Promise.race([pending, timeout]);
  } finally {
    clearTimer(timer);
    closeView();
  }
}

/** Stable, pretty JSON for a capture record (field order is fixed by construction). */
export function webpCaptureRecordJson(record: WebpCaptureRecord): string {
  return `${JSON.stringify(record, null, 2)}\n`;
}
