/**
 * Operational health transition watcher for Telegram push alerts.
 * Pulls the live `/health` JSON; ignores `data`-only reasons for paging.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import { resolveSportsdeskDaemonPort } from "./bun_serve_port.ts";
import type {
  DegradedReason,
  DeskEnhancedHealthPayload,
  DeskOperationalStatus,
} from "./desk_enhanced_health.ts";
import {
  CAPTURE_HEALTH_PATH,
  REPO_LIVE_ARTIFACTS,
  type LiveCaptureHealth,
} from "./live_capture.ts";
import { resolveTelegramCredentials } from "./telegram_alert_sender.ts";
import { SportsDeskTelegramService } from "../services/sportsdesk_telegram_bot.ts";

export const HEALTH_WATCHER_STATE_REL =
  "scratch/health-watcher-state.json" as const;

export interface HealthWatcherState {
  readonly schemaVersion: 1;
  readonly lastOperationalStatus: DeskOperationalStatus | null;
  readonly updatedAt: string;
}

export interface StaleCaptureArtifact {
  readonly name: string;
  /** Age in minutes, or `null` when no capture record exists. */
  readonly ageMinutes: number | null;
  /** Allowed age in minutes (artifact freshness times the configured grace). */
  readonly limitMinutes: number;
}

export interface HealthWatcherSnapshot {
  readonly operationalStatus: DeskOperationalStatus;
  readonly degradedReasons: readonly Pick<
    DegradedReason,
    "kind" | "message" | "action" | "severity"
  >[];
  /** API-built capture artifacts older than their freshness window. */
  readonly staleArtifacts?: readonly StaleCaptureArtifact[];
}

export interface HealthWatcherTickResult {
  readonly previous: DeskOperationalStatus | null;
  readonly current: DeskOperationalStatus;
  readonly transitioned: boolean;
  readonly alerted: boolean;
  readonly skippedReason?: string;
}

export interface HealthWatcherTickOptions {
  readonly statePath?: string;
  readonly healthUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => Date;
  readonly dryRun?: boolean;
  readonly loadState?: () => Promise<HealthWatcherState>;
  readonly saveState?: (state: HealthWatcherState) => Promise<void>;
  readonly fetchSnapshot?: () => Promise<HealthWatcherSnapshot>;
  /** Override stale-artifact discovery (tests). Defaults to reading capture-health.json. */
  readonly findStaleArtifacts?: () => Promise<readonly StaleCaptureArtifact[]>;
  readonly sendHtml?: (
    chatId: string,
    html: string,
  ) => Promise<{ ok: boolean; description?: string }>;
}

function defaultStatePath(): string {
  const fromEnv = (Bun.env.HEALTH_WATCHER_STATE_PATH ?? "").trim();
  if (fromEnv !== "") return fromEnv;
  return resolve(import.meta.dirname, "../scratch/health-watcher-state.json");
}

function defaultHealthUrl(): string {
  const explicit = (Bun.env.DESK_HEALTH_URL ?? "").trim();
  if (explicit !== "") return explicit;
  const port = resolveSportsdeskDaemonPort(Bun.env);
  return `http://127.0.0.1:${port}/health`;
}

export function healthWatcherStatePath(): string {
  return defaultStatePath();
}

export function healthWatcherDeskUrl(): string {
  return defaultHealthUrl();
}

/** A capture artifact is stale after twice its declared freshness window. */
export const CAPTURE_STALE_GRACE = 2;

function captureHealthPath(): string {
  const override = (Bun.env.CAPTURE_HEALTH_PATH ?? "").trim();
  return override === ""
    ? resolve(import.meta.dirname, "..", CAPTURE_HEALTH_PATH)
    : resolve(override);
}

/**
 * Compare the API-built capture artifacts against their freshness windows.
 * A missing or unreadable health file reports every API artifact as stale: the
 * dashboard cannot prove freshness, so the pager must not stay silent.
 */
export async function findStaleCaptureArtifacts(
  options: {
    readonly healthPath?: string;
    readonly now?: Date;
    readonly grace?: number;
  } = {},
): Promise<readonly StaleCaptureArtifact[]> {
  const nowMs = (options.now ?? new Date()).getTime();
  const grace = options.grace ?? CAPTURE_STALE_GRACE;
  let health: LiveCaptureHealth | null = null;
  try {
    health = JSON.parse(
      await readFile(options.healthPath ?? captureHealthPath(), "utf8"),
    ) as LiveCaptureHealth;
  } catch {
    health = null;
  }

  const stale: StaleCaptureArtifact[] = [];
  for (const spec of REPO_LIVE_ARTIFACTS) {
    if (spec.capturePath !== "api" || spec.operation === null) continue;
    const limitMinutes = spec.freshnessMinutes * grace;
    const record = health?.sources?.[spec.operation];
    const finishedMs =
      record === undefined ? Number.NaN : Date.parse(record.finishedAt);
    if (!Number.isFinite(finishedMs)) {
      stale.push({ name: spec.name, ageMinutes: null, limitMinutes });
      continue;
    }
    const ageMinutes = (nowMs - finishedMs) / 60_000;
    if (ageMinutes > limitMinutes) {
      stale.push({ name: spec.name, ageMinutes, limitMinutes });
    }
  }
  return stale;
}

function withStaleArtifacts(
  snapshot: HealthWatcherSnapshot,
  stale: readonly StaleCaptureArtifact[],
): HealthWatcherSnapshot {
  if (stale.length === 0) return snapshot;
  return {
    ...snapshot,
    // A healthy service with stale data is not okay to page as "recovered".
    operationalStatus:
      snapshot.operationalStatus === "ok"
        ? "degraded"
        : snapshot.operationalStatus,
    staleArtifacts: stale,
  };
}

export async function loadHealthWatcherState(
  path = defaultStatePath(),
): Promise<HealthWatcherState> {
  try {
    const raw = await readFile(path, "utf8");
    const parsed = JSON.parse(raw) as HealthWatcherState;
    if (parsed?.schemaVersion === 1) return parsed;
  } catch {
    // ignore: missing health watcher state file is expected on first run
  }
  return {
    schemaVersion: 1,
    lastOperationalStatus: null,
    updatedAt: new Date(0).toISOString(),
  };
}

export async function saveHealthWatcherState(
  state: HealthWatcherState,
  path = defaultStatePath(),
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  await rename(tmp, path);
}

export function snapshotFromHealthPayload(
  health: DeskEnhancedHealthPayload,
): HealthWatcherSnapshot {
  return {
    operationalStatus: health.operationalStatus,
    degradedReasons: health.degradedReasons.map((r) => ({
      kind: r.kind,
      message: r.message,
      severity: r.severity,
      ...(r.action === undefined ? {} : { action: r.action }),
    })),
  };
}

export async function fetchHealthWatcherSnapshot(options?: {
  readonly healthUrl?: string;
  readonly fetchImpl?: typeof fetch;
}): Promise<HealthWatcherSnapshot> {
  const url = options?.healthUrl ?? defaultHealthUrl();
  const fetchImpl = options?.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(12_000),
    });
    const text = await res.text();
    if (!res.ok) {
      return {
        operationalStatus: "down",
        degradedReasons: [
          {
            kind: "auth",
            message: `Desk /health returned HTTP ${res.status}`,
            action: "Restart the desk daemon (bun run serve)",
            severity: "error",
          },
        ],
      };
    }
    const parsed = JSON.parse(text) as DeskEnhancedHealthPayload;
    return snapshotFromHealthPayload(parsed);
  } catch (error) {
    return {
      operationalStatus: "down",
      degradedReasons: [
        {
          kind: "auth",
          message:
            error instanceof Error
              ? `Desk /health unreachable: ${error.message}`
              : "Desk /health unreachable",
          action: "Start PORT=4020 bun run serve",
          severity: "error",
        },
      ],
    };
  }
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

export function formatHealthWatcherMessage(
  snapshot: HealthWatcherSnapshot,
  previous: DeskOperationalStatus | null,
): string | null {
  if (previous !== null && snapshot.operationalStatus === previous) {
    return null;
  }
  if (snapshot.operationalStatus === "ok") {
    return "✅ <b>System recovered</b>\nAll operational pipelines are healthy.";
  }
  const reasons = snapshot.degradedReasons
    .filter((r) => r.kind !== "data")
    .map(
      (r) =>
        `• ${escapeHtml(r.message)}\n  → ${escapeHtml(r.action ?? "Check dashboard")}`,
    )
    .join("\n\n");
  const stale = (snapshot.staleArtifacts ?? [])
    .map((artifact) => {
      const age =
        artifact.ageMinutes === null
          ? "no capture record"
          : `${Math.round(artifact.ageMinutes)} min old`;
      return `• ${escapeHtml(artifact.name)}: ${age} (limit ${artifact.limitMinutes} min)`;
    })
    .join("\n");
  const headline =
    snapshot.operationalStatus === "down"
      ? "🔴 <b>System down</b>"
      : "🚨 <b>System degraded</b>";
  const sections = [
    ...(reasons === "" ? [] : [reasons]),
    ...(stale === ""
      ? []
      : [
          `⏳ <b>Stale capture artifacts</b>\n${stale}\n  → Refresh with bun run capture:all (or capture:pending for every customer)`,
        ]),
  ];
  return sections.length === 0
    ? `${headline}\n(no operational reasons reported)`
    : `${headline}\n\n${sections.join("\n\n")}`;
}

export async function runHealthWatcherTick(
  options: HealthWatcherTickOptions = {},
): Promise<HealthWatcherTickResult> {
  const now = options.now ?? (() => new Date());
  const statePath = options.statePath ?? defaultStatePath();
  const state =
    options.loadState === undefined
      ? await loadHealthWatcherState(statePath)
      : await options.loadState();
  const snapshot =
    options.fetchSnapshot === undefined
      ? await fetchHealthWatcherSnapshot({
          ...(options.healthUrl === undefined
            ? {}
            : { healthUrl: options.healthUrl }),
          ...(options.fetchImpl === undefined
            ? {}
            : { fetchImpl: options.fetchImpl }),
        })
      : await options.fetchSnapshot();
  const stale =
    options.findStaleArtifacts === undefined
      ? await findStaleCaptureArtifacts()
      : await options.findStaleArtifacts();
  const merged = withStaleArtifacts(snapshot, stale);

  const previous = state.lastOperationalStatus;
  const current = merged.operationalStatus;
  const transitioned = previous === null || previous !== current;
  if (!transitioned) {
    return {
      previous,
      current,
      transitioned: false,
      alerted: false,
    };
  }

  const html = formatHealthWatcherMessage(merged, previous);
  if (html === null) {
    return {
      previous,
      current,
      transitioned: false,
      alerted: false,
    };
  }

  if (options.dryRun === true) {
    console.error(`[health-watcher] dry-run:\n${html}`);
    const nextState: HealthWatcherState = {
      schemaVersion: 1,
      lastOperationalStatus: current,
      updatedAt: now().toISOString(),
    };
    const save =
      options.saveState ?? ((s) => saveHealthWatcherState(s, statePath));
    await save(nextState);
    return {
      previous,
      current,
      transitioned: true,
      alerted: false,
      skippedReason: "dry-run",
    };
  }

  const creds = await resolveTelegramCredentials();
  const send =
    options.sendHtml ??
    (async (chatId, messageHtml) => {
      const bot = new SportsDeskTelegramService({
        botToken: creds.botToken,
        chatId: creds.chatId,
        activityLogPath: null,
        warmOnInit: false,
      });
      return bot.sendMessage(chatId, messageHtml, { parse_mode: "HTML" });
    });

  if (options.sendHtml === undefined && creds.source === "none") {
    console.error(
      "[health-watcher] Telegram not configured; transition recorded without send",
    );
    const nextState: HealthWatcherState = {
      schemaVersion: 1,
      lastOperationalStatus: current,
      updatedAt: now().toISOString(),
    };
    const save =
      options.saveState ?? ((s) => saveHealthWatcherState(s, statePath));
    await save(nextState);
    return {
      previous,
      current,
      transitioned: true,
      alerted: false,
      skippedReason: "telegram-unconfigured",
    };
  }

  const chatId = creds.chatId !== "" ? creds.chatId : "injected";
  const sent = await send(chatId, html);
  const nextState: HealthWatcherState = {
    schemaVersion: 1,
    lastOperationalStatus: current,
    updatedAt: now().toISOString(),
  };
  const save =
    options.saveState ?? ((s) => saveHealthWatcherState(s, statePath));
  await save(nextState);

  const result: HealthWatcherTickResult = {
    previous,
    current,
    transitioned: true,
    alerted: sent.ok === true,
  };
  if (sent.ok !== true) {
    return { ...result, skippedReason: "send-failed" };
  }
  return result;
}
