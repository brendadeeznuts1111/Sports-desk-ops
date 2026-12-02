/**
 * @file lib/f402_session_doctor.ts
 * @description Read-only assessment of the F402 session-refresh chain: installed LaunchAgent →
 * the tree it runs → session file → refresh journal → renewal eligibility. The CLI
 * (`scripts/f402_session_doctor.ts`) gathers the facts; this module only judges them, so every
 * verdict path is unit-testable without touching launchd, the keychain, or the network.
 *
 * Verdicts:
 * - `broken`: reads are failing now, or will fail on the next tick (no agent, no session that can
 *   be renewed, silent journal).
 * - `attention`: the chain can work but a known trap is armed (pre-renewal tree, off-main or
 *   dirty tree, failed last tick, Chrome unavailable).
 * - `healthy`: agent, tree, session, and journal agree.
 *
 * The 2026-11-28 incident is the reason this exists: every piece was individually inspectable,
 * but nobody could see in one place that the agent ran a pre-renewal tree while the session had
 * expired and the journal was failing on the login leg.
 */

export const SESSION_REFRESH_LABEL =
  "com.bookdeskops.sportsdesk.session-refresh" as const;

/** Journal age beyond which the agent is treated as silent (matches the watch default). */
export const DEFAULT_JOURNAL_STALE_MINUTES = 12;

export interface DoctorAgentFacts {
  readonly plistPath: string;
  readonly installed: boolean;
  readonly workingDirectory: string | null;
  readonly startIntervalSeconds: number | null;
  readonly runAtLoad: boolean | null;
}

export interface DoctorTreeFacts {
  readonly path: string | null;
  readonly refresherPresent: boolean;
  readonly renewalPresent: boolean;
  readonly branch: string | null;
  readonly dirty: boolean;
}

export interface DoctorSessionFacts {
  readonly path: string;
  readonly present: boolean;
  readonly expiresAtIso: string | null;
  readonly hasBearer: boolean;
  readonly expired: boolean;
  readonly msUntilExpiry: number | null;
  /** `canRenewSession()` on the live session; false when missing/expired/bearerless. */
  readonly renewalEligible: boolean;
  readonly agentIdAvailable: boolean;
}

export interface DoctorTickFacts {
  readonly observedAtIso: string | null;
  readonly reason: string | null;
  readonly ok: boolean | null;
  readonly method: string | null;
  readonly mintFailure: string | null;
  readonly renewError: string | null;
  readonly error: string | null;
}

export interface DoctorJournalFacts {
  readonly path: string;
  readonly present: boolean;
  readonly ageMinutes: number | null;
  readonly last: DoctorTickFacts | null;
  /** Failed ticks at the end of the journal, counting backwards until a non-failing tick. */
  readonly consecutiveFailures: number;
}

export interface DoctorChromeFacts {
  readonly probed: boolean;
  readonly available: boolean | null;
  readonly failure: string | null;
}

export interface SessionDoctorFacts {
  readonly agent: DoctorAgentFacts;
  readonly tree: DoctorTreeFacts;
  readonly session: DoctorSessionFacts;
  readonly journal: DoctorJournalFacts;
  readonly chrome: DoctorChromeFacts;
}

export type SessionDoctorVerdict = "healthy" | "attention" | "broken";

export type SessionDoctorIssueSeverity = "attention" | "broken";

export interface SessionDoctorIssue {
  readonly severity: SessionDoctorIssueSeverity;
  readonly code: string;
  readonly detail: string;
}

export interface SessionDoctorReport {
  readonly verdict: SessionDoctorVerdict;
  readonly issues: readonly SessionDoctorIssue[];
  /** One copy-pasteable next step, or `"none"` when healthy. */
  readonly nextAction: string;
  readonly facts: SessionDoctorFacts;
}

function describeTick(tick: DoctorTickFacts): string {
  const parts = [
    tick.reason === null ? null : `reason=${tick.reason}`,
    tick.error === null ? null : `error=${tick.error}`,
    tick.method === null ? null : `method=${tick.method}`,
    tick.renewError === null ? null : `renewError=${tick.renewError}`,
    tick.mintFailure === null ? null : `mintFailure=${tick.mintFailure}`,
  ].filter((part): part is string => part !== null);
  return `last tick failed (${parts.join(", ")})`;
}

function nextActionFor(
  facts: SessionDoctorFacts,
  issues: readonly SessionDoctorIssue[],
): string {
  const has = (code: string): boolean =>
    issues.some((issue) => issue.code === code);

  if (has("agent-not-installed") || has("agent-working-directory-missing")) {
    return `scripts/install_session_refresh_agent.sh install --repo-path ${facts.tree.path ?? "<checkout>"}`;
  }
  if (
    has("tree-refresher-missing") ||
    has("tree-pre-renewal") ||
    has("tree-not-main") ||
    has("tree-dirty")
  ) {
    return "scripts/install_session_refresh_agent.sh install --repo-path <clean checkout of main>";
  }
  if (
    has("session-needs-login") ||
    has("session-missing") ||
    has("session-expired")
  ) {
    return "bun run session:login   # in a normal terminal, then re-run this doctor";
  }
  if (has("agent-silent") || has("journal-missing")) {
    return `launchctl kickstart -k gui/$(id -u)/${SESSION_REFRESH_LABEL}`;
  }
  if (has("last-tick-failed") || has("repeated-failures")) {
    return `tail -3 ${facts.journal.path}`;
  }
  if (has("chrome-unavailable")) {
    return "run the login in a normal terminal (Chrome cannot start in this environment)";
  }
  if (has("agent-id-missing")) {
    return "export F402_AGENT_ID=<agent id>, or seed the f402-agent-id keychain entry";
  }
  return "none";
}

export function assessSessionDoctor(
  facts: SessionDoctorFacts,
): SessionDoctorReport {
  const issues: SessionDoctorIssue[] = [];
  const add = (
    severity: SessionDoctorIssueSeverity,
    code: string,
    detail: string,
  ): void => {
    issues.push({ severity, code, detail });
  };

  if (!facts.agent.installed) {
    add(
      "broken",
      "agent-not-installed",
      `no LaunchAgent plist at ${facts.agent.plistPath}`,
    );
  } else if (facts.agent.workingDirectory === null) {
    add(
      "broken",
      "agent-working-directory-missing",
      `plist ${facts.agent.plistPath} has no WorkingDirectory`,
    );
  }

  const treePath = facts.tree.path;
  if (treePath !== null) {
    if (!facts.tree.refresherPresent) {
      add(
        "broken",
        "tree-refresher-missing",
        `${treePath}/scripts/f402_session_refresh.ts is missing`,
      );
    } else if (!facts.tree.renewalPresent) {
      add(
        "attention",
        "tree-pre-renewal",
        `${treePath} predates browser-free renewal (no renewF402Session in the refresher)`,
      );
    }
    if (facts.tree.branch !== null && facts.tree.branch !== "main") {
      add(
        "attention",
        "tree-not-main",
        `agent tree is on branch '${facts.tree.branch}', not main`,
      );
    }
    if (facts.tree.dirty) {
      add("attention", "tree-dirty", "agent tree has uncommitted changes");
    }
  }

  if (!facts.session.present) {
    add(
      "broken",
      "session-missing",
      `no session file at ${facts.session.path}`,
    );
  } else if (facts.session.expired) {
    add(
      "broken",
      "session-expired",
      `session expired at ${facts.session.expiresAtIso ?? "unknown"}`,
    );
  }
  if (!facts.session.renewalEligible) {
    if (!facts.session.present || facts.session.expired) {
      add(
        "broken",
        "session-needs-login",
        "renewToken cannot revive a missing or expired session; a GUI login is required",
      );
    } else if (!facts.session.agentIdAvailable) {
      add(
        "attention",
        "agent-id-missing",
        "renewToken needs an agent id (F402_AGENT_ID or the f402-agent-id keychain entry)",
      );
    }
  }

  if (!facts.journal.present) {
    add(
      "broken",
      "journal-missing",
      `no refresh journal at ${facts.journal.path}`,
    );
  } else {
    if (
      facts.journal.ageMinutes !== null &&
      facts.journal.ageMinutes > DEFAULT_JOURNAL_STALE_MINUTES
    ) {
      add(
        "broken",
        "agent-silent",
        `journal is ${facts.journal.ageMinutes.toFixed(1)} min old (threshold ${DEFAULT_JOURNAL_STALE_MINUTES})`,
      );
    }
    if (facts.journal.last !== null && facts.journal.last.ok === false) {
      add("attention", "last-tick-failed", describeTick(facts.journal.last));
    }
    if (facts.journal.consecutiveFailures >= 2) {
      add(
        "attention",
        "repeated-failures",
        `${facts.journal.consecutiveFailures} consecutive ticks failed`,
      );
    }
  }

  if (facts.chrome.probed && facts.chrome.available === false) {
    add(
      "attention",
      "chrome-unavailable",
      `Chrome probe failed: ${facts.chrome.failure ?? "unknown"}`,
    );
  }

  const verdict: SessionDoctorVerdict = issues.some(
    (issue) => issue.severity === "broken",
  )
    ? "broken"
    : issues.length > 0
      ? "attention"
      : "healthy";

  return {
    verdict,
    issues,
    nextAction: nextActionFor(facts, issues),
    facts,
  };
}
