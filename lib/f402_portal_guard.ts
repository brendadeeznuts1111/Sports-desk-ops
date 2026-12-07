/**
 * @file lib/f402_portal_guard.ts
 * @description Per-process pacing and a persistent cooldown for F402 manager requests.
 *
 * Every manager endpoint the desk calls is a form/JSON `POST` — the portal's WAF counted them as
 * writes, and on 2026-11-28 a bulk `getInfoPlayer` sweep (one request per account, no pacing)
 * earned the IP a "too many writes" block. The guard does three things:
 *
 *  - spaces requests by a minimum interval (serially, across concurrent callers);
 *  - treats HTTP 403/429 (or a Cloudflare challenge body) as a block, writes a cooldown marker so
 *    *any* later process refuses to send a request, and throws {@link PortalBlockedError};
 *  - refuses to start while an unexpired marker exists, with the remaining time in the message.
 *
 * The marker is `{blockedUntilMs, status, endpoint, observedAtIso}` in
 * `scratch/f402-portal-cooldown.json` by default; override with `F402_PORTAL_COOLDOWN_FILE`.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const DEFAULT_PORTAL_MIN_INTERVAL_MS = 350;
export const DEFAULT_PORTAL_COOLDOWN_MS = 60 * 60_000;
export const DEFAULT_PORTAL_COOLDOWN_FILE = "scratch/f402-portal-cooldown.json";

const RATE_LIMIT_BODY_RE =
  /\b(too many requests|rate limit|attention required|just a moment)\b/i;

export interface PortalCooldownRecord {
  readonly blockedUntilMs: number;
  readonly status: number;
  readonly endpoint: string;
  readonly observedAtIso: string;
}

export class PortalBlockedError extends Error {
  readonly blockedUntilMs: number;
  readonly status: number;
  readonly endpoint: string;

  constructor(
    message: string,
    options: {
      readonly blockedUntilMs: number;
      readonly status: number;
      readonly endpoint: string;
    },
  ) {
    super(message);
    this.name = "PortalBlockedError";
    this.blockedUntilMs = options.blockedUntilMs;
    this.status = options.status;
    this.endpoint = options.endpoint;
  }
}

export interface PortalRequestGuardOptions {
  readonly minIntervalMs?: number;
  readonly cooldownMs?: number;
  readonly cooldownFile?: string;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

function positiveInt(raw: number | undefined, fallback: number): number {
  return raw !== undefined && Number.isFinite(raw) && raw >= 0
    ? Math.floor(raw)
    : fallback;
}

export class PortalRequestGuard {
  readonly minIntervalMs: number;
  readonly cooldownMs: number;
  private readonly cooldownFile: string;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private nextAtMs = 0;

  constructor(options: PortalRequestGuardOptions = {}) {
    this.minIntervalMs = positiveInt(
      options.minIntervalMs,
      DEFAULT_PORTAL_MIN_INTERVAL_MS,
    );
    this.cooldownMs = positiveInt(
      options.cooldownMs,
      DEFAULT_PORTAL_COOLDOWN_MS,
    );
    this.cooldownFile =
      options.cooldownFile ??
      process.env.F402_PORTAL_COOLDOWN_FILE ??
      DEFAULT_PORTAL_COOLDOWN_FILE;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? ((ms) => Bun.sleep(ms));
  }

  get cooldownPath(): string {
    return this.cooldownFile;
  }

  /** The stored marker if it is still in the future; expired markers are ignored. */
  readCooldown(): PortalCooldownRecord | null {
    if (!existsSync(this.cooldownFile)) return null;
    try {
      const raw: unknown = JSON.parse(readFileSync(this.cooldownFile, "utf8"));
      if (typeof raw !== "object" || raw === null) return null;
      const record = raw as Record<string, unknown>;
      if (typeof record.blockedUntilMs !== "number") return null;
      return {
        blockedUntilMs: record.blockedUntilMs,
        status: typeof record.status === "number" ? record.status : 0,
        endpoint: typeof record.endpoint === "string" ? record.endpoint : "",
        observedAtIso:
          typeof record.observedAtIso === "string" ? record.observedAtIso : "",
      };
    } catch (err) {
      const code =
        typeof err === "object" && err !== null && "code" in err
          ? String((err as { code?: unknown }).code)
          : undefined;
      if (code !== "ENOENT") {
        console.warn(
          `[f402_portal_guard] cooldown marker unreadable or corrupt (${code ?? "unknown"}); treating as not blocked:`,
          err instanceof Error ? err.message : String(err),
        );
      }
      return null;
    }
  }

  /** Throws while a cooldown is active; sends nothing. */
  assertNotBlocked(): void {
    const record = this.readCooldown();
    if (record === null) return;
    const now = this.now();
    if (record.blockedUntilMs <= now) return;
    const seconds = Math.ceil((record.blockedUntilMs - now) / 1000);
    throw new PortalBlockedError(
      `portal is in cooldown until ${new Date(record.blockedUntilMs).toISOString()} ` +
        `(HTTP ${record.status} on ${record.endpoint || "a manager request"} at ${record.observedAtIso}); ` +
        `${seconds}s remaining. Wait for the cooldown or delete ${this.cooldownFile} only if a single probe proves the block lifted.`,
      {
        blockedUntilMs: record.blockedUntilMs,
        status: record.status,
        endpoint: record.endpoint,
      },
    );
  }

  /** Serial pacing; concurrent callers queue behind the same next-allowed instant. */
  async wait(): Promise<void> {
    this.assertNotBlocked();
    const now = this.now();
    const earliest = Math.max(now, this.nextAtMs);
    if (earliest > now) await this.sleep(earliest - now);
    this.nextAtMs = Math.max(earliest, this.now()) + this.minIntervalMs;
  }

  /**
   * Record a rate-limit response and throw. Non-rate-limit failures (5xx, 401) pass through to the
   * caller's normal error handling.
   */
  noteResponse(status: number, body: string, endpoint = ""): void {
    if (status !== 403 && status !== 429 && !RATE_LIMIT_BODY_RE.test(body)) {
      return;
    }
    const blockedUntilMs = this.now() + this.cooldownMs;
    const record: PortalCooldownRecord = {
      blockedUntilMs,
      status,
      endpoint,
      observedAtIso: new Date().toISOString(),
    };
    try {
      mkdirSync(dirname(this.cooldownFile), { recursive: true });
      writeFileSync(this.cooldownFile, `${JSON.stringify(record, null, 2)}\n`, {
        mode: 0o600,
      });
    } catch (err) {
      console.warn(
        "[f402_portal_guard] failed to persist portal cooldown marker; still throwing PortalBlockedError:",
        err instanceof Error ? err.message : String(err),
      );
    }
    throw new PortalBlockedError(
      `portal rate-limited (HTTP ${status}); no further manager requests for ${Math.round(this.cooldownMs / 60_000)} min ` +
        `(until ${new Date(blockedUntilMs).toISOString()}). Cooldown marker: ${this.cooldownFile}`,
      { blockedUntilMs, status, endpoint },
    );
  }
}
