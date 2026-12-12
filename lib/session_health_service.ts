/** Read-only session evidence for the dedicated loopback health listener. */
import { open } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseAccountInfo } from "./account_info.ts";
import {
  createF402ReplayTransport,
  type F402ReplayTransport,
} from "./f402_replay_transport.ts";
import { readF402Session } from "./f402_session.ts";
import { resolveF402ProbeHost } from "./f402_hierarchy_config.ts";
import { isRecord } from "./shared_primitives.ts";
import {
  F402_KEYCHAIN_NAMES,
  SecretsService,
  type SecretsProvider,
} from "./secrets.ts";

const evidenceTtlMs = 120000;
export interface SessionEvidence {
  status: "ok" | "missing" | "expired" | "unverified";
  source: string;
  mintCapable: false;
  remediation: string | null;
  checkedAt: string | null;
}
function evidence(
  status: SessionEvidence["status"],
  source: string,
  checkedAt: string | null = null,
): SessionEvidence {
  return {
    status,
    source,
    mintCapable: false,
    remediation:
      status === "ok"
        ? null
        : "Verify the existing provider session separately.",
    checkedAt,
  };
}
export function classifyManagerReceipt(
  value: unknown,
  now: number,
): SessionEvidence {
  if (
    !isRecord(value) ||
    value.schemaVersion !== 1 ||
    typeof value.checkedAt !== "string"
  )
    return evidence("unverified", "report-receipt");
  const age = now - Date.parse(value.checkedAt);
  if (!Number.isFinite(age) || age < 0 || age > 600000)
    return evidence("unverified", "stale-report-receipt", value.checkedAt);
  if (value.status === "login_required")
    return evidence("expired", "report-receipt", value.checkedAt);
  if (
    value.status !== "active" ||
    value.httpStatus !== 200 ||
    typeof value.lastSuccessAt !== "string"
  )
    return evidence("unverified", "report-receipt", value.checkedAt);
  const successAge = now - Date.parse(value.lastSuccessAt);
  return evidence(
    Number.isFinite(successAge) && successAge >= 0 && successAge <= 600000
      ? "ok"
      : "unverified",
    "verified-report-receipt",
    new Date(
      Math.min(Date.parse(value.checkedAt), Date.parse(value.lastSuccessAt)) ||
        0,
    ).toISOString(),
  );
}
export async function readManagerReceipt(
  filename = join(
    homedir(),
    ".local/state/sportsdesk/gslive-session-health.json",
  ),
): Promise<SessionEvidence> {
  let file: Awaited<ReturnType<typeof open>> | undefined;
  try {
    file = await open(
      filename,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const metadata = await file.stat();
    if (
      !metadata.isFile() ||
      metadata.size > 16384 ||
      (metadata.mode & 0o077) !== 0 ||
      metadata.uid !== process.getuid?.()
    )
      return evidence("unverified", "report-receipt");
    return classifyManagerReceipt(
      JSON.parse(await file.readFile("utf8")),
      Date.now(),
    );
  } catch {
    // ignore: an absent or malformed receipt is never authentication proof.
    return evidence("missing", "report-receipt");
  } finally {
    await file?.close();
  }
}
export async function readHealthAgentId(
  reader: SecretsProvider = Bun.secrets,
): Promise<string> {
  return (
    (process.env.F402_AGENT_ID?.trim() ||
      (
        await SecretsService.get(reader, F402_KEYCHAIN_NAMES.agentId, 5000)
      )?.trim()) ??
    ""
  );
}
export async function probeReplaySession(options: {
  agent: string;
  env?: Readonly<Record<string, string | undefined>>;
  hasSession?: () => boolean;
  transport?: () => Promise<F402ReplayTransport>;
  now?: () => number;
}): Promise<SessionEvidence> {
  const now = options.now ?? Date.now;
  const checkedAt = new Date(now()).toISOString();
  // launchd passes only renewal's public origin. Never replay on an implicit or conflicting host.
  const env = options.env ?? Bun.env;
  const host = resolveF402ProbeHost(env);
  if (
    host !== env.F402_BASE_URL?.replace(/\/$/, "") ||
    !/^https:\/\/www\.fantasy402\.(com|net)$/.test(host)
  )
    return evidence("unverified", "host-config", checkedAt);
  if (
    !options.agent.trim() ||
    !(options.hasSession ?? (() => readF402Session() !== null))()
  )
    return evidence("missing", "session-file", checkedAt);
  let transport: F402ReplayTransport | undefined;
  try {
    transport = await (
      options.transport ??
      (() => createF402ReplayTransport({ remintOn401: false }))
    )();
    const response = await transport.fetch(
      host + "/cloud/api/Manager/getAccountInfoOwner",
      {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(5000),
        headers: {
          "content-type": "application/json",
          "cache-control": "no-cache",
        },
        body: JSON.stringify({
          agentID: options.agent,
          agentOwner: options.agent,
          operation: "getAccountInfoOwner",
        }),
      },
    );
    if (response.status === 401 || response.status === 403)
      return evidence("expired", "session-file", checkedAt);
    if (
      response.status !== 200 ||
      response.redirected ||
      Number(response.headers.get("age")) > 0
    )
      return evidence("unverified", "session-file", checkedAt);
    const reader = response.body?.getReader();
    if (!reader) return evidence("unverified", "session-file", checkedAt);
    let text = "";
    let bytes = 0;
    const decoder = new TextDecoder("utf-8", { fatal: true });
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > 1048576) throw new Error("ERR_HEALTH_RESPONSE_LIMIT");
        text += decoder.decode(chunk.value, { stream: true });
      }
      text += decoder.decode();
    } finally {
      await reader.cancel();
      reader.releaseLock();
    }
    const account = parseAccountInfo(JSON.parse(text));
    return evidence(
      account.key === options.agent.trim().toUpperCase() &&
        account.agentType !== ""
        ? "ok"
        : "unverified",
      "verified-replay-read",
      checkedAt,
    );
  } catch {
    // ignore: response details can contain credentials or customer data; expose only classification.
    return evidence("unverified", "session-file", checkedAt);
  } finally {
    await transport?.close();
  }
}
export class SessionHealthService {
  private auth = {
    f402: evidence("unverified", "none"),
    gslive: evidence("unverified", "none"),
  };
  private flight: Promise<void> | undefined;
  private refreshedAt = -Infinity;
  constructor(
    private readonly probes = {
      f402: async () =>
        probeReplaySession({ agent: await readHealthAgentId() }),
      gslive: readManagerReceipt,
    },
    private readonly now = Date.now,
  ) {}
  refresh(): Promise<void> {
    if (this.flight) return this.flight;
    const bounded = async (probe: () => Promise<SessionEvidence>) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          Promise.resolve().then(probe),
          new Promise<SessionEvidence>((resolve) => {
            timer = setTimeout(
              () => resolve(evidence("unverified", "timeout")),
              12000,
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };
    this.flight = Promise.allSettled([
      bounded(this.probes.f402),
      bounded(this.probes.gslive),
    ])
      .then(([f402, gslive]) => {
        this.auth = {
          f402:
            f402.status === "fulfilled"
              ? f402.value
              : evidence("unverified", "none"),
          gslive:
            gslive.status === "fulfilled"
              ? gslive.value
              : evidence("unverified", "none"),
        };
        this.refreshedAt = this.now();
      })
      .finally(() => {
        this.flight = undefined;
      });
    return this.flight;
  }
  fetch(request: Request): Response {
    if (new URL(request.url).pathname !== "/health")
      return new Response(null, { status: 404 });
    if (request.method !== "GET")
      return new Response(null, { status: 405, headers: { Allow: "GET" } });
    const stale = this.now() - this.refreshedAt > evidenceTtlMs;
    if (stale) void this.refresh();
    const auth = stale
      ? {
          f402: evidence("unverified", "refreshing"),
          gslive: evidence("unverified", "refreshing"),
        }
      : {
          f402: this.auth.f402,
          gslive:
            this.auth.gslive.status === "ok" &&
            this.now() - Date.parse(this.auth.gslive.checkedAt ?? "") > 600000
              ? evidence(
                  "unverified",
                  "stale-report-receipt",
                  this.auth.gslive.checkedAt,
                )
              : this.auth.gslive,
        };
    return Response.json(
      {
        status: "ok",
        service: "session-health",
        timestamp: new Date(this.now()).toISOString(),
        checks: { auth, pipelines: null },
      },
      { headers: { "cache-control": "no-store" } },
    );
  }
}
