import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as ts from "typescript";

const REPO_ROOT = resolve(import.meta.dir, "..");

/**
 * Canonical Fantasy402 portal origin used by the browser session, login flow,
 * readonly puller, and hierarchy config.
 */
export const CANONICAL_F402_BASE_URL = "https://www.fantasy402.com";

interface AllowlistEntry {
  readonly count: number;
  readonly reason: string;
}

/**
 * Existing non-canonical `F402_BASE_URL` fallbacks (apex `https://fantasy402.com`
 * instead of `https://www.fantasy402.com`). Frozen so no new drifted defaults land;
 * delete an entry once its file migrates to `CANONICAL_F402_BASE_URL`.
 */
const ALLOWED_NON_CANONICAL_BASE_URL_FALLBACKS: Readonly<
  Record<string, AllowlistEntry>
> = {
  "lib/f402_pending_fetch.ts": {
    count: 1,
    reason:
      "Pre-existing apex fallback in fetchF402Pending; tracked for migration to CANONICAL_F402_BASE_URL.",
  },
  "lib/f402_weblog_fetch.ts": {
    count: 1,
    reason:
      "Pre-existing apex fallback in fetchF402WebLog; tracked for migration to CANONICAL_F402_BASE_URL.",
  },
  "scripts/capture/batch_pending_delete_session.ts": {
    count: 1,
    reason:
      "Pre-existing apex fallback in capture script; tracked for migration to CANONICAL_F402_BASE_URL.",
  },
  "scripts/capture/capture_all_live.ts": {
    count: 1,
    reason:
      "Pre-existing DEFAULT_BASE apex constant used as F402_BASE_URL fallback.",
  },
  "scripts/capture/discover_customers.ts": {
    count: 1,
    reason: "Pre-existing apex fallback in customer discovery capture script.",
  },
  "scripts/capture/f402_probe.ts": {
    count: 1,
    reason: "Pre-existing apex fallback in capture probe CLI.",
  },
  "scripts/capture/har_probe.ts": {
    count: 1,
    reason: "Pre-existing apex fallback in HAR probe CLI.",
  },
  "scripts/capture/probe_f402_protocol_matrix.ts": {
    count: 1,
    reason: "Pre-existing apex fallback in protocol matrix probe script.",
  },
  "scripts/graph_feed_poller_daemon.ts": {
    count: 1,
    reason: "Pre-existing apex fallback in graph feed poller daemon.",
  },
};

/**
 * Existing apex `https://fantasy402.com` string literals outside `F402_BASE_URL`
 * expressions (e.g. `options.baseUrl ?? "https://fantasy402.com"` or canonical
 * hyperlink constants). Frozen so new call sites cannot smuggle an apex default
 * by bypassing `F402_BASE_URL`.
 */
const ALLOWED_APEX_PORTAL_LITERALS: Readonly<Record<string, AllowlistEntry>> = {
  "lib/canonical_osc8_links.ts": {
    count: 1,
    reason:
      "Pre-existing CANONICAL_DOMAINS.FANTASY402_PORTAL terminal hyperlink constant.",
  },
  "lib/f402_ingest.ts": {
    count: 1,
    reason:
      "Pre-existing apex default for options.baseUrl in probeF402BetTicker.",
  },
  "lib/f402_pending_fetch.ts": {
    count: 1,
    reason: "Same pre-existing apex fallback in fetchF402Pending.",
  },
  "lib/f402_weblog_fetch.ts": {
    count: 1,
    reason: "Same pre-existing apex fallback in fetchF402WebLog.",
  },
  "scripts/capture/batch_pending_delete_session.ts": {
    count: 1,
    reason: "Same pre-existing apex fallback in capture script.",
  },
  "scripts/capture/capture_all_live.ts": {
    count: 1,
    reason: "Same pre-existing DEFAULT_BASE constant in capture_all_live.",
  },
  "scripts/capture/discover_customers.ts": {
    count: 1,
    reason: "Same pre-existing apex fallback in discover_customers.",
  },
  "scripts/capture/f402_probe.ts": {
    count: 1,
    reason: "Same pre-existing apex fallback in f402_probe.",
  },
  "scripts/capture/har_probe.ts": {
    count: 1,
    reason: "Same pre-existing apex fallback in har_probe.",
  },
  "scripts/capture/probe_f402_protocol_matrix.ts": {
    count: 1,
    reason: "Same pre-existing apex fallback in probe_f402_protocol_matrix.",
  },
  "scripts/f402_bet_ticker_bridge3a.ts": {
    count: 1,
    reason:
      "Pre-existing apex default for CLI --base-url in f402_bet_ticker_bridge3a.",
  },
  "scripts/graph_feed_poller_daemon.ts": {
    count: 1,
    reason: "Same pre-existing apex fallback in graph_feed_poller_daemon.",
  },
  "scripts/sportsdesk-live-stream-cli.ts": {
    count: 1,
    reason:
      "Pre-existing apex default for CLI --base-url in sportsdesk-live-stream-cli.",
  },
};

/**
 * Existing hardcoded non-empty `F402_AGENT_ID` fallback sites. New hardcoded
 * agent-ID fallbacks are forbidden; callers must require explicit config or
 * keychain lookup.
 */
const ALLOWED_HARDCODED_AGENT_ID_FALLBACKS: Readonly<
  Record<string, AllowlistEntry>
> = {
  "scripts/graph_feed_poller_daemon.ts": {
    count: 1,
    reason:
      "Pre-existing hardcoded fallback when F402_AGENT_ID is unset in liveF402 poller branch.",
  },
};

interface FallbackFinding {
  readonly file: string;
  readonly line: number;
  readonly value: string;
}

function collectConstStringBindings(
  sf: ts.SourceFile,
): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableStatement(node) &&
      (node.declarationList.flags & ts.NodeFlags.Const) !== 0
    ) {
      for (const decl of node.declarationList.declarations) {
        if (
          ts.isIdentifier(decl.name) &&
          decl.initializer !== undefined &&
          (ts.isStringLiteral(decl.initializer) ||
            ts.isNoSubstitutionTemplateLiteral(decl.initializer))
        ) {
          map.set(decl.name.text, decl.initializer.text);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return map;
}

function resolveStringLiteral(
  node: ts.Expression,
  constStrings: ReadonlyMap<string, string>,
): string | null {
  let expr: ts.Expression = node;
  while (
    ts.isParenthesizedExpression(expr) ||
    ts.isAsExpression(expr) ||
    ts.isSatisfiesExpression(expr)
  ) {
    expr = expr.expression;
  }
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return expr.text;
  }
  if (ts.isIdentifier(expr)) {
    return constStrings.get(expr.text) ?? null;
  }
  return null;
}

function normalizeOrigin(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

function scanSourceForF402Defaults(
  relPath: string,
  sourceText: string,
): {
  readonly nonCanonicalBaseUrlFallbacks: readonly FallbackFinding[];
  readonly apexPortalLiterals: readonly FallbackFinding[];
  readonly hardcodedAgentIdFallbacks: readonly FallbackFinding[];
} {
  const sf = ts.createSourceFile(
    relPath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
  );
  const constStrings = collectConstStringBindings(sf);
  const nonCanonicalBaseUrlFallbacks: FallbackFinding[] = [];
  const apexPortalLiterals: FallbackFinding[] = [];
  const hardcodedAgentIdFallbacks: FallbackFinding[] = [];

  const lineOf = (node: ts.Node): number =>
    sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

  const visit = (node: ts.Node): void => {
    if (
      ts.isBinaryExpression(node) &&
      (node.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
    ) {
      const literal = resolveStringLiteral(node.right, constStrings);
      if (literal !== null && literal.trim() !== "") {
        const leftText = node.left.getText(sf);
        if (
          leftText.includes("F402_BASE_URL") &&
          normalizeOrigin(literal) !== CANONICAL_F402_BASE_URL
        ) {
          nonCanonicalBaseUrlFallbacks.push({
            file: relPath,
            line: lineOf(node),
            value: literal,
          });
        }
        if (leftText.includes("F402_AGENT_ID")) {
          hardcodedAgentIdFallbacks.push({
            file: relPath,
            line: lineOf(node),
            value: "<redacted-fallback>",
          });
        }
      }
    }

    if (ts.isConditionalExpression(node)) {
      const condText = node.condition.getText(sf);
      if (condText.includes("F402_BASE_URL")) {
        for (const branch of [node.whenTrue, node.whenFalse]) {
          const literal = resolveStringLiteral(branch, constStrings);
          if (
            literal !== null &&
            literal.trim() !== "" &&
            normalizeOrigin(literal) !== CANONICAL_F402_BASE_URL
          ) {
            nonCanonicalBaseUrlFallbacks.push({
              file: relPath,
              line: lineOf(branch),
              value: literal,
            });
          }
        }
      }
      if (condText.includes("F402_AGENT_ID")) {
        for (const branch of [node.whenTrue, node.whenFalse]) {
          const literal = resolveStringLiteral(branch, constStrings);
          if (literal !== null && literal.trim() !== "") {
            hardcodedAgentIdFallbacks.push({
              file: relPath,
              line: lineOf(branch),
              value: "<redacted-fallback>",
            });
          }
        }
      }
    }

    if (
      ts.isCallExpression(node) &&
      node.expression.getText(sf) === "firstF402AgentId"
    ) {
      for (const arg of node.arguments) {
        const literal = resolveStringLiteral(arg, constStrings);
        if (literal !== null && literal.trim() !== "") {
          hardcodedAgentIdFallbacks.push({
            file: relPath,
            line: lineOf(arg),
            value: "<redacted-fallback>",
          });
        }
      }
    }

    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (/^https?:\/\/fantasy402\.com\/?$/i.test(node.text.trim())) {
        apexPortalLiterals.push({
          file: relPath,
          line: lineOf(node),
          value: node.text,
        });
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);
  return {
    nonCanonicalBaseUrlFallbacks,
    apexPortalLiterals,
    hardcodedAgentIdFallbacks,
  };
}

function listTrackedNonTestSourceFiles(): readonly string[] {
  const proc = Bun.spawnSync(["git", "ls-files"], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(`git ls-files failed with exit ${proc.exitCode}`);
  }
  return new TextDecoder()
    .decode(proc.stdout)
    .split(/\r?\n/)
    .filter((relPath) => {
      if (relPath === "") return false;
      if (!/\.[cm]?[jt]sx?$/.test(relPath)) return false;
      if (
        relPath.startsWith("tests/") ||
        /\.test\.[cm]?[jt]sx?$/.test(relPath) ||
        /\.spec\.[cm]?[jt]sx?$/.test(relPath) ||
        relPath.endsWith(".d.ts")
      ) {
        return false;
      }
      if (relPath.startsWith("verification/manager-boot-oracle/pinned/")) {
        return false;
      }
      return existsSync(resolve(REPO_ROOT, relPath));
    });
}

function checkAllowlist(
  label: string,
  findings: readonly FallbackFinding[],
  allowlist: Readonly<Record<string, AllowlistEntry>>,
): readonly string[] {
  const countsByFile = new Map<string, FallbackFinding[]>();
  for (const finding of findings) {
    const list = countsByFile.get(finding.file) ?? [];
    list.push(finding);
    countsByFile.set(finding.file, list);
  }

  const errors: string[] = [];

  for (const [file, list] of countsByFile) {
    const allowed = allowlist[file];
    if (allowed === undefined) {
      const lines = list.map((f) => `${f.file}:${f.line}`).join(", ");
      errors.push(
        `[${label}] unexpected drift in ${file} (${list.length} site(s): ${lines})`,
      );
    } else if (list.length > allowed.count) {
      const lines = list.map((f) => `${f.file}:${f.line}`).join(", ");
      errors.push(
        `[${label}] count grew in ${file}: found ${list.length}, allowed ${allowed.count} (${lines})`,
      );
    }
  }

  for (const [file, entry] of Object.entries(allowlist)) {
    const actual = countsByFile.get(file)?.length ?? 0;
    if (actual < entry.count) {
      errors.push(
        `[${label}] stale allowlist entry for ${file}: expected ${entry.count}, found ${actual} — tighten or remove the entry`,
      );
    }
  }

  return errors;
}

describe("F402 defaults drift scanner (unit)", () => {
  test("accepts canonical F402_BASE_URL and empty-string F402_AGENT_ID normalization", () => {
    const sample = `
      const base = (Bun.env.F402_BASE_URL ?? "https://www.fantasy402.com").replace(/\\/$/, "");
      const agent = (Bun.env.F402_AGENT_ID ?? "").trim();
    `;
    const result = scanSourceForF402Defaults("lib/example.ts", sample);
    expect(result.nonCanonicalBaseUrlFallbacks).toEqual([]);
    expect(result.apexPortalLiterals).toEqual([]);
    expect(result.hardcodedAgentIdFallbacks).toEqual([]);
  });

  test("rejects drifted F402_BASE_URL fallback (direct literal and const reference)", () => {
    const sample = `
      const DEFAULT_BASE = "https://fantasy402.com";
      const a = Bun.env.F402_BASE_URL ?? "https://fantasy402.com";
      const b = Bun.env.F402_BASE_URL || DEFAULT_BASE;
      const c = Bun.env.F402_BASE_URL ? Bun.env.F402_BASE_URL : "https://staging.fantasy402.com";
    `;
    const result = scanSourceForF402Defaults("lib/example.ts", sample);
    expect(result.nonCanonicalBaseUrlFallbacks.length).toBe(3);
    expect(result.apexPortalLiterals.length).toBe(2);
  });

  test("rejects hardcoded F402_AGENT_ID fallbacks across ||, ??, ternary, and firstF402AgentId", () => {
    const sample = `
      const FALLBACK_AGENT = "DEMO_AGENT";
      const a = Bun.env.F402_AGENT_ID?.trim() || "DEMO_AGENT";
      const b = env["F402_AGENT_ID"] ?? FALLBACK_AGENT;
      const c = env.F402_AGENT_ID ? env.F402_AGENT_ID : "DEMO_AGENT";
      const d = firstF402AgentId(env.F402_AGENT_ID, "DEMO_AGENT");
    `;
    const result = scanSourceForF402Defaults("lib/example.ts", sample);
    expect(result.hardcodedAgentIdFallbacks.length).toBe(4);
  });
});

describe("F402 defaults drift guard (repo-wide)", () => {
  test("enforces one canonical F402_BASE_URL default and blocks new hardcoded F402_AGENT_ID fallbacks", () => {
    const files = listTrackedNonTestSourceFiles();
    expect(files.length).toBeGreaterThan(100);

    const nonCanonicalBaseUrlFallbacks: FallbackFinding[] = [];
    const apexPortalLiterals: FallbackFinding[] = [];
    const hardcodedAgentIdFallbacks: FallbackFinding[] = [];

    for (const relPath of files) {
      const sourceText = readFileSync(resolve(REPO_ROOT, relPath), "utf8");
      if (
        !sourceText.includes("F402_BASE_URL") &&
        !sourceText.includes("F402_AGENT_ID") &&
        !sourceText.includes("firstF402AgentId") &&
        !sourceText.includes("fantasy402.com")
      ) {
        continue;
      }
      const scanned = scanSourceForF402Defaults(relPath, sourceText);
      nonCanonicalBaseUrlFallbacks.push(
        ...scanned.nonCanonicalBaseUrlFallbacks,
      );
      apexPortalLiterals.push(...scanned.apexPortalLiterals);
      hardcodedAgentIdFallbacks.push(...scanned.hardcodedAgentIdFallbacks);
    }

    const errors = [
      ...checkAllowlist(
        "F402_BASE_URL fallback != https://www.fantasy402.com",
        nonCanonicalBaseUrlFallbacks,
        ALLOWED_NON_CANONICAL_BASE_URL_FALLBACKS,
      ),
      ...checkAllowlist(
        "apex https://fantasy402.com literal",
        apexPortalLiterals,
        ALLOWED_APEX_PORTAL_LITERALS,
      ),
      ...checkAllowlist(
        "hardcoded F402_AGENT_ID fallback",
        hardcodedAgentIdFallbacks,
        ALLOWED_HARDCODED_AGENT_ID_FALLBACKS,
      ),
    ];

    expect(errors).toEqual([]);
  });
});
