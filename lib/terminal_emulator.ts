/**
 * @file lib/terminal_emulator.ts
 * @description High-Performance Terminal Emulator Engine powered by Bun.Terminal & Bun.spawn.
 *
 * Provides:
 *  1. PTY command execution using native Bun.Terminal and Bun.spawn.
 *  2. Query & Search dispatcher for fast retrieval of customer profiles, wagers,
 *     syndicate clusters, DNS forensics, and operator CLI directives.
 *  3. Canonical shortcodes and command aliases (p, c, f, s, sh, syn, k, g, dir, var, stat, w, d, r, cr, md, cls, h, kb).
 *  4. Single-token customer ID expansion (e.g. "GP301" -> "profile GP301").
 *  5. Multi-flag support for profile (--json, --radar, --wagers) and find (-t, -s, -a).
 *  6. Tokenized ANSI parser (`parseAnsiSegments`) and safe HTML generator (`ansiToHtml`).
 *  7. Keybindings reference specification and autocomplete registry.
 *  8. Invariant: autoExecute: false across all directives and outputs.
 *  9. Security Audit (2026-11-09): All subprocess execution uses array-form Bun.spawn
 *     execve arguments without intermediate shell (no sh -c / bash -c). Injection via
 *     semicolons, pipes, backticks, or subshells is impossible (covered by tests/pty_injection.test.ts).
 */

import { resolve } from "node:path";
import { TerminalSession, type SpawnInPtyOptions } from "./bun_terminal.ts";
import { auditPty } from "./audit_log.ts";
import {
  renderConsoleDepthReport,
  resolveConsoleDepthChain,
} from "./console_depth.ts";
import { benchmarkResolverLatency, classifyIpAddress } from "./bun_dns.ts";
import {
  buildReverseDnsForensicsView,
  formatReverseDnsForensicsAnsi,
} from "./reverse_dns_forensics.ts";
import {
  KEY_NUMBER_BUYER_PROFILES,
  HALF_POINT_HOOK_SYNDICATE_PROFILES,
} from "./customer_profile.ts";
import {
  runBatchedRanking,
  type BatchedRankingResult,
} from "./customer_rankings.ts";
import {
  type AnsiMarkdownOptions,
  describeAnsiTheme,
  formatOsc8Hyperlink,
  getCanonicalCustomerUrl,
  getCanonicalAgentUrl,
  parseAnsiMarkdownCliArgs,
  renderAnsiMarkdown,
} from "./canonical_osc8_links.ts";
import { formatHalfPointLine } from "../design/domain-branded-types.ts";
import { padDisplay } from "./terminal_format.ts";
import {
  buildDownlineTrunkDetailRows,
  buildDownlineTrunkReport,
  formatDownlineTrunksAnsi,
  parseTrunksCliArgs,
  staticNolawolfTrunkFixture,
} from "./downline_trunks.ts";
import { harvestLiveCustomerProfiles } from "./live_profile_harvester.ts";
import { resolveTerminalCustomer } from "./terminal_customer_resolve.ts";
import {
  buildHealthJsonPayload,
  formatHealthReportAnsi,
  healthHelpText,
  parseHealthCliArgs,
  probeSportsDeskHealth,
} from "./health_cli.ts";
import { TIER, SURFACE, composite, type WagerTier } from "./wager_tokens.ts";

const FG = (c: string) =>
  typeof Bun !== "undefined" && Bun.color
    ? (Bun.color(c, "ansi-16m") ?? "")
    : "";
const BG = (c: string) => FG(c).replace("\x1b[38;", "\x1b[48;");

/** Gate escapes through explicit colors option (default true for deterministic terminal encoders). */
const S = (sgr: string, colors = true) => (colors ? sgr : "");
const R = "\x1b[0m";

export const renderWagerBadgeTerminal = (
  t: WagerTier,
  s: string,
  colors = true,
): string =>
  `${S(FG(TIER[t].fg) + BG(TIER[t].bg) + "\x1b[1m", colors)} ${s} ${S(R, colors)}`;

/**
 * Anchored regex for detecting wager tier keywords in markdown **bold** spans.
 * Rejects non-tier text and names like STEAM100 while allowing optional alert prefixes and parentheticals.
 */
export const TIER_KEYWORD_RE =
  /^(?:#\s*|(?:🚨|⚡|⚠️|✅)\s*)?(CRITICAL|STEAM|LATENCY|RECREATIONAL)(?:\s*\([^)]+\))?$/u;

/**
 * Custom Bun.markdown.render callback map that translates Markdown AST elements
 * directly into ANSI SGR sequences using the exact TrueColor hex tokens from wagerBadge().
 */
export function renderWagerMarkdownTerminal(
  markdown: string,
  options?: { colors?: boolean },
): string {
  const colors = options?.colors !== false;
  // trusted-markdown: terminal emulator interactive markdown-to-ANSI custom renderer
  return Bun.markdown.render(markdown, {
    heading: (children, meta) =>
      `${S(FG(SURFACE.text) + "\x1b[1m", colors)}${"#".repeat(meta.level)} ${children}${S(R, colors)}\n\n`,
    paragraph: (children) => `${children}\n\n`,
    strong: (children) => {
      const text = String(children).trim();
      // Whole-span case-sensitive tier match (with optional # or alert emoji prefix, or parens)
      const tierMatch = TIER_KEYWORD_RE.exec(text);
      if (tierMatch) {
        const tier = tierMatch[1] as WagerTier;
        return renderWagerBadgeTerminal(tier, text, colors);
      }
      return `${S(FG(SURFACE.text) + "\x1b[1m", colors)}${children}${S("\x1b[22m", colors)}`;
    },
    emphasis: (children) =>
      `${S("\x1b[4m", colors)}${children}${S("\x1b[24m", colors)}`,
    codespan: (children) =>
      `${S(FG(SURFACE.muted) + BG(composite(SURFACE.muted, 0.1, SURFACE.panel)), colors)} ${children} ${S(R, colors)}`,
    code: (children) =>
      `${S(FG(SURFACE.muted), colors)}${children}${S(R, colors)}\n`,
    blockquote: (children) =>
      `${S(FG(SURFACE.muted), colors)}│ ${children}${S(R, colors)}\n`,
    link: (children, meta) => {
      const { href } = meta;
      if (href.startsWith("http://") || href.startsWith("https://")) {
        return formatOsc8Hyperlink(href, String(children));
      }
      return `${S(FG(SURFACE.accent) + "\x1b[4m", colors)}${children}${S("\x1b[24m", colors)} (${href})`;
    },
    list: (children) => `${children}\n`,
    listItem: (children) => `  • ${children}`,
    tr: (children) => `${children}\n`,
    th: (children) =>
      `${S(FG(SURFACE.accent) + "\x1b[1m", colors)}${children}${S(R, colors)} | `,
    td: (children) => `${children} | `,
    hr: () =>
      `${S(FG(SURFACE.border), colors)}${"─".repeat(50)}${S(R, colors)}\n\n`,
  });
}

let _cachedRanking: Promise<BatchedRankingResult> | null = null;
function getCachedRanking(): Promise<BatchedRankingResult> {
  if (!_cachedRanking) {
    _cachedRanking = runBatchedRanking({ limitPlayers: 100 }).catch((err) => {
      _cachedRanking = null;
      throw err;
    });
  }
  return _cachedRanking;
}

export interface TerminalQueryOptions extends SpawnInPtyOptions {
  readonly timeoutMs?: number;
  /**
   * Resolved profile console depth. When absent, `PTY_CONSOLE_DEPTH` from the profile
   * env (or the parent process) is used. Depth is a profile property, not a per-query
   * UI knob: callers only pass this when they already resolved the profile.
   */
  readonly consoleDepth?: number;
  /**
   * Cancel the child. Bun kills it with `killSignal`; the session's SIGTERM->SIGKILL
   * escalation still applies if the child ignores the signal.
   */
  readonly signal?: AbortSignal;
  /**
   * Linux only: cgroup directory path (or open fd) applied to the child and everything
   * it spawns. Falls back to `SPORTSDESK_TERMINAL_CGROUP`; ignored on other platforms.
   */
  readonly cgroup?: string | number;
  /** Signal Bun sends on timeout/abort (default SIGTERM). */
  readonly killSignal?: string | number;
  readonly getHealthPayload?:
    | (() => Promise<Record<string, unknown>> | Record<string, unknown>)
    | undefined;
  readonly getStatusPayload?:
    | (() =>
        | Promise<Record<string, unknown> | null>
        | Record<string, unknown>
        | null)
    | undefined;
  readonly dashboardOrigin?: string | undefined;
  readonly companionOrigin?: string | undefined;
}

export interface TerminalQueryResult {
  readonly command: string;
  readonly stdout: string;
  readonly exitCode: number;
  readonly durationMs: number;
  readonly timestamp: number;
  /** True when the 4 MiB executor cap was hit; stdout holds the retained tail. */
  readonly truncated?: boolean;
  /** Total bytes the child produced before the cap (byte-accurate). */
  readonly outputBytes?: number;
}

export interface AnsiSegment {
  readonly text: string;
  readonly color?: string | undefined;
  readonly bg?: string | undefined;
  readonly bold?: boolean | undefined;
  readonly dim?: boolean | undefined;
  readonly italic?: boolean | undefined;
  readonly underline?: boolean | undefined;
  readonly strikethrough?: boolean | undefined;
  readonly linkUrl?: string | undefined;
}

export interface TerminalCustomerRecord {
  readonly id: string;
  readonly name: string;
  readonly agentId: string;
  readonly masterAgent: string;
  readonly tier: string;
  readonly score: number;
  readonly clvScore: number;
  readonly skillScore: number;
  readonly sizingScore: number;
  readonly sigScore: number;
  readonly timingScore: number;
  readonly correlatedScore: number;
  readonly sizingStrategy: string;
  readonly gini: number;
  readonly meanStake: number;
  readonly maxMinRatio: number;
  readonly specialization: string;
  readonly timingArchetype: string;
  readonly correlatedRisk: string;
  readonly correlatedExploitRate: number;
  readonly syndicateRisk: string;
  readonly syndicateProb: number;
  readonly subAccountIndex: number | null;
  readonly rootAccountId?: string | undefined;
  readonly var95Usd: number;
  readonly cvar95Usd: number;
  readonly holdPct: number;
  readonly ltvUsd: number;
  readonly recommendedLimitUsd: number;
  readonly inPlayDelaySec: number;
  readonly lineShadeCents: number;
  readonly shadowCopyMultiplier: number;
  readonly action: string;
  readonly ipAddress: string;
  readonly sampleWagers?:
    | readonly {
        readonly sport: string;
        readonly market: string;
        readonly line: string;
        readonly clvBps: number;
        readonly stakeUsd: number;
        readonly netUsd: number;
        readonly time: string;
      }[]
    | undefined;
}

/**
 * Canonical command alias registry.
 * Maps shortcodes and aliases to canonical command identifiers.
 */
export const COMMAND_ALIASES: Readonly<Record<string, string>> = {
  p: "profile",
  c: "profile",
  cust: "profile",
  lookup: "profile",
  f: "find",
  s: "find",
  q: "find",
  search: "find",
  query: "find",
  sh: "sharps",
  sharp: "sharps",
  top: "sharps",
  leaderboard: "sharps",
  syn: "syndicates",
  hook: "syndicates",
  hooks: "syndicates",
  k: "key-numbers",
  key: "key-numbers",
  keys: "key-numbers",
  "key-numbers": "key-numbers",
  keynumbers: "key-numbers",
  g: "gini",
  gini: "gini",
  dir: "directives",
  dirs: "directives",
  directives: "directives",
  limits: "directives",
  var: "risk",
  cvar: "risk",
  risk: "risk",
  forensics: "risk",
  stat: "stats",
  stats: "stats",
  summary: "stats",
  who: "who",
  w: "who",
  rankings: "rankings",
  rank: "rankings",
  ranks: "rankings",
  "rank-all": "rankings",
  rk: "rankings",
  conduits: "conduits",
  proxies: "conduits",
  proxy: "conduits",
  subagents: "subagents",
  sa: "subagents",
  subagent: "subagents",
  bursts: "bursts",
  burst: "bursts",
  steam: "bursts",
  b: "bursts",
  quarantine: "quarantine",
  guard: "quarantine",
  quar: "quarantine",
  "burst-guard": "quarantine",
  ws: "ws",
  subscriptions: "ws",
  trunks: "trunks",
  trunk: "trunks",
  trees: "trunks",
  t: "trunks",
  d: "dns",
  dns: "dns",
  r: "reverse",
  rev: "reverse",
  ip: "reverse",
  cr: "cron",
  cron: "cron",
  md: "markdown",
  markdown: "markdown",
  cls: "clear",
  clear: "clear",
  h: "help",
  help: "help",
  "?": "help",
  "--help": "help",
  "-h": "help",
  kb: "keybindings",
  keyshelp: "keybindings",
  keybindings: "keybindings",
  capabilities: "capabilities",
  caps: "capabilities",
  features: "capabilities",
  depth: "depth",
  "console-depth": "depth",
  health: "health",
  hlth: "health",
  probe: "health",
  status: "status",
  st: "status",
  ops: "status",
  harvest: "harvest",
  hv: "harvest",
  anomalies: "harvest",
};

/**
 * Autocomplete command suggestions list.
 */
export const AUTOCOMPLETE_COMMANDS: readonly string[] = [
  "profile",
  "profiles",
  "find",
  "harvest",
  "sharps",
  "syndicates",
  "key-numbers",
  "gini",
  "directives",
  "risk",
  "stats",
  "who",
  "rankings",
  "conduits",
  "subagents",
  "bursts",
  "quarantine",
  "ws",
  "trunks",
  "dns",
  "reverse",
  "cron",
  "markdown",
  "capabilities",
  "depth",
  "health",
  "status",
  "clear",
  "help",
  "--help",
  "keybindings",
  // Shortcodes
  "p",
  "f",
  "sh",
  "syn",
  "k",
  "g",
  "dir",
  "var",
  "stat",
  "w",
  "d",
  "r",
  "b",
  "q",
  "t",
  "cr",
  "md",
  "hlth",
  "st",
  "cls",
  "h",
  "kb",
];

/**
 * Global Keyboard shortcuts specification.
 */
export const KEYBINDINGS_REFERENCE = [
  { key: "Tab", desc: "Autocomplete commands, shortcodes, and customer IDs" },
  {
    key: "Ctrl + ` / Cmd + K",
    desc: "Global toggle / focus Terminal Emulator tab",
  },
  {
    key: "Ctrl + 1",
    desc: "Switch to Showcase & Multi-Dimensional Matrix tab",
  },
  { key: "Ctrl + 2", desc: "Switch to Risk Overview & Telemetry tab" },
  { key: "Ctrl + 3", desc: "Switch to Interactive Terminal Emulator tab" },
  { key: "Ctrl + L", desc: "Clear terminal screen buffer" },
  { key: "Ctrl + C", desc: "Cancel / clear current terminal input line" },
  {
    key: "↑ / ↓ (Up / Down)",
    desc: "Navigate command history (previous / next)",
  },
  { key: "Escape", desc: "Unfocus terminal input / return to matrix view" },
] as const;

/**
 * Primary Known Customer Accounts for instant offline inspection and benchmarking.
 */
export const KNOWN_CUSTOMERS: readonly TerminalCustomerRecord[] = [
  {
    id: "GP301",
    name: "Golden Punter Syndicate Seat 1",
    agentId: "AG99",
    masterAgent: "MASTER_VEND",
    tier: "TIER_1_ELITE_ORIGINATOR",
    score: 9.6,
    clvScore: 3.0,
    skillScore: 2.5,
    sizingScore: 1.5,
    sigScore: 2.0,
    timingScore: 0.6,
    correlatedScore: 0.8,
    sizingStrategy: "PROPORTIONAL_KELLY",
    gini: 0.21,
    meanStake: 5500,
    maxMinRatio: 2.8,
    specialization: "Key number buyer (NFL SPREAD, Under Bias)",
    timingArchetype: "CLOSING_SNIPER",
    correlatedRisk: "CRITICAL",
    correlatedExploitRate: 0.65,
    syndicateRisk: "HIGH",
    syndicateProb: 0.85,
    subAccountIndex: null,
    var95Usd: 18500,
    cvar95Usd: 23200,
    holdPct: -8.4,
    ltvUsd: -45000,
    recommendedLimitUsd: 250,
    inPlayDelaySec: 3,
    lineShadeCents: 20,
    shadowCopyMultiplier: 1.0,
    action: "ALERT_OPERATOR",
    ipAddress: "146.190.10.20", // DigitalOcean
    sampleWagers: [
      {
        sport: "NFL",
        market: "Spread",
        line: "KC -3.0",
        clvBps: 180,
        stakeUsd: 5500,
        netUsd: 5000,
        time: "2026-11-09T18:12:00Z",
      },
      {
        sport: "NFL",
        market: "Spread",
        line: "BUF -7.0",
        clvBps: 220,
        stakeUsd: 6000,
        netUsd: 5450,
        time: "2026-11-08T20:45:00Z",
      },
      {
        sport: "NFL",
        market: "Spread",
        line: "DET -3.0",
        clvBps: 195,
        stakeUsd: 5000,
        netUsd: -5500,
        time: "2026-11-08T17:30:00Z",
      },
    ],
  },
  {
    id: "BRT5229",
    name: "Barrett Sharp Downline Root",
    agentId: "AG_SHARP",
    masterAgent: "MASTER_SYNDICATE",
    tier: "TIER_1_ELITE_ORIGINATOR",
    score: 8.9,
    clvScore: 2.8,
    skillScore: 2.2,
    sizingScore: 1.2,
    sigScore: 1.9,
    timingScore: 0.8,
    correlatedScore: 0.7,
    sizingStrategy: "FLAT_UNIT",
    gini: 0.12,
    meanStake: 5000,
    maxMinRatio: 1.5,
    specialization: "NFL / CFB SPREAD",
    timingArchetype: "STEAM_CHASER",
    correlatedRisk: "HIGH",
    correlatedExploitRate: 0.5,
    syndicateRisk: "HIGH",
    syndicateProb: 0.75,
    subAccountIndex: null,
    var95Usd: 14200,
    cvar95Usd: 17800,
    holdPct: -6.2,
    ltvUsd: -32000,
    recommendedLimitUsd: 250,
    inPlayDelaySec: 3,
    lineShadeCents: 20,
    shadowCopyMultiplier: 1.0,
    action: "ALERT_OPERATOR",
    ipAddress: "54.210.88.92", // AWS
    sampleWagers: [
      {
        sport: "CFB",
        market: "Spread",
        line: "TEX -6.5",
        clvBps: 240,
        stakeUsd: 5000,
        netUsd: 4545,
        time: "2026-11-09T16:00:00Z",
      },
      {
        sport: "NFL",
        market: "Spread",
        line: "BAL -2.5",
        clvBps: 160,
        stakeUsd: 5000,
        netUsd: 4545,
        time: "2026-11-09T14:15:00Z",
      },
    ],
  },
  {
    id: "BRT5229_0",
    name: "Barrett Sub-Wallet Seat 0",
    agentId: "AG_SHARP",
    masterAgent: "MASTER_SYNDICATE",
    tier: "TIER_2_STEAM_SYNDICATE",
    score: 8.4,
    clvScore: 2.6,
    skillScore: 2.0,
    sizingScore: 1.2,
    sigScore: 1.8,
    timingScore: 0.8,
    correlatedScore: 0.6,
    sizingStrategy: "FLAT_UNIT",
    gini: 0.14,
    meanStake: 2500,
    maxMinRatio: 1.8,
    specialization: "CFB TOTAL (Over Bias)",
    timingArchetype: "STEAM_CHASER",
    correlatedRisk: "HIGH",
    correlatedExploitRate: 0.45,
    syndicateRisk: "HIGH",
    syndicateProb: 0.9,
    subAccountIndex: 0,
    rootAccountId: "BRT5229",
    var95Usd: 8500,
    cvar95Usd: 10600,
    holdPct: -5.1,
    ltvUsd: -18000,
    recommendedLimitUsd: 500,
    inPlayDelaySec: 3,
    lineShadeCents: 15,
    shadowCopyMultiplier: 0.75,
    action: "ALERT_OPERATOR",
    ipAddress: "54.210.88.92", // AWS
  },
  {
    id: "BRT5229_1",
    name: "Barrett Sub-Wallet Seat 1",
    agentId: "AG_SHARP",
    masterAgent: "MASTER_SYNDICATE",
    tier: "TIER_2_STEAM_SYNDICATE",
    score: 8.3,
    clvScore: 2.5,
    skillScore: 2.0,
    sizingScore: 1.2,
    sigScore: 1.8,
    timingScore: 0.8,
    correlatedScore: 0.6,
    sizingStrategy: "FLAT_UNIT",
    gini: 0.13,
    meanStake: 2500,
    maxMinRatio: 1.7,
    specialization: "CFB TOTAL (Over Bias)",
    timingArchetype: "STEAM_CHASER",
    correlatedRisk: "HIGH",
    correlatedExploitRate: 0.45,
    syndicateRisk: "HIGH",
    syndicateProb: 0.9,
    subAccountIndex: 1,
    rootAccountId: "BRT5229",
    var95Usd: 8200,
    cvar95Usd: 10200,
    holdPct: -4.9,
    ltvUsd: -17500,
    recommendedLimitUsd: 500,
    inPlayDelaySec: 3,
    lineShadeCents: 15,
    shadowCopyMultiplier: 0.75,
    action: "ALERT_OPERATOR",
    ipAddress: "54.210.88.92", // AWS
  },
  {
    id: "ST100",
    name: "Steam Runner 100",
    agentId: "AG12",
    masterAgent: "MASTER_A",
    tier: "TIER_2_STEAM_SYNDICATE",
    score: 8.2,
    clvScore: 2.5,
    skillScore: 2.1,
    sizingScore: 1.2,
    sigScore: 1.5,
    timingScore: 0.9,
    correlatedScore: 0.5,
    sizingStrategy: "FLAT_UNIT",
    gini: 0.13,
    meanStake: 2000,
    maxMinRatio: 1.6,
    specialization: "NFL / NBA SPREAD",
    timingArchetype: "STEAM_CHASER",
    correlatedRisk: "MODERATE",
    correlatedExploitRate: 0.3,
    syndicateRisk: "ELEVATED",
    syndicateProb: 0.4,
    subAccountIndex: null,
    var95Usd: 6800,
    cvar95Usd: 8500,
    holdPct: -4.5,
    ltvUsd: -15000,
    recommendedLimitUsd: 500,
    inPlayDelaySec: 3,
    lineShadeCents: 15,
    shadowCopyMultiplier: 0.75,
    action: "ALERT_OPERATOR",
    ipAddress: "138.68.44.12", // DigitalOcean
  },
  {
    id: "LIVE99",
    name: "In-Play Latency Hunter",
    agentId: "AG44",
    masterAgent: "MASTER_B",
    tier: "TIER_3_SHARP_DISCIPLINED",
    score: 7.8,
    clvScore: 2.4,
    skillScore: 2.0,
    sizingScore: 1.0,
    sigScore: 1.5,
    timingScore: 0.9,
    correlatedScore: 0.4,
    sizingStrategy: "VARIABLE_STAKE",
    gini: 0.28,
    meanStake: 1500,
    maxMinRatio: 3.5,
    specialization: "NBA / NCAAB LIVE QUARTERS",
    timingArchetype: "HALFTIME_SPECIALIST",
    correlatedRisk: "MODERATE",
    correlatedExploitRate: 0.25,
    syndicateRisk: "ELEVATED",
    syndicateProb: 0.35,
    subAccountIndex: null,
    var95Usd: 5200,
    cvar95Usd: 6500,
    holdPct: -3.8,
    ltvUsd: -11000,
    recommendedLimitUsd: 1000,
    inPlayDelaySec: 3,
    lineShadeCents: 10,
    shadowCopyMultiplier: 0.5,
    action: "ALERT_OPERATOR",
    ipAddress: "185.12.33.4", // Hetzner
  },
  {
    id: "BK119",
    name: "Halftime Middle Specialist",
    agentId: "AG81",
    masterAgent: "MASTER_C",
    tier: "TIER_4_SEMI_SHARP",
    score: 6.4,
    clvScore: 1.8,
    skillScore: 1.6,
    sizingScore: 1.0,
    sigScore: 1.2,
    timingScore: 0.8,
    correlatedScore: 0.2,
    sizingStrategy: "VARIABLE_STAKE",
    gini: 0.32,
    meanStake: 800,
    maxMinRatio: 4.0,
    specialization: "CFB / NFL 2H TOTALS",
    timingArchetype: "HALFTIME_SPECIALIST",
    correlatedRisk: "NONE",
    correlatedExploitRate: 0.0,
    syndicateRisk: "LOW",
    syndicateProb: 0.15,
    subAccountIndex: null,
    var95Usd: 2800,
    cvar95Usd: 3500,
    holdPct: -1.2,
    ltvUsd: -3000,
    recommendedLimitUsd: 2500,
    inPlayDelaySec: 2,
    lineShadeCents: 5,
    shadowCopyMultiplier: 0.25,
    action: "MONITOR",
    ipAddress: "72.14.201.5", // Residential Comcast
  },
  {
    id: "RF2003",
    name: "Recreational Retail Whale",
    agentId: "AG12",
    masterAgent: "MASTER_VEND",
    tier: "TIER_5_RECREATIONAL",
    score: 3.8,
    clvScore: 0.5,
    skillScore: 0.8,
    sizingScore: 1.2,
    sigScore: 0.5,
    timingScore: 0.4,
    correlatedScore: 0.0,
    sizingStrategy: "FLAT_UNIT",
    gini: 0.11,
    meanStake: 1000,
    maxMinRatio: 1.4,
    specialization: "NFL / MLB SPREAD",
    timingArchetype: "CASUAL_GAMEDAY",
    correlatedRisk: "NONE",
    correlatedExploitRate: 0.0,
    syndicateRisk: "LOW",
    syndicateProb: 0.05,
    subAccountIndex: null,
    var95Usd: 3500,
    cvar95Usd: 4400,
    holdPct: 6.5,
    ltvUsd: 48000,
    recommendedLimitUsd: 25000,
    inPlayDelaySec: 0,
    lineShadeCents: 0,
    shadowCopyMultiplier: 0.0,
    action: "ACCEPT",
    ipAddress: "68.80.12.99", // Residential Verizon
  },
  {
    id: "SQUARE1",
    name: "Martingale Chaser Square",
    agentId: "AG05",
    masterAgent: "MASTER_RETAIL",
    tier: "TIER_5_RECREATIONAL",
    score: 1.2,
    clvScore: 0.0,
    skillScore: 0.2,
    sizingScore: 0.0,
    sigScore: 0.2,
    timingScore: 0.3,
    correlatedScore: 0.0,
    sizingStrategy: "MARTINGALE_CHASER",
    gini: 0.68,
    meanStake: 2500,
    maxMinRatio: 16.0,
    specialization: "CFB PARLAYS",
    timingArchetype: "CASUAL_GAMEDAY",
    correlatedRisk: "NONE",
    correlatedExploitRate: 0.0,
    syndicateRisk: "LOW",
    syndicateProb: 0.05,
    subAccountIndex: null,
    var95Usd: 12000,
    cvar95Usd: 15000,
    holdPct: 14.2,
    ltvUsd: 72000,
    recommendedLimitUsd: 10000,
    inPlayDelaySec: 0,
    lineShadeCents: 0,
    shadowCopyMultiplier: 0.0,
    action: "ACCEPT",
    ipAddress: "24.180.3.11", // Residential Spectrum
  },
  {
    id: "BRT5235",
    name: "Barrett Key Buyer",
    agentId: "AG_SHARP",
    masterAgent: "MASTER_SYNDICATE",
    tier: "TIER_2_STEAM_SYNDICATE",
    score: 8.7,
    clvScore: 2.7,
    skillScore: 2.1,
    sizingScore: 1.2,
    sigScore: 1.9,
    timingScore: 0.8,
    correlatedScore: 0.6,
    sizingStrategy: "FLAT_UNIT",
    gini: 0.15,
    meanStake: 3000,
    maxMinRatio: 1.9,
    specialization: "NFL KEY SPREADS (3, 7)",
    timingArchetype: "STEAM_CHASER",
    correlatedRisk: "HIGH",
    correlatedExploitRate: 0.48,
    syndicateRisk: "HIGH",
    syndicateProb: 0.85,
    subAccountIndex: null,
    var95Usd: 10500,
    cvar95Usd: 13100,
    holdPct: -5.8,
    ltvUsd: -24000,
    recommendedLimitUsd: 500,
    inPlayDelaySec: 3,
    lineShadeCents: 15,
    shadowCopyMultiplier: 0.75,
    action: "ALERT_OPERATOR",
    ipAddress: "54.210.88.92",
  },
  {
    id: "CCC88412",
    name: "Cross-Conference Syndicate",
    agentId: "AG_SHARP",
    masterAgent: "MASTER_SYNDICATE",
    tier: "TIER_1_ELITE_ORIGINATOR",
    score: 9.1,
    clvScore: 2.9,
    skillScore: 2.3,
    sizingScore: 1.4,
    sigScore: 1.9,
    timingScore: 0.6,
    correlatedScore: 0.7,
    sizingStrategy: "PROPORTIONAL_KELLY",
    gini: 0.18,
    meanStake: 4500,
    maxMinRatio: 2.4,
    specialization: "CFB / NFL KEY NUMBERS",
    timingArchetype: "CLOSING_SNIPER",
    correlatedRisk: "HIGH",
    correlatedExploitRate: 0.55,
    syndicateRisk: "HIGH",
    syndicateProb: 0.8,
    subAccountIndex: null,
    var95Usd: 16000,
    cvar95Usd: 20000,
    holdPct: -7.5,
    ltvUsd: -38000,
    recommendedLimitUsd: 250,
    inPlayDelaySec: 3,
    lineShadeCents: 20,
    shadowCopyMultiplier: 1.0,
    action: "ALERT_OPERATOR",
    ipAddress: "146.190.10.20",
  },
  {
    id: "MJ107",
    name: "Mid-Atlantic Originator",
    agentId: "AG_SHARP",
    masterAgent: "MASTER_SYNDICATE",
    tier: "TIER_1_ELITE_ORIGINATOR",
    score: 8.8,
    clvScore: 2.8,
    skillScore: 2.2,
    sizingScore: 1.3,
    sigScore: 1.8,
    timingScore: 0.7,
    correlatedScore: 0.6,
    sizingStrategy: "FLAT_UNIT",
    gini: 0.16,
    meanStake: 4000,
    maxMinRatio: 2.0,
    specialization: "NFL KEY SPREADS (3, 7, 10)",
    timingArchetype: "STEAM_CHASER",
    correlatedRisk: "HIGH",
    correlatedExploitRate: 0.52,
    syndicateRisk: "HIGH",
    syndicateProb: 0.8,
    subAccountIndex: null,
    var95Usd: 13500,
    cvar95Usd: 16800,
    holdPct: -6.0,
    ltvUsd: -30000,
    recommendedLimitUsd: 250,
    inPlayDelaySec: 3,
    lineShadeCents: 20,
    shadowCopyMultiplier: 1.0,
    action: "ALERT_OPERATOR",
    ipAddress: "138.68.44.12",
  },
];

export const KNOWN_CUSTOMER_MAP: ReadonlyMap<string, TerminalCustomerRecord> =
  new Map(KNOWN_CUSTOMERS.map((c) => [c.id.toUpperCase(), c]));

export const KNOWN_CUSTOMER_IDS: readonly string[] = KNOWN_CUSTOMERS.map(
  (c) => c.id,
);

const ANSI_COLOR_MAP: Record<number, string> = {
  30: "#64748b",
  31: "#f87171",
  32: "#4ade80",
  33: "#fbbf24",
  34: "#60a5fa",
  35: "#c084fc",
  36: "#38bdf8",
  37: "#f8fafc",
  90: "#94a3b8",
  91: "#ef4444",
  92: "#22c55e",
  93: "#f59e0b",
  94: "#3b82f6",
  95: "#a855f7",
  96: "#06b6d4",
  97: "#ffffff",
};

const ANSI_BG_MAP: Record<number, string> = {
  40: "#0f172a",
  41: "rgba(239, 68, 68, 0.2)",
  42: "rgba(34, 197, 94, 0.2)",
  43: "rgba(245, 158, 11, 0.2)",
  44: "rgba(59, 130, 246, 0.2)",
  45: "rgba(168, 85, 247, 0.2)",
  46: "rgba(6, 182, 212, 0.2)",
  47: "#e2e8f0",
  100: "#1e293b",
  101: "rgba(239, 68, 68, 0.3)",
  102: "rgba(34, 197, 94, 0.3)",
};

function ansi256ToCss(index: number): string | undefined {
  if (!Number.isInteger(index) || index < 0 || index > 255) return undefined;
  if (index < 8) return ANSI_COLOR_MAP[30 + index];
  if (index < 16) return ANSI_COLOR_MAP[90 + (index - 8)];
  if (index < 232) {
    const cube = index - 16;
    const rIdx = Math.floor(cube / 36);
    const gIdx = Math.floor((cube % 36) / 6);
    const bIdx = cube % 6;
    const chan = (v: number): number => (v === 0 ? 0 : 55 + v * 40);
    return `rgb(${chan(rIdx)}, ${chan(gIdx)}, ${chan(bIdx)})`;
  }
  const gray = 8 + (index - 232) * 10;
  return `rgb(${gray}, ${gray}, ${gray})`;
}

/**
 * Parses raw terminal text with ANSI SGR escape codes and OSC 8 hyperlinks into structured segments.
 */
export function parseAnsiSegments(raw: string): AnsiSegment[] {
  const segments: AnsiSegment[] = [];
  /* eslint-disable no-control-regex -- ANSI SGR and OSC 8 sequences require control characters */
  const tokenRegex =
    /\x1b]8;[a-zA-Z0-9;=:\-_.]*;([^\x1b\x07\\]*)(?:\x1b\\|\x07)|\x1b\[([0-9;]*)m/g;
  /* eslint-enable no-control-regex */

  let lastIndex = 0;
  let currentColor: string | undefined;
  let currentBg: string | undefined;
  let currentBold = false;
  let currentDim = false;
  let currentItalic = false;
  let currentUnderline = false;
  let currentStrikethrough = false;
  let currentLink: string | undefined;

  const pushText = (text: string): void => {
    if (text.length === 0) return;
    segments.push({
      text,
      color: currentLink ? (currentColor ?? "#38bdf8") : currentColor,
      bg: currentBg,
      bold: currentBold,
      dim: currentDim,
      ...(currentItalic ? { italic: true } : {}),
      underline: currentLink ? true : currentUnderline,
      ...(currentStrikethrough ? { strikethrough: true } : {}),
      linkUrl: currentLink,
    });
  };

  let match: RegExpExecArray | null;
  while ((match = tokenRegex.exec(raw)) !== null) {
    if (match.index > lastIndex) {
      pushText(raw.slice(lastIndex, match.index));
    }

    if (match[1] !== undefined) {
      currentLink = match[1].length > 0 ? match[1] : undefined;
    } else if (match[2] !== undefined) {
      const paramStr = match[2];
      const codes =
        paramStr === ""
          ? [0]
          : paramStr
              .split(";")
              .filter((c, idx, arr) => !(idx === arr.length - 1 && c === ""))
              .map((c) => (c === "" ? 0 : Number.parseInt(c, 10)));
      for (let i = 0; i < codes.length; i++) {
        const code = codes[i]!;
        if (code === 0) {
          currentColor = undefined;
          currentBg = undefined;
          currentBold = false;
          currentDim = false;
          currentItalic = false;
          currentUnderline = false;
          currentStrikethrough = false;
        } else if (code === 39) {
          currentColor = undefined;
        } else if (code === 49) {
          currentBg = undefined;
        } else if (code === 1) {
          currentBold = true;
        } else if (code === 2) {
          currentDim = true;
        } else if (code === 3) {
          currentItalic = true;
        } else if (code === 4) {
          currentUnderline = true;
        } else if (code === 9) {
          currentStrikethrough = true;
        } else if (code === 22) {
          currentBold = false;
          currentDim = false;
        } else if (code === 23) {
          currentItalic = false;
        } else if (code === 24) {
          currentUnderline = false;
        } else if (code === 29) {
          currentStrikethrough = false;
        } else if (
          code === 38 &&
          codes[i + 1] === 5 &&
          codes[i + 2] !== undefined
        ) {
          currentColor = ansi256ToCss(codes[i + 2]!);
          i += 2;
        } else if (
          code === 48 &&
          codes[i + 1] === 5 &&
          codes[i + 2] !== undefined
        ) {
          currentBg = ansi256ToCss(codes[i + 2]!);
          i += 2;
        } else if (
          code === 38 &&
          codes[i + 1] === 2 &&
          codes[i + 4] !== undefined
        ) {
          // ANSI 24-bit TrueColor foreground: 38;2;r;g;b
          const r = codes[i + 2]!;
          const g = codes[i + 3]!;
          const b = codes[i + 4]!;
          currentColor = `rgb(${r}, ${g}, ${b})`;
          i += 4;
        } else if (
          code === 48 &&
          codes[i + 1] === 2 &&
          codes[i + 4] !== undefined
        ) {
          // ANSI 24-bit TrueColor background: 48;2;r;g;b
          const r = codes[i + 2]!;
          const g = codes[i + 3]!;
          const b = codes[i + 4]!;
          currentBg = `rgb(${r}, ${g}, ${b})`;
          i += 4;
        } else if (code >= 30 && code <= 37) {
          currentColor = ANSI_COLOR_MAP[code];
        } else if (code >= 40 && code <= 47) {
          currentBg = ANSI_BG_MAP[code];
        } else if (code >= 90 && code <= 97) {
          currentColor = ANSI_COLOR_MAP[code];
        } else if (code >= 100 && code <= 107) {
          currentBg = ANSI_BG_MAP[code];
        }
      }
    }

    lastIndex = tokenRegex.lastIndex;
  }

  if (lastIndex < raw.length) {
    pushText(raw.slice(lastIndex));
  }

  return segments;
}

/** Escapes special HTML characters. */
function escapeHtml(str: string): string {
  return Bun.escapeHTML(str);
}

function isSafeTerminalLinkUrl(rawUrl: string): boolean {
  const normalized = rawUrl.trim().toLowerCase();
  return (
    normalized.startsWith("https://") ||
    normalized.startsWith("http://") ||
    normalized.startsWith("/")
  );
}

/**
 * Converts raw ANSI terminal output to sanitized, styled HTML for web terminals.
 */
export function ansiToHtml(raw: string): string {
  const segments = parseAnsiSegments(raw);
  return segments
    .map((seg) => {
      const styles: string[] = [];
      if (seg.color) styles.push(`color: ${seg.color}`);
      if (seg.bg) styles.push(`background-color: ${seg.bg}`);
      if (seg.bold) styles.push("font-weight: 700");
      if (seg.dim) styles.push("opacity: 0.75");
      if (seg.italic) styles.push("font-style: italic");
      if (seg.underline && seg.strikethrough) {
        styles.push("text-decoration: underline line-through");
      } else if (seg.underline) {
        styles.push("text-decoration: underline");
      } else if (seg.strikethrough) {
        styles.push("text-decoration: line-through");
      }

      const styleAttr =
        styles.length > 0 ? ` style="${styles.join("; ")}"` : "";
      const escaped = escapeHtml(seg.text);

      if (seg.linkUrl && isSafeTerminalLinkUrl(seg.linkUrl)) {
        return `<a href="${escapeHtml(seg.linkUrl)}" target="_blank" rel="noopener noreferrer"${styleAttr}>${escaped}</a>`;
      }
      return styles.length > 0
        ? `<span${styleAttr}>${escaped}</span>`
        : escaped;
    })
    .join("");
}

/**
 * Formats a terminal banner for the SportsDesk Terminal Emulator.
 */
export function getTerminalWelcomeBanner(): string {
  return [
    "\x1b[1;36m╔════════════════════════════════════════════════════════════════════════════╗\x1b[0m",
    "\x1b[1;36m║   ⚡ SPORTSDESK & FANTASY402 INTERACTIVE PTY TERMINAL (Bun.Terminal)     ║\x1b[0m",
    "\x1b[1;36m╚════════════════════════════════════════════════════════════════════════════╝\x1b[0m",
    "\x1b[90mEngine: Bun.spawn + Bun.Terminal PTY · Host: sportsdesk-ops · Invariant: autoExecute: false\x1b[0m",
    "",
    "\x1b[1;33mCommands & Canonical Shortcodes:\x1b[0m",
    "  \x1b[1;32mprofile <id>\x1b[0m (aliases: \x1b[32mp, c\x1b[0m) Inspect multidimensional sharpness radar (flags: \x1b[36m--radar\x1b[0m, \x1b[36m--json\x1b[0m, \x1b[36m--wagers\x1b[0m, \x1b[36m--compare <id>\x1b[0m, \x1b[36m--timeline\x1b[0m)\n  \x1b[1;32mprofiles\x1b[0m              Known profile matrix (flags: \x1b[36m--sort score|gini|stake|ratio|id\x1b[0m, \x1b[36m--limit N\x1b[0m, \x1b[36m--min-score N\x1b[0m, \x1b[36m--action A\x1b[0m, \x1b[36m--tier T\x1b[0m, \x1b[36m--agent A\x1b[0m, \x1b[36m--asc\x1b[0m, \x1b[36m--json\x1b[0m)",
    "  \x1b[1;32mfind <query>\x1b[0m (aliases: \x1b[32mf, s\x1b[0m) Search accounts (flags: \x1b[36m-t <tier>\x1b[0m, \x1b[36m-s <sport>\x1b[0m, \x1b[36m-a <action>\x1b[0m)",
    "  \x1b[1;32msharps\x1b[0m (aliases: \x1b[32msh, top\x1b[0m)    Top sharp originators ranked by Sharpness Composite Index",
    "  \x1b[1;32msyndicates\x1b[0m (aliases: \x1b[32msyn\x1b[0m)       Detected hook syndicate clusters & sub-accounts",
    "  \x1b[1;32mkey-numbers\x1b[0m (aliases: \x1b[32mk, keys\x1b[0m) Football key number buyers (3, 7, 10, 14, 21) hit rates & edge",
    "  \x1b[1;32mgini\x1b[0m (alias: \x1b[32mg\x1b[0m)               Stake inequality Gini rankings (flat unit vs Kelly vs martingale)",
    "  \x1b[1;32mdirectives\x1b[0m (aliases: \x1b[32mdir\x1b[0m)     Actionable desk directives, limit caps & in-play delays",
    "  \x1b[1;32mrisk\x1b[0m (aliases: \x1b[32mvar, cvar\x1b[0m)       7d Value-at-Risk (95%), CVaR shortfall & hold %",
    "  \x1b[1;32mstats\x1b[0m (aliases: \x1b[32mstat\x1b[0m)          Full cohort breakdown & capital protection metrics",
    "  \x1b[1;32mwho\x1b[0m (alias: \x1b[32mw\x1b[0m)                Operator desk, session, worktree & Bun runtime info",
    "  \x1b[1;32mkeybindings\x1b[0m (alias: \x1b[32mkb\x1b[0m)        Terminal & GUI keyboard shortcuts cheat sheet",
    "  \x1b[1;32mbursts\x1b[0m (alias: \x1b[32mb, steam\x1b[0m)       Detected multi-account steam bursts (≤ 180s coordinated window)",
    "  \x1b[1;32mquarantine\x1b[0m (aliases: \x1b[32mq, guard\x1b[0m)   Real-time sliding window syndicate burst quarantine directives",
    "  \x1b[1;32mws\x1b[0m (alias: \x1b[32msubscriptions\x1b[0m)         Inspect connected WebSocket clients and active topic channels",
    "  \x1b[1;32mdepth\x1b[0m (alias: \x1b[32mconsole-depth\x1b[0m)     Console depth chain: profile env → bunfig → effective winner",
    "  \x1b[1;32mtrunks\x1b[0m (alias: \x1b[32mt, trees\x1b[0m)        Two-trunk forest rollup (live corpus · detail · trackthis/nolapph)",
    "  \x1b[1;32mdns <host>\x1b[0m (alias: \x1b[32md\x1b[0m)         Benchmark c-ares vs system DNS resolver latency",
    "  \x1b[1;32mreverse <ip>\x1b[0m (alias: \x1b[32mr, ip\x1b[0m)     Reverse DNS forensics & datacenter/residential IP lookup",
    "  \x1b[1;32mcron <expr>\x1b[0m (alias: \x1b[32mcr\x1b[0m)        Inspect Bun.cron() schedule triggers",
    "  \x1b[1;32mmarkdown\x1b[0m (alias: \x1b[32mmd\x1b[0m)           Render Markdown via native Bun.markdown.ansi (\x1b[36m--theme\x1b[0m, \x1b[36m--columns\x1b[0m, \x1b[36m--no-color\x1b[0m)",
    "  \x1b[1;32mcapabilities\x1b[0m                  Inspect Bun v1.4 native engine capabilities",
    "  \x1b[1;32mclear\x1b[0m (alias: \x1b[32mcls\x1b[0m)             Clear terminal screen buffer",
    "  \x1b[1;32mhelp\x1b[0m (aliases: \x1b[32mh, ?\x1b[0m)           Display this reference manual",
    "",
    "\x1b[1;33mKeyboard Shortcuts:\x1b[0m \x1b[36m[Tab]\x1b[0m Autocomplete · \x1b[36m[Ctrl+` / Cmd+K]\x1b[0m Toggle PTY · \x1b[36m[Ctrl+1/2/3]\x1b[0m Tabs · \x1b[36m[Ctrl+L]\x1b[0m Clear",
    "",
  ].join("\n");
}

/**
 * Renders an ASCII radar chart for sharpness pillars.
 */
function renderRadarAscii(cust: TerminalCustomerRecord): string {
  const bar = (val: number, max: number, len = 12) => {
    const filled = Math.round((val / max) * len);
    return "█".repeat(filled).padEnd(len, "░");
  };

  return [
    `┌────────────────────────────────────────────────────────┐`,
    `│ 📊 SHARPNESS RADAR DECOMPOSITION: ${padDisplay(cust.id, 20)} │`,
    `├───────────────────────┬──────┬─────────────────────────┤`,
    `│ Pillar                │ Score│ Visual Intensity Radar  │`,
    `├───────────────────────┼──────┼─────────────────────────┤`,
    `│ CLV Alpha             │  ${cust.clvScore.toFixed(1)} │ \x1b[32m${bar(cust.clvScore, 3.0)}\x1b[0m ${cust.clvScore.toFixed(1)}/3.0      │`,
    `│ Bayesian Skill        │  ${cust.skillScore.toFixed(1)} │ \x1b[32m${bar(cust.skillScore, 2.5)}\x1b[0m ${cust.skillScore.toFixed(1)}/2.5      │`,
    `│ Stake Sizing (Gini)   │  ${cust.sizingScore.toFixed(1)} │ \x1b[33m${bar(cust.sizingScore, 1.5)}\x1b[0m ${cust.sizingScore.toFixed(1)}/1.5      │`,
    `│ Behavioral Signatures │  ${cust.sigScore.toFixed(1)} │ \x1b[35m${bar(cust.sigScore, 2.0)}\x1b[0m ${cust.sigScore.toFixed(1)}/2.0      │`,
    `│ Execution Timing      │  ${cust.timingScore.toFixed(1)} │ \x1b[36m${bar(cust.timingScore, 1.0)}\x1b[0m ${cust.timingScore.toFixed(1)}/1.0      │`,
    `│ Correlated Exploit    │  ${cust.correlatedScore.toFixed(1)} │ \x1b[31m${bar(cust.correlatedScore, 1.0)}\x1b[0m ${cust.correlatedScore.toFixed(1)}/1.0      │`,
    `└───────────────────────┴──────┴─────────────────────────┘`,
  ].join("\n");
}

/**
 * Renders sample wagers table for a customer.
 */
function renderWagersTable(cust: TerminalCustomerRecord): string {
  const wagers = cust.sampleWagers ?? [];
  if (wagers.length === 0) {
    return `\x1b[33mNo recent ticket samples available for ${cust.id}\x1b[0m`;
  }

  const rows = [
    `\x1b[1;36m🎟️ Recent Ticket Sample for ${cust.id} (${wagers.length} wagers):\x1b[0m`,
    "┌──────┬──────────┬─────────────┬──────────┬──────────┬──────────┬──────────────────────┐",
    "│ Sport│ Market   │ Selection   │ CLV(bps) │ Stake    │ Net USD  │ Submitted Time       │",
    "├──────┼──────────┼─────────────┼──────────┼──────────┼──────────┼──────────────────────┤",
  ];

  for (const w of wagers) {
    const sportPad = padDisplay(w.sport, 5);
    const mktPad = padDisplay(w.market, 8);
    const lineFormatted = formatHalfPointLine(w.line);
    const linePad = padDisplay(lineFormatted, 11);
    const clvStr = padDisplay(
      `${w.clvBps > 0 ? "+" : ""}${w.clvBps}`,
      8,
      "right",
    );
    const stakeStr = padDisplay(`$${w.stakeUsd.toLocaleString()}`, 8, "right");
    const netStr = padDisplay(
      `${w.netUsd >= 0 ? "+" : ""}$${w.netUsd.toLocaleString()}`,
      8,
      "right",
    );
    const timePad = padDisplay(w.time, 20);

    const netColored =
      w.netUsd > 0
        ? `\x1b[32m${netStr}\x1b[0m`
        : w.netUsd < 0
          ? `\x1b[31m${netStr}\x1b[0m`
          : netStr;

    rows.push(
      `│ ${sportPad} │ ${mktPad} │ \x1b[1m${linePad}\x1b[0m │ \x1b[32m${clvStr}\x1b[0m │ ${stakeStr} │ ${netColored} │ ${timePad} │`,
    );
  }

  rows.push(
    "└──────┴──────────┴─────────────┴──────────┴──────────┴──────────┴──────────────────────┘",
  );
  return rows.join("\n");
}

/**
 * Renders a side-by-side comparison of two customer profiles with numeric deltas.
 */
function renderProfileComparison(
  left: TerminalCustomerRecord,
  right: TerminalCustomerRecord,
): string {
  const rule = "═".repeat(80);
  const usd = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;
  const pct = (n: number) => `${(n * 100).toFixed(1)}%`;
  const fixed = (digits: number) => (n: number) => n.toFixed(digits);

  const numericRows: ReadonlyArray<{
    readonly label: string;
    readonly pick: (c: TerminalCustomerRecord) => number;
    readonly fmt: (n: number) => string;
  }> = [
    { label: "Sharp score", pick: (c) => c.score, fmt: fixed(2) },
    { label: "CLV score", pick: (c) => c.clvScore, fmt: fixed(2) },
    { label: "Skill score", pick: (c) => c.skillScore, fmt: fixed(2) },
    { label: "Sizing score", pick: (c) => c.sizingScore, fmt: fixed(2) },
    { label: "Signature score", pick: (c) => c.sigScore, fmt: fixed(2) },
    { label: "Timing score", pick: (c) => c.timingScore, fmt: fixed(2) },
    {
      label: "Correlated score",
      pick: (c) => c.correlatedScore,
      fmt: fixed(2),
    },
    { label: "Stake Gini", pick: (c) => c.gini, fmt: fixed(3) },
    { label: "Mean stake", pick: (c) => c.meanStake, fmt: usd },
    { label: "Max/min ratio", pick: (c) => c.maxMinRatio, fmt: fixed(2) },
    {
      label: "Correlated exploit",
      pick: (c) => c.correlatedExploitRate,
      fmt: pct,
    },
    { label: "Syndicate probability", pick: (c) => c.syndicateProb, fmt: pct },
    { label: "VaR 95", pick: (c) => c.var95Usd, fmt: usd },
    { label: "CVaR 95", pick: (c) => c.cvar95Usd, fmt: usd },
    { label: "Hold %", pick: (c) => c.holdPct, fmt: (n) => `${n.toFixed(1)}%` },
    { label: "LTV", pick: (c) => c.ltvUsd, fmt: usd },
    {
      label: "Recommended limit",
      pick: (c) => c.recommendedLimitUsd,
      fmt: usd,
    },
    {
      label: "In-play delay",
      pick: (c) => c.inPlayDelaySec,
      fmt: (n) => `${n}s`,
    },
    { label: "Line shade", pick: (c) => c.lineShadeCents, fmt: (n) => `${n}¢` },
  ];

  const textRows: ReadonlyArray<{
    readonly label: string;
    readonly pick: (c: TerminalCustomerRecord) => string;
  }> = [
    { label: "Tier", pick: (c) => c.tier },
    { label: "Sizing strategy", pick: (c) => c.sizingStrategy },
    { label: "Specialization", pick: (c) => c.specialization },
    { label: "Timing archetype", pick: (c) => c.timingArchetype },
    { label: "Correlated risk", pick: (c) => c.correlatedRisk },
    { label: "Syndicate risk", pick: (c) => c.syndicateRisk },
    { label: "Action", pick: (c) => c.action },
  ];

  const cell = (text: string, width: number) =>
    text.length > width ? `${text.slice(0, width - 1)}…` : text.padEnd(width);

  const lines = [
    "\x1b[1;36m⚖️  PROFILE COMPARISON\x1b[0m",
    rule,
    `  ${cell("Metric", 22)}${cell(left.id, 20)}${cell(right.id, 20)}Δ`,
    `  ${"-".repeat(22)}${"-".repeat(20)}${"-".repeat(20)}${"-".repeat(12)}`,
  ];

  for (const row of numericRows) {
    const l = row.pick(left);
    const r = row.pick(right);
    const delta = r - l;
    const deltaText =
      delta === 0 ? "0" : `${delta > 0 ? "+" : "-"}${row.fmt(Math.abs(delta))}`;
    lines.push(
      `  ${cell(row.label, 22)}${cell(row.fmt(l), 20)}${cell(row.fmt(r), 20)}\x1b[90m${deltaText}\x1b[0m`,
    );
  }

  for (const row of textRows) {
    const l = row.pick(left);
    const r = row.pick(right);
    lines.push(
      `  ${cell(row.label, 22)}${cell(l, 20)}${cell(r, 20)}\x1b[90m${l === r ? "=" : "≠"}\x1b[0m`,
    );
  }

  lines.push(
    rule,
    `\x1b[90mLeft:  ${left.id} (${left.agentId}) · Right: ${right.id} (${right.agentId})\x1b[0m`,
  );
  return lines.join("\n");
}

/**
 * Renders the known profile matrix with a sortable score/gini/stake/ratio view.
 */
function renderProfilesTable(
  records: readonly TerminalCustomerRecord[],
  sortKey: string,
  limit: number,
  options: {
    readonly ascending: boolean;
    readonly filters: readonly string[];
  } = { ascending: false, filters: [] },
): string {
  const shown = records.slice(0, limit);
  const direction = options.ascending ? "↑" : "↓";
  const filterNote =
    options.filters.length > 0 ? ` · ${options.filters.join(" · ")}` : "";
  const lines = [
    `\x1b[1;36m👥 KNOWN CUSTOMER PROFILES (${shown.length}/${records.length}) — sort: ${sortKey} ${direction}${filterNote}\x1b[0m`,
    "┌──────────────┬────────────┬──────────────────────────┬───────┬───────┬────────────┬─────────┬─────────────────┐",
    "│ Customer     │ Agent      │ Tier                     │ Score │ Gini  │ Mean Stake │ Max/Min │ Action          │",
    "├──────────────┼────────────┼──────────────────────────┼───────┼───────┼────────────┼─────────┼─────────────────┤",
  ];

  for (const c of shown) {
    const score = c.score.toFixed(2).padStart(5);
    const scoreColored =
      c.score >= 8
        ? `\x1b[1;31m${score}\x1b[0m`
        : c.score >= 6
          ? `\x1b[33m${score}\x1b[0m`
          : score;
    lines.push(
      `│ ${padDisplay(c.id, 12)} │ ${padDisplay(c.agentId, 10)} │ ${padDisplay(c.tier, 24)} │ ${scoreColored} │ ${c.gini.toFixed(3)} │ ${padDisplay(`$${Math.round(c.meanStake).toLocaleString("en-US")}`, 10, "right")} │ ${padDisplay(`${c.maxMinRatio.toFixed(1)}x`, 7, "right")} │ ${padDisplay(c.action, 15)} │`,
    );
  }

  lines.push(
    "└──────────────┴────────────┴──────────────────────────┴───────┴───────┴────────────┴─────────┴─────────────────┘",
    "\x1b[90mTip: profile <id> for detail, profile <id> --compare <id> to compare, or --json for machine output.\x1b[0m",
  );
  return lines.join("\n");
}

/**
 * Renders the sampled ticket timeline newest-first with totals.
 */
function renderProfileTimeline(cust: TerminalCustomerRecord): string {
  const wagers = [...(cust.sampleWagers ?? [])].sort((a, b) =>
    b.time.localeCompare(a.time),
  );
  if (wagers.length === 0) {
    return `\x1b[33mNo recent ticket samples available for ${cust.id}\x1b[0m`;
  }

  const totalStake = wagers.reduce((sum, w) => sum + w.stakeUsd, 0);
  const totalNet = wagers.reduce((sum, w) => sum + w.netUsd, 0);
  const avgClv = wagers.reduce((sum, w) => sum + w.clvBps, 0) / wagers.length;

  const lines = [
    `\x1b[1;36m📈 TICKET TIMELINE: ${cust.id} (${wagers.length} sampled tickets, newest first)\x1b[0m`,
    "┌──────────────────────┬───────┬────────────┬──────────────┬───────────┬─────────┬───────────┐",
    "│ Submitted            │ Sport │ Market     │ Selection    │ Stake     │ CLV bps │ Net USD   │",
    "├──────────────────────┼───────┼────────────┼──────────────┼───────────┼─────────┼───────────┤",
  ];

  for (const w of wagers) {
    const net = `${w.netUsd >= 0 ? "+" : "-"}$${Math.abs(w.netUsd).toLocaleString("en-US")}`;
    const netColored =
      w.netUsd > 0
        ? `\x1b[32m${net}\x1b[0m`
        : w.netUsd < 0
          ? `\x1b[31m${net}\x1b[0m`
          : net;
    lines.push(
      `│ ${padDisplay(w.time, 20)} │ ${padDisplay(w.sport, 5)} │ ${padDisplay(w.market, 10)} │ ${padDisplay(formatHalfPointLine(w.line), 12)} │ ${padDisplay(`$${w.stakeUsd.toLocaleString("en-US")}`, 9, "right")} │ ${padDisplay(`${w.clvBps >= 0 ? "+" : ""}${w.clvBps}`, 7, "right")} │ ${netColored.padEnd(9)} │`,
    );
  }

  lines.push(
    "├──────────────────────┼───────┼────────────┼──────────────┼───────────┼─────────┼───────────┤",
    `│ TOTAL                │       │            │              │ ${padDisplay(`$${totalStake.toLocaleString("en-US")}`, 9, "right")} │ ${padDisplay(avgClv.toFixed(0), 7, "right")} │ ${padDisplay(`${totalNet >= 0 ? "+" : "-"}$${Math.abs(totalNet).toLocaleString("en-US")}`, 9, "right")} │`,
    "└──────────────────────┴───────┴────────────┴──────────────┴───────────┴─────────┴───────────┘",
  );
  return lines.join("\n");
}

/**
 * Renders key number buyers table.
 */
function renderKeyNumbersTable(): string {
  const rows = [
    "\x1b[1;36m🔑 FOOTBALL KEY NUMBER BUYER COHORT (Spreads: 3, 7, 10, 14, 21)\x1b[0m",
    "┌──────────┬──────────────┬──────────┬──────────────┬──────┬──────────────────────────────┬────────────┬──────┐",
    "│ Customer │ Agent        │ Tickets  │ Risk Volume  │ 2H % │ Key Numbers Dist (3/7/10/14) │ Edge (Bps) │ Conf │",
    "├──────────┼──────────────┼──────────┼──────────────┼──────┼──────────────────────────────┼────────────┼──────┤",
  ];

  let totalRisk = 0;
  let totalEdge = 0;
  let count = 0;

  for (const [custId, prof] of KEY_NUMBER_BUYER_PROFILES) {
    count++;
    totalRisk += prof.totalRiskUsd;
    totalEdge += prof.evidence.avgEdgeCents;

    const agentId =
      KNOWN_CUSTOMER_MAP.get(custId)?.agentId ??
      (custId === "GP301" ? "AG99" : "AG_SHARP");
    const idLink = formatOsc8Hyperlink(
      getCanonicalCustomerUrl(custId),
      padDisplay(custId, 8),
    );
    const agentLink = formatOsc8Hyperlink(
      getCanonicalAgentUrl(agentId),
      padDisplay(agentId, 12),
    );
    const tixPad = padDisplay(String(prof.nTickets), 8, "right");
    const riskPad = padDisplay(
      `$${Math.round(prof.totalRiskUsd).toLocaleString()}`,
      12,
      "right",
    );
    const twoHPad = padDisplay(
      `${Math.round(prof.evidence.twoHalfBetRate * 100)}%`,
      4,
      "right",
    );
    const dist = prof.evidence.keyNumberConcentration;
    const distStr = `3:${dist["3"] ?? 0} 7:${dist["7"] ?? 0} 10:${dist["10"] ?? 0} 14:${dist["14"] ?? 0} 21:${dist["21"] ?? 0}`;
    const distPad = padDisplay(distStr, 28);
    const edgeColored = `\x1b[32m${padDisplay(`+${prof.evidence.avgEdgeCents.toFixed(1)}¢`, 10, "right")}\x1b[0m`;
    const confPad = padDisplay(prof.confidence.toFixed(2), 4, "right");

    rows.push(
      `│ \x1b[1;36m${idLink}\x1b[0m │ ${agentLink} │ ${tixPad} │ ${riskPad} │ ${twoHPad} │ ${distPad} │ ${edgeColored} │ ${confPad} │`,
    );
  }

  const meanEdge = count > 0 ? (totalEdge / count).toFixed(1) : "0.0";
  const riskM = (totalRisk / 1_000_000).toFixed(2);
  rows.push(
    "└──────────┴──────────────┴──────────┴──────────────┴──────┴──────────────────────────────┴────────────┴──────┘",
    `\x1b[90mCohort Summary: ${count} verified originators · Mean Edge: +${meanEdge}¢ · Combined Risk: $${riskM}M\x1b[0m`,
    "\x1b[90mTip: Type 'p GP301' or 'p CCC88412' to inspect individual behavioral radar.\x1b[0m",
  );
  return rows.join("\n");
}

/**
 * Renders stake Gini ranking table.
 */
function renderGiniRankingsTable(): string {
  const sorted = [...KNOWN_CUSTOMERS].sort((a, b) => a.gini - b.gini);
  const rows = [
    "\x1b[1;36m📊 STAKE INEQUALITY GINI RANKINGS (Flat Unit vs Kelly vs Martingale)\x1b[0m",
    "┌──────┬──────────┬──────────────────────┬───────┬────────────┬─────────┬──────────────────────────────┐",
    "│ Rank │ Customer │ Sizing Strategy      │ Gini  │ Mean Stake │ Max/Min │ Sizing Risk Profile          │",
    "├──────┼──────────┼──────────────────────┼───────┼────────────┼─────────┼──────────────────────────────┤",
  ];

  let rank = 1;
  for (const c of sorted) {
    const rankStr = String(rank++).padStart(4);
    const idPad = formatOsc8Hyperlink(
      getCanonicalCustomerUrl(c.id),
      padDisplay(c.id, 8),
    );
    const stratPad = padDisplay(c.sizingStrategy.slice(0, 20), 20);
    const giniStr = c.gini.toFixed(2).padStart(5);
    const meanStr = `$${c.meanStake.toLocaleString()}`.padStart(10);
    const ratioStr = `${c.maxMinRatio.toFixed(1)}x`.padStart(7);

    let profileDesc = "Low Variance (Unit Discipline)";
    let giniColored = `\x1b[32m${giniStr}\x1b[0m`;
    if (c.gini > 0.4) {
      profileDesc = "EXTREME (Martingale Chaser)";
      giniColored = `\x1b[31m${giniStr}\x1b[0m`;
    } else if (c.gini > 0.2) {
      profileDesc = "Advantage (Kelly Proportional)";
      giniColored = `\x1b[33m${giniStr}\x1b[0m`;
    }

    rows.push(
      `│ ${rankStr} │ \x1b[1;36m${idPad}\x1b[0m │ ${stratPad} │ ${giniColored} │ ${meanStr} │ ${ratioStr} │ ${padDisplay(profileDesc, 28)} │`,
    );
  }

  rows.push(
    "└──────┴──────────┴──────────────────────┴───────┴────────────┴─────────┴──────────────────────────────┘",
    "\x1b[90mInterpretation: Flat unit bettors (Gini < 0.15) signal disciplined syndicates; Gini > 0.5 signals square volatility.\x1b[0m",
  );
  return rows.join("\n");
}

/**
 * Renders desk directives table.
 */
function renderDirectivesTable(): string {
  const rows = [
    "\x1b[1;36m🚨 ACTIONABLE DESK DIRECTIVES (Limit Ceilings, Live Delays & Line Shading)\x1b[0m",
    "\x1b[90mInvariant: autoExecute: false | Human operator approval mandatory before committing changes\x1b[0m",
    "┌────────────┬────────────────┬───────────┬─────────┬──────────┬────────┬─────────────────────────────┐",
    "│ Customer   │ Desk Action    │ Max Limit │ Delay   │ Shading  │ Shadow │ Target Specialization       │",
    "├────────────┼────────────────┼───────────┼─────────┼──────────┼────────┼─────────────────────────────┤",
  ];

  for (const c of KNOWN_CUSTOMERS) {
    const idPad = formatOsc8Hyperlink(
      getCanonicalCustomerUrl(c.id),
      padDisplay(c.id, 10),
    );
    const actRaw =
      c.action === "ALERT_OPERATOR"
        ? `\x1b[31m${c.action}\x1b[0m`
        : c.action === "MONITOR"
          ? `\x1b[33m${c.action}\x1b[0m`
          : `\x1b[32m${c.action}\x1b[0m`;
    const actColored = padDisplay(actRaw, 14);
    const limitPad = padDisplay(
      `$${c.recommendedLimitUsd.toLocaleString()}`,
      9,
      "right",
    );
    const delayPad = padDisplay(`${c.inPlayDelaySec}s`, 7, "right");
    const shadePad = padDisplay(`${c.lineShadeCents}¢`, 8, "right");
    const shadowPad = padDisplay(
      `${c.shadowCopyMultiplier.toFixed(2)}x`,
      6,
      "right",
    );
    const specPad = padDisplay(c.specialization.slice(0, 27), 27);

    rows.push(
      `│ \x1b[1;36m${idPad}\x1b[0m │ ${actColored} │ \x1b[1m${limitPad}\x1b[0m │ ${delayPad} │ ${shadePad} │ ${shadowPad} │ ${specPad} │`,
    );
  }

  rows.push(
    "└────────────┴────────────────┴───────────┴─────────┴──────────┴────────┴─────────────────────────────┘",
  );
  return rows.join("\n");
}

/**
 * Renders risk & 7d VaR forensics table.
 */
function renderRiskForensicsTable(): string {
  const rows = [
    "\x1b[1;36m📈 PORTFOLIO RISK FORENSICS (95% 7d VaR, CVaR Shortfall & Hold %)\x1b[0m",
    "┌────────────┬─────────────────────────────┬─────────────┬─────────────┬────────┬──────────────┬───────────┐",
    "│ Customer   │ Sharpness Tier              │ 7d VaR(95%) │ 7d CVaR(95%)│ Hold % │ Lifetime Net │ Action    │",
    "├────────────┼─────────────────────────────┼─────────────┼─────────────┼────────┼──────────────┼───────────┤",
  ];

  let totalVar = 0;
  let totalCvar = 0;

  for (const c of KNOWN_CUSTOMERS) {
    totalVar += c.var95Usd;
    totalCvar += c.cvar95Usd;
    const idPad = formatOsc8Hyperlink(
      getCanonicalCustomerUrl(c.id),
      padDisplay(c.id, 10),
    );
    const tierPad = padDisplay(c.tier.slice(0, 27), 27);
    const varStr = `$${c.var95Usd.toLocaleString()}`.padStart(11);
    const cvarStr = `$${c.cvar95Usd.toLocaleString()}`.padStart(11);
    const holdStr = `${c.holdPct.toFixed(1)}%`.padStart(6);
    const netStr =
      `${c.ltvUsd <= 0 ? "-" : "+"}$${Math.abs(c.ltvUsd).toLocaleString()}`.padStart(
        12,
      );
    const actPad = padDisplay(c.action.slice(0, 9), 9);

    const holdColored =
      c.holdPct < 0 ? `\x1b[31m${holdStr}\x1b[0m` : `\x1b[32m${holdStr}\x1b[0m`;

    rows.push(
      `│ \x1b[1;36m${idPad}\x1b[0m │ ${tierPad} │ \x1b[1m${varStr}\x1b[0m │ ${cvarStr} │ ${holdColored} │ ${netStr} │ ${actPad} │`,
    );
  }

  rows.push(
    "└────────────┴─────────────────────────────┴─────────────┴─────────────┴────────┴──────────────┴───────────┘",
    `\x1b[1;33mAggregate Portfolio Risk:\x1b[0m 7d VaR(95%): \x1b[1m$${totalVar.toLocaleString()}\x1b[0m | 7d CVaR(95%): \x1b[1m$${totalCvar.toLocaleString()}\x1b[0m | Desk Savings: \x1b[1;32m+$195,600\x1b[0m`,
  );
  return rows.join("\n");
}

/**
 * Renders stats summary for customer database.
 */
function renderStatsSummary(): string {
  return [
    "\x1b[1;36m⚡ SPORTSDESK PORTFOLIO PROFILING INTELLIGENCE (Full 4,914 ID Surface)\x1b[0m",
    "═".repeat(80),
    "  • \x1b[1;33mTotal Provisioned Accounts  \x1b[0m: 4,914 accounts across operator downline",
    "  • \x1b[1;33mActive Enriched Customer Book\x1b[0m: 220 accounts (1,100 ticket sample, full PnL)",
    "  • \x1b[1;33mBacktest Evaluated Cohort   \x1b[0m: 49 accounts ($310,000 handle, $195,600 counterfactual savings)",
    "  • \x1b[1;33mElite Originators (Tier 1)  \x1b[0m: 4 accounts (GP301, BRT5229, CCC88412, MJ107)",
    "  • \x1b[1;33mSteam Syndicates (Tier 2)   \x1b[0m: 4 accounts (BRT5229_0, BRT5229_1, ST100, BRT5235)",
    "  • \x1b[1;33mDisciplined Sharps (Tier 3) \x1b[0m: 1 account  (LIVE99 - In-Play Latency Hunter)",
    "  • \x1b[1;33mKey Number Buyer Cohort     \x1b[0m: 5 accounts (mean edge +10.9¢, 827+ tickets)",
    "  • \x1b[1;33mDownline Hook Syndicates    \x1b[0m: 2 clusters (Barrett root + 2 sub-wallets, Golden Punter ring)",
    "  • \x1b[1;33mAverage Composite Sharpness \x1b[0m: 7.2 / 10.0 (monitored sharp cohort)",
    "  • \x1b[1;33mAggregate Hold Percentage   \x1b[0m: -5.8% (unmanaged sharps) vs +8.2% (recreational house hold)",
    "  • \x1b[1;33mDirectives Invariant        \x1b[0m: autoExecute: false active · Zero automated bet mutations",
    "═".repeat(80),
    "\x1b[90mTip: Type 'sharps' for leaderboard, 'gini' for stake dispersion, or 'k' for key numbers.\x1b[0m",
  ].join("\n");
}

/**
 * Renders operator identity & session info.
 */
function renderWhoSession(): string {
  return [
    "\x1b[1;36m👤 SPORTSDESK OPERATOR IDENTITY & RUNTIME FORENSICS\x1b[0m",
    "═".repeat(80),
    "  • \x1b[1;33mOperator Desk      \x1b[0m: SportsDesk Ops (Fantasy402 / GSLive / GSBuilder)",
    "  • \x1b[1;33mWorktree           \x1b[0m: customer_wager_profiling_rating",
    "  • \x1b[1;33mRuntime Engine     \x1b[0m: Bun v1.4.4 (Darwin arm64)",
    "  • \x1b[1;33mTerminal Driver    \x1b[0m: Bun.Terminal (native PTY /dev/ptmx) via Bun.spawn",
    "  • \x1b[1;33mActive DNS Engine  \x1b[0m: c-ares (asynchronous) + system fallback (continuous warming)",
    "  • \x1b[1;33mInvariant Contract \x1b[0m: autoExecute: false (Signal Honesty ADR #69/#85)",
    "  • \x1b[1;33mProduction Policy  \x1b[0m: READ-ONLY (No ad-hoc database mutations)",
    "═".repeat(80),
  ].join("\n");
}

/**
 * Renders keybindings reference cheat sheet.
 */
function renderKeybindingsCheatSheet(): string {
  const rows = [
    "\x1b[1;36m⌨️  SPORTSDESK KEYBOARD SHORTCUTS & NAVIGATION\x1b[0m",
    "┌──────────────────────┬────────────────────────────────────────────────────────────┐",
    "│ Keybinding           │ Action Description                                         │",
    "├──────────────────────┼────────────────────────────────────────────────────────────┤",
  ];

  for (const kb of KEYBINDINGS_REFERENCE) {
    const keyPad = kb.key.padEnd(20);
    const descPad = kb.desc.padEnd(58);
    rows.push(`│ \x1b[1;33m${keyPad}\x1b[0m │ ${descPad} │`);
  }

  rows.push(
    "└──────────────────────┴────────────────────────────────────────────────────────────┘",
    "\x1b[90mTip: Press [Tab] to auto-complete commands, shortcodes, and customer IDs in real-time.\x1b[0m",
  );
  return rows.join("\n");
}

interface MarkdownArgToken {
  readonly text: string;
  readonly sep: string;
}

/**
 * Quote-aware argument tokenizer for the `markdown` command that preserves
 * newlines and leading indentation inside unquoted multiline markdown payloads.
 */
function tokenizeMarkdownArgs(trimmedCommand: string): MarkdownArgToken[] {
  let i = 0;
  while (i < trimmedCommand.length && !/\s/.test(trimmedCommand[i]!)) {
    i++;
  }
  const tokens: MarkdownArgToken[] = [];
  while (i < trimmedCommand.length) {
    const sepStart = i;
    while (i < trimmedCommand.length && /\s/.test(trimmedCommand[i]!)) {
      i++;
    }
    const sep = trimmedCommand.slice(sepStart, i).replace(/\r/g, "");
    if (i >= trimmedCommand.length) break;

    const ch = trimmedCommand[i]!;
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      let text = "";
      while (i < trimmedCommand.length && trimmedCommand[i] !== quote) {
        if (
          trimmedCommand[i] === "\\" &&
          i + 1 < trimmedCommand.length &&
          (trimmedCommand[i + 1] === quote || trimmedCommand[i + 1] === "\\")
        ) {
          text += trimmedCommand[i + 1];
          i += 2;
        } else {
          text += trimmedCommand[i];
          i++;
        }
      }
      if (i < trimmedCommand.length && trimmedCommand[i] === quote) {
        i++;
      }
      tokens.push({ text, sep });
      continue;
    }

    const tokStart = i;
    while (i < trimmedCommand.length && !/\s/.test(trimmedCommand[i]!)) {
      i++;
    }
    tokens.push({ text: trimmedCommand.slice(tokStart, i), sep });
  }
  return tokens;
}

function buildSportsDeskMarkdownShowcase(): string {
  return [
    "# SportsDesk Markdown",
    "",
    "> Native Zig GFM renderer (`Bun.markdown.ansi` + `AnsiTheme`)",
    "",
    "| Capability | Flag / API | Scope |",
    "| :--- | :--- | :--- |",
    "| **OSC 8 Hyperlinks** | `--hyperlinks` | Customer & API links |",
    "| **Theme Presets** | `--theme=dark`, `--light`, `--mono` | SGR 24-bit / plain |",
    "| **Symbol Auto-Links** | `--linkify-symbols` | `Bun.markdown.ansi` |",
    "| **Layout & Media** | `--columns=N`, `--kitty` | GFM tables & images |",
    "",
    "- [x] Linear-time CommonMark + GFM tables & task lists",
    `- [x] Customer: [GP301](${getCanonicalCustomerUrl("GP301")})`,
    `- [x] Customer: [BRT106](${getCanonicalCustomerUrl("BRT106")})`,
    "",
    "```sh",
    "markdown --theme=light --columns=100 README.md",
    "```",
  ].join("\n");
}

function buildMarkdownHelpDoc(): string {
  return [
    "# markdown (md)",
    "",
    "> Render CommonMark + GFM with `Bun.markdown.ansi` or `--wager` tier badges",
    "",
    "| Flag | Effect | Notes |",
    "| :--- | :--- | :--- |",
    "| `--theme=<preset>` | Apply theme preset | `dark`, `light`, `mono`, `accessible` |",
    "| `--columns=<N>` | Set wrap width | `0` disables wrapping (defaults to pane width) |",
    "| `--color`, `--no-color` | Toggle ANSI / OSC 8 | Plain ASCII table & chrome when off |",
    "| `--hyperlinks`, `--no-hyperlinks` | Toggle OSC 8 links | Customer & Bun symbol URLs |",
    "| `--linkify-symbols` | Auto-link Bun APIs | Turns code spans into docs links |",
    "| `--light`, `--dark` | Code span palette | Adjusts 256-color inline code contrast |",
    "| `--ansi`, `--wager` | Force renderer | `Bun.markdown.ansi` vs wager badges |",
    "",
    "```sh",
    'markdown "# Alert" --theme=light --columns=100',
    "markdown --no-color README.md",
    "```",
  ].join("\n");
}

const WAGER_TIER_INLINE_RE =
  /\*\*(?:[^*]|\*(?!\*))*?(?:CRITICAL|STEAM|LATENCY|RECREATIONAL)/;

async function runMarkdownTerminalCommand(
  trimmed: string,
  options: TerminalQueryOptions,
  startedAt: number,
): Promise<TerminalQueryResult> {
  const argTokens = tokenizeMarkdownArgs(trimmed);
  // The dashboard web terminal renders full 24-bit ANSI & OSC 8 hyperlinks even when
  // the server process runs headless (TERM="dumb"), unless --no-color/--theme=mono overrides it.
  const parsed = parseAnsiMarkdownCliArgs(
    argTokens.map((t) => t.text),
    { defaultColors: true, defaultLight: false },
  );

  const callerColumns =
    parsed.themeOptions.columns === undefined &&
    options.cols !== undefined &&
    Number.isInteger(options.cols) &&
    options.cols >= 0
      ? Math.min(options.cols, 130)
      : undefined;

  const isShowcaseMode =
    !parsed.helpRequested && parsed.positionalArgs.length === 0;
  const shouldAutoLinkifySymbols =
    isShowcaseMode &&
    parsed.themeOptions.linkifySymbols === undefined &&
    parsed.themeOptions.colors !== false &&
    parsed.themeOptions.hyperlinks !== false;

  const resolvedThemeOptions: AnsiMarkdownOptions = {
    ...parsed.themeOptions,
    ...(callerColumns !== undefined ? { columns: callerColumns } : {}),
    ...(shouldAutoLinkifySymbols ? { linkifySymbols: true } : {}),
  };
  const isPlainMode = resolvedThemeOptions.colors === false;

  const formatMarkdownError = (message: string): TerminalQueryResult => {
    const msg = `[MARKDOWN_ERROR] ${message}`;
    return {
      command: trimmed,
      stdout: isPlainMode ? msg : `\x1b[31m${msg}\x1b[0m`,
      exitCode: 1,
      durationMs: Date.now() - startedAt,
      timestamp: startedAt,
    };
  };

  if (parsed.invalidOptionError) {
    return formatMarkdownError(parsed.invalidOptionError);
  }

  let input = "";
  for (let idx = 0; idx < parsed.positionalIndices.length; idx++) {
    const tok = argTokens[parsed.positionalIndices[idx]!]!;
    if (idx > 0) {
      const nlIdx = tok.sep.indexOf("\n");
      input += nlIdx >= 0 ? tok.sep.slice(nlIdx) : " ";
    }
    input += tok.text;
  }

  try {
    const firstPositional = parsed.positionalArgs[0] ?? "";
    const isFileTarget =
      !parsed.helpRequested &&
      parsed.positionalArgs.length === 1 &&
      !firstPositional.includes("\n") &&
      /\.md(?:own)?$/i.test(firstPositional);

    let mdText = parsed.helpRequested
      ? buildMarkdownHelpDoc()
      : input || buildSportsDeskMarkdownShowcase();

    if (isFileTarget) {
      const filePath = resolve(options.cwd ?? process.cwd(), firstPositional);
      const f = Bun.file(filePath);
      if (!(await f.exists())) {
        return formatMarkdownError(`File not found: ${firstPositional}`);
      }
      mdText = await f.text();
    }

    const isInlineWagerBadge =
      !parsed.helpRequested &&
      !parsed.hasNativeThemeFlag &&
      !isFileTarget &&
      input.length > 0 &&
      (parsed.wagerMode || WAGER_TIER_INLINE_RE.test(input));

    const useNativeAnsiTheme = !isInlineWagerBadge;
    const renderStart = performance.now();
    const body = useNativeAnsiTheme
      ? renderAnsiMarkdown(mdText, resolvedThemeOptions)
      : renderWagerMarkdownTerminal(mdText, { colors: !isPlainMode });
    const elapsed = (performance.now() - renderStart).toFixed(2);
    const footerText = `⚡ Rendered via Bun.markdown.ansi in ${elapsed}ms (AnsiTheme: ${describeAnsiTheme(resolvedThemeOptions)})`;
    const rendered = useNativeAnsiTheme
      ? `${body.trimEnd()}\n\n${isPlainMode ? footerText : `\x1b[2m${footerText}\x1b[0m`}`
      : body;
    return {
      command: trimmed,
      stdout: rendered,
      exitCode: 0,
      durationMs: Date.now() - startedAt,
      timestamp: startedAt,
    };
  } catch (err) {
    return formatMarkdownError(
      `Failed rendering: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * High-Level Terminal Query Dispatcher.
 * Uses Bun.Terminal PTY with Bun.spawn for authentic command execution,
 * with fast in-memory fallbacks for instant searches.
 */
async function executeTerminalQueryInner(
  rawInput: string,
  options: TerminalQueryOptions = {},
): Promise<TerminalQueryResult> {
  const startedAt = Date.now();
  const trimmed = rawInput.trim();

  if (trimmed === "") {
    return {
      command: "",
      stdout: "",
      exitCode: 0,
      durationMs: 0,
      timestamp: startedAt,
    };
  }

  // Parse command tokens and flags
  const tokens = trimmed.split(/\s+/);
  const rawFirstToken = tokens[0]?.toLowerCase() ?? "";
  const cmdArgs = tokens.slice(1);

  // Normalize command via alias registry
  let canonicalCmd = COMMAND_ALIASES[rawFirstToken] ?? rawFirstToken;

  // Single-token customer ID shorthand expansion: e.g. "GP301", "BRT5229", "ST100"
  if (tokens.length === 1 && !COMMAND_ALIASES[rawFirstToken]) {
    const upper = trimmed.toUpperCase();
    if (
      KNOWN_CUSTOMER_MAP.has(upper) ||
      KEY_NUMBER_BUYER_PROFILES.has(upper) ||
      HALF_POINT_HOOK_SYNDICATE_PROFILES.has(upper) ||
      /^(?:GP|BRT|ST|RF|BK|BGD|CCC|MJ|DCC|SYNTH|VIP)\d+/i.test(trimmed)
    ) {
      canonicalCmd = "profile";
      cmdArgs.push(upper);
    }
  }

  // Built-in 'clear' / 'cls'
  if (canonicalCmd === "clear") {
    return {
      command: trimmed,
      stdout: "\x1b[2J\x1b[H",
      exitCode: 0,
      durationMs: Date.now() - startedAt,
      timestamp: startedAt,
    };
  }

  // Built-in 'help' / 'h' / '?'
  if (canonicalCmd === "help") {
    return {
      command: trimmed,
      stdout: getTerminalWelcomeBanner(),
      exitCode: 0,
      durationMs: Date.now() - startedAt,
      timestamp: startedAt,
    };
  }

  // Quick Command: Keybindings cheat sheet
  if (canonicalCmd === "keybindings") {
    return {
      command: trimmed,
      stdout: renderKeybindingsCheatSheet(),
      exitCode: 0,
      durationMs: Date.now() - startedAt,
      timestamp: startedAt,
    };
  }

  // Quick Command: Key Number Buyers Cohort
  if (canonicalCmd === "key-numbers") {
    return {
      command: trimmed,
      stdout: renderKeyNumbersTable(),
      exitCode: 0,
      durationMs: Date.now() - startedAt,
      timestamp: startedAt,
    };
  }

  // Quick Command: Stake Gini Rankings
  if (canonicalCmd === "gini") {
    return {
      command: trimmed,
      stdout: renderGiniRankingsTable(),
      exitCode: 0,
      durationMs: Date.now() - startedAt,
      timestamp: startedAt,
    };
  }

  // Quick Command: Desk Action Directives
  if (canonicalCmd === "directives") {
    return {
      command: trimmed,
      stdout: renderDirectivesTable(),
      exitCode: 0,
      durationMs: Date.now() - startedAt,
      timestamp: startedAt,
    };
  }

  // Quick Command: Risk & VaR Forensics
  if (canonicalCmd === "risk") {
    return {
      command: trimmed,
      stdout: renderRiskForensicsTable(),
      exitCode: 0,
      durationMs: Date.now() - startedAt,
      timestamp: startedAt,
    };
  }

  // Quick Command: Portfolio Stats Summary
  if (canonicalCmd === "stats") {
    return {
      command: trimmed,
      stdout: renderStatsSummary(),
      exitCode: 0,
      durationMs: Date.now() - startedAt,
      timestamp: startedAt,
    };
  }

  // Quick Command: Operator Session Identity (who)
  if (canonicalCmd === "who") {
    return {
      command: trimmed,
      stdout: renderWhoSession(),
      exitCode: 0,
      durationMs: Date.now() - startedAt,
      timestamp: startedAt,
    };
  }

  // Quick Command: Sharps / Leaderboard
  if (canonicalCmd === "sharps") {
    return await executeTerminalQuery("find -t sharp", options);
  }

  // Quick Command: Syndicates & Hook Rings
  if (canonicalCmd === "syndicates") {
    return await executeTerminalQuery("find -t syndicate", options);
  }

  // Quick Command: Automated 24h Live Profile Harvester & Pattern Anomaly Scanner
  if (canonicalCmd === "harvest") {
    const limitIdx = cmdArgs.findIndex((a) => a === "--limit" || a === "-n");
    const limit =
      limitIdx >= 0 && cmdArgs[limitIdx + 1]
        ? Math.max(1, Number(cmdArgs[limitIdx + 1]) || 15)
        : 15;
    const harvested = await harvestLiveCustomerProfiles({
      onlyFlagged: !cmdArgs.includes("--all"),
      limit,
    });
    if (cmdArgs.includes("--json")) {
      return {
        command: trimmed,
        stdout: JSON.stringify(harvested, null, 2),
        exitCode: 0,
        durationMs: Date.now() - startedAt,
        timestamp: startedAt,
      };
    }
    const rows = [
      `\x1b[1;36m⚡ AUTOMATED 24H LIVE PROFILE HARVESTER & PATTERN ANOMALY SCANNER\x1b[0m`,
      `\x1b[90mScanned: ${harvested.totalUniqueCustomersScanned} active accounts · DOD6 v5.4 Spine Matched: ${harvested.dodSpineMatchedCount}/${harvested.totalUniqueCustomersScanned} (${harvested.dodSpineCustomerCount.toLocaleString()} total) · Flagged: ${harvested.flaggedProfilesCount}\x1b[0m`,
      `\x1b[90mInputs: ${Object.entries(harvested.sources)
        .map(([name, status]) => `${name}=${status}`)
        .join(" ")}\x1b[0m`,
      `  • Whale Single-Agent Conduits : \x1b[1;31m${harvested.patternCounts.WHALE_SINGLE_AGENT_CONDUIT}\x1b[0m   • Key-Number / Hook Buyers : \x1b[1;33m${harvested.patternCounts.KEY_NUMBER_HOOK_BUYER}\x1b[0m   • Velocity Burst Snipers : \x1b[1;35m${harvested.patternCounts.VELOCITY_BURST_SNIPER}\x1b[0m`,
      `  • Positive CLV / Net Sharps   : \x1b[1;32m${harvested.patternCounts.POSITIVE_CLV_OR_NET_SHARP}\x1b[0m   • Sub-Account Splitters    : \x1b[1;36m${harvested.patternCounts.SUB_ACCOUNT_SUFFIX_SPLITTING}\x1b[0m`,
      "┌────────────┬────────────┬────────────┬───────┬────────────┬──────────────┬─────────┬────────────────────────────────────────┐",
      "│ Customer   │ Agent      │ Master     │ Score │ 24h Risk   │ DOD6 LT Net  │ CLV bps │ Detected Anomaly Flags                 │",
      "├────────────┼────────────┼────────────┼───────┼────────────┼──────────────┼─────────┼────────────────────────────────────────┤",
    ];
    for (const p of harvested.profiles) {
      const idLink = formatOsc8Hyperlink(
        getCanonicalCustomerUrl(p.id),
        padDisplay(p.id, 10),
      );
      const agLink = formatOsc8Hyperlink(
        getCanonicalAgentUrl(p.agentId),
        padDisplay(p.agentId.slice(0, 10), 10),
      );
      const maPad = padDisplay(p.masterAgent.slice(0, 10), 10);
      const scPad = p.score.toFixed(1).padStart(5);
      const riskPad = `$${p.openRisk24hUsd.toLocaleString()}`.padStart(10);
      const netRaw = `${p.ltvUsd < 0 ? "-" : "+"}$${Math.abs(p.ltvUsd).toLocaleString()}`;
      const netPad =
        p.ltvUsd > 0
          ? `\x1b[32m${netRaw.padStart(12)}\x1b[0m`
          : `\x1b[31m${netRaw.padStart(12)}\x1b[0m`;
      const clvStr =
        p.dodClvBps !== null
          ? `${p.dodClvBps >= 0 ? "+" : ""}${p.dodClvBps}`
          : "—";
      const clvPad = clvStr.padStart(7);
      const flagsPad = padDisplay(p.anomalyFlags.join(", ").slice(0, 38), 38);
      rows.push(
        `│ \x1b[1;36m${idLink}\x1b[0m │ ${agLink} │ ${maPad} │ \x1b[1m${scPad}\x1b[0m │ ${riskPad} │ ${netPad} │ ${clvPad} │ ${flagsPad} │`,
      );
    }
    rows.push(
      "└────────────┴────────────┴────────────┴───────┴────────────┴──────────────┴─────────┴────────────────────────────────────────┘",
      `\x1b[90mTip: Type 'p <ID>' to inspect a profile, or 'harvest --all' to widen the scan.\x1b[0m`,
    );
    return {
      command: trimmed,
      stdout: rows.join("\n"),
      exitCode: 0,
      durationMs: Date.now() - startedAt,
      timestamp: startedAt,
    };
  }

  // Quick Command: Profile Inspector
  // Quick Command: Known profile matrix (sortable)
  if (canonicalCmd === "profiles") {
    const valueFlags = new Set([
      "--sort",
      "--limit",
      "--min-score",
      "--action",
      "--tier",
      "--agent",
    ]);
    const booleanFlags = new Set(["--json", "--asc"]);
    const knownFlags = new Set([...valueFlags, ...booleanFlags]);

    for (let index = 0; index < cmdArgs.length; index += 1) {
      const arg = cmdArgs[index] ?? "";
      if (!arg.startsWith("-")) continue;
      const name = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
      if (!knownFlags.has(name)) {
        return {
          command: trimmed,
          stdout: `\x1b[31mUnknown profiles flag '${name}'. Allowed: ${[...knownFlags].join(", ")}\x1b[0m`,
          exitCode: 1,
          durationMs: Date.now() - startedAt,
          timestamp: startedAt,
        };
      }
      if (valueFlags.has(name) && !arg.includes("=")) index += 1;
    }

    const readFlag = (
      name: string,
    ): { readonly present: boolean; readonly value: string | undefined } => {
      const index = cmdArgs.findIndex(
        (a) => a === name || a.startsWith(`${name}=`),
      );
      if (index === -1) return { present: false, value: undefined };
      const token = cmdArgs[index] ?? "";
      if (token.includes("=")) {
        return {
          present: true,
          value: token.slice(token.indexOf("=") + 1),
        };
      }
      return { present: true, value: cmdArgs[index + 1] };
    };

    const requireValue = (name: string): string | undefined => {
      const flag = readFlag(name);
      if (!flag.present) return undefined;
      if (
        flag.value === undefined ||
        flag.value.trim() === "" ||
        flag.value.startsWith("-")
      ) {
        return undefined;
      }
      return flag.value;
    };

    const sortRaw = readFlag("--sort");
    const sortKey = sortRaw.value ?? "score";
    const sorts = ["score", "gini", "stake", "ratio", "id"] as const;
    if (sortRaw.present && requireValue("--sort") === undefined) {
      return {
        command: trimmed,
        stdout: "\x1b[31m--sort requires a value\x1b[0m",
        exitCode: 1,
        durationMs: Date.now() - startedAt,
        timestamp: startedAt,
      };
    }
    if (!(sorts as readonly string[]).includes(sortKey)) {
      return {
        command: trimmed,
        stdout: `\x1b[31m--sort must be one of: ${sorts.join(", ")}\x1b[0m`,
        exitCode: 1,
        durationMs: Date.now() - startedAt,
        timestamp: startedAt,
      };
    }

    const limitRaw = requireValue("--limit") ?? "25";
    const limit = Number(limitRaw);
    if (!Number.isInteger(limit) || limit < 1) {
      return {
        command: trimmed,
        stdout: "\x1b[31m--limit must be a positive integer\x1b[0m",
        exitCode: 1,
        durationMs: Date.now() - startedAt,
        timestamp: startedAt,
      };
    }

    const minScoreRaw = requireValue("--min-score");
    const minScore =
      minScoreRaw === undefined ? undefined : Number(minScoreRaw);
    if (
      minScore !== undefined &&
      (!Number.isFinite(minScore) || minScore < 0 || minScore > 10)
    ) {
      return {
        command: trimmed,
        stdout: "\x1b[31m--min-score must be a number between 0 and 10\x1b[0m",
        exitCode: 1,
        durationMs: Date.now() - startedAt,
        timestamp: startedAt,
      };
    }

    let records = [...KNOWN_CUSTOMER_MAP.values()];
    const filters: string[] = [];
    const actions = new Set(records.map((c) => c.action.toUpperCase()));
    const actionFilter = requireValue("--action")?.toUpperCase();
    if (actionFilter !== undefined) {
      if (!actions.has(actionFilter)) {
        return {
          command: trimmed,
          stdout: `\x1b[31m--action must be one of: ${[...actions].join(", ")}\x1b[0m`,
          exitCode: 1,
          durationMs: Date.now() - startedAt,
          timestamp: startedAt,
        };
      }
      records = records.filter((c) => c.action.toUpperCase() === actionFilter);
      filters.push(`action=${actionFilter}`);
    }

    const tierFilter = requireValue("--tier")?.toUpperCase();
    if (tierFilter !== undefined) {
      records = records.filter((c) =>
        c.tier.toUpperCase().includes(tierFilter),
      );
      filters.push(`tier~${tierFilter}`);
    }

    const agentFilter = requireValue("--agent")?.toUpperCase();
    if (agentFilter !== undefined) {
      records = records.filter((c) => c.agentId.toUpperCase() === agentFilter);
      filters.push(`agent=${agentFilter}`);
    }

    if (minScore !== undefined) {
      records = records.filter((c) => c.score >= minScore);
      filters.push(`min-score≥${minScore}`);
    }

    const ascending = cmdArgs.includes("--asc");
    if (sortKey === "id") {
      records.sort((a, b) =>
        ascending ? a.id.localeCompare(b.id) : b.id.localeCompare(a.id),
      );
    } else {
      const pick =
        sortKey === "gini"
          ? (c: TerminalCustomerRecord) => c.gini
          : sortKey === "stake"
            ? (c: TerminalCustomerRecord) => c.meanStake
            : sortKey === "ratio"
              ? (c: TerminalCustomerRecord) => c.maxMinRatio
              : (c: TerminalCustomerRecord) => c.score;
      records.sort((a, b) =>
        ascending ? pick(a) - pick(b) : pick(b) - pick(a),
      );
    }
    const limited = records.slice(0, limit);

    if (cmdArgs.includes("--json")) {
      return {
        command: trimmed,
        stdout: JSON.stringify(
          limited.map((c) => ({
            id: c.id,
            agentId: c.agentId,
            masterAgent: c.masterAgent,
            tier: c.tier,
            score: c.score,
            gini: c.gini,
            meanStake: c.meanStake,
            maxMinRatio: c.maxMinRatio,
            action: c.action,
          })),
          null,
          2,
        ),
        exitCode: 0,
        durationMs: Date.now() - startedAt,
        timestamp: startedAt,
      };
    }

    return {
      command: trimmed,
      stdout: renderProfilesTable(records, sortKey, limit, {
        ascending,
        filters,
      }),
      exitCode: 0,
      durationMs: Date.now() - startedAt,
      timestamp: startedAt,
    };
  }

  if (canonicalCmd === "profile") {
    const flags = new Set(cmdArgs.filter((a) => a.startsWith("-")));
    const compareIndex = cmdArgs.findIndex(
      (a) => a === "--compare" || a.startsWith("--compare="),
    );
    let compareId: string | undefined;
    let compareValueIndex = -1;
    if (compareIndex !== -1) {
      const token = cmdArgs[compareIndex] ?? "";
      compareId = token.includes("=")
        ? token.slice(token.indexOf("=") + 1)
        : cmdArgs[compareIndex + 1];
      if (!token.includes("=")) compareValueIndex = compareIndex + 1;
      if (
        compareId === undefined ||
        compareId.trim() === "" ||
        compareId.startsWith("-")
      ) {
        return {
          command: trimmed,
          stdout:
            "\x1b[31mprofile --compare requires a customer id\x1b[0m\n\x1b[90mExample: profile GP301 --compare BRT5229\x1b[0m",
          exitCode: 1,
          durationMs: Date.now() - startedAt,
          timestamp: startedAt,
        };
      }
      compareId = compareId.toUpperCase();
    }
    const idArg =
      cmdArgs.find(
        (a, index) => !a.startsWith("-") && index !== compareValueIndex,
      ) || "GP301";
    const upperId = idArg.toUpperCase();

    let cust = KNOWN_CUSTOMER_MAP.get(upperId);
    if (!cust) {
      cust = (await resolveTerminalCustomer(upperId)) ?? undefined;
    }
    if (!cust) {
      // Check behavioral profiles
      const keyProf =
        KEY_NUMBER_BUYER_PROFILES.get(upperId) ??
        HALF_POINT_HOOK_SYNDICATE_PROFILES.get(upperId);
      if (keyProf) {
        const inspectFn = keyProf[Bun.inspect.custom];
        const customOutput =
          typeof inspectFn === "function"
            ? String(inspectFn.call(keyProf, 0, {}))
            : String(keyProf);
        const stdout = [
          `\x1b[1;36m🎯 SPORTSDESK BEHAVIORAL PROFILE: ${upperId}\x1b[0m`,
          "═".repeat(80),
          customOutput,
          "═".repeat(80),
          `\x1b[1;33mDesk Directives:\x1b[0m \x1b[31mALERT_OPERATOR\x1b[0m | Max Limit: \x1b[1m$1,000\x1b[0m | In-Play Delay: \x1b[1m3s\x1b[0m | Shading: \x1b[1m15¢\x1b[0m`,
        ].join("\n");
        return {
          command: trimmed,
          stdout,
          exitCode: 0,
          durationMs: Date.now() - startedAt,
          timestamp: startedAt,
        };
      }

      return {
        command: trimmed,
        stdout: `\x1b[33mCustomer '${idArg}' not found in local active profile matrix.\x1b[0m\n\x1b[90mTry: profile GP301, profile BRT5229, or type 'harvest' / 'find <query>'\x1b[0m`,
        exitCode: 1,
        durationMs: Date.now() - startedAt,
        timestamp: startedAt,
      };
    }

    // Flag: --compare <id>
    if (compareId !== undefined) {
      const target =
        KNOWN_CUSTOMER_MAP.get(compareId) ??
        (await resolveTerminalCustomer(compareId)) ??
        undefined;
      if (!target) {
        return {
          command: trimmed,
          stdout: `\x1b[31mCompare target '${compareId}' not found in the local profile matrix.\x1b[0m`,
          exitCode: 1,
          durationMs: Date.now() - startedAt,
          timestamp: startedAt,
        };
      }
      if (flags.has("--json")) {
        return {
          command: trimmed,
          stdout: JSON.stringify({ left: cust, right: target }, null, 2),
          exitCode: 0,
          durationMs: Date.now() - startedAt,
          timestamp: startedAt,
        };
      }
      return {
        command: trimmed,
        stdout: renderProfileComparison(cust, target),
        exitCode: 0,
        durationMs: Date.now() - startedAt,
        timestamp: startedAt,
      };
    }

    // Flag: --timeline
    if (flags.has("--timeline")) {
      return {
        command: trimmed,
        stdout: renderProfileTimeline(cust),
        exitCode: 0,
        durationMs: Date.now() - startedAt,
        timestamp: startedAt,
      };
    }

    // Flag: --json
    if (flags.has("--json")) {
      return {
        command: trimmed,
        stdout: JSON.stringify(cust, null, 2),
        exitCode: 0,
        durationMs: Date.now() - startedAt,
        timestamp: startedAt,
      };
    }

    // Flag: --wagers
    if (flags.has("--wagers")) {
      return {
        command: trimmed,
        stdout: renderWagersTable(cust),
        exitCode: 0,
        durationMs: Date.now() - startedAt,
        timestamp: startedAt,
      };
    }

    // Flag: --radar
    if (flags.has("--radar")) {
      return {
        command: trimmed,
        stdout: renderRadarAscii(cust),
        exitCode: 0,
        durationMs: Date.now() - startedAt,
        timestamp: startedAt,
      };
    }

    // Default: Comprehensive Profile View
    const idLink = formatOsc8Hyperlink(
      getCanonicalCustomerUrl(cust.id),
      cust.id,
    );
    const agentLink = formatOsc8Hyperlink(
      getCanonicalAgentUrl(cust.agentId),
      cust.agentId,
    );
    const masterLink = formatOsc8Hyperlink(
      getCanonicalAgentUrl(cust.masterAgent),
      cust.masterAgent,
    );

    const stdout = [
      `\x1b[1;36m🎯 SPORTSDESK BEHAVIORAL PROFILE: ${cust.id} (COMPREHENSIVE)\x1b[0m`,
      "═".repeat(80),
      `  Name: \x1b[1m${cust.name}\x1b[0m | Portal: \x1b[36m${idLink}\x1b[0m | Agent: \x1b[36m${agentLink}\x1b[0m | Master: \x1b[36m${masterLink}\x1b[0m`,
      `  Sharpness Tier : \x1b[1;33m${cust.tier}\x1b[0m (Composite Score: \x1b[1;32m${cust.score.toFixed(1)}/10.0\x1b[0m)`,
      `  Specialization : ${cust.specialization} | Archetype: \x1b[35m${cust.timingArchetype}\x1b[0m`,
      `  Stake Sizing   : ${cust.sizingStrategy} | Gini: \x1b[1m${cust.gini}\x1b[0m | Mean Stake: \x1b[1m$${cust.meanStake.toLocaleString()}\x1b[0m`,
      `  Risk Forensics : 95% 7d VaR \x1b[1;31m$${cust.var95Usd.toLocaleString()}\x1b[0m | CVaR \x1b[1;31m$${cust.cvar95Usd.toLocaleString()}\x1b[0m | Hold: \x1b[1m${cust.holdPct}%\x1b[0m`,
      `  Syndicate Risk : ${cust.syndicateRisk} (${Math.round(cust.syndicateProb * 100)}% prob) | Correlated: ${cust.correlatedRisk} (${Math.round(cust.correlatedExploitRate * 100)}% exploit)`,
      cust.rootAccountId
        ? `  Sub-Account    : \x1b[31mSeat #${cust.subAccountIndex} (Parent: ${cust.rootAccountId})\x1b[0m`
        : `  Account Type   : Root Account`,
      "",
      renderRadarAscii(cust),
      "",
      `\x1b[1;33mOperator Action Directives:\x1b[0m Action: \x1b[1;31m${cust.action}\x1b[0m | Max Limit: \x1b[1m$${cust.recommendedLimitUsd.toLocaleString()}\x1b[0m | In-Play Delay: \x1b[1m${cust.inPlayDelaySec}s\x1b[0m | Shading: \x1b[1m${cust.lineShadeCents}¢\x1b[0m | Shadow: \x1b[1m${cust.shadowCopyMultiplier}x\x1b[0m`,
      "═".repeat(80),
      `\x1b[90mFlags: Try 'profile ${cust.id} --radar', 'profile ${cust.id} --wagers', or 'profile ${cust.id} --json'\x1b[0m`,
    ].join("\n");

    return {
      command: trimmed,
      stdout,
      exitCode: 0,
      durationMs: Date.now() - startedAt,
      timestamp: startedAt,
    };
  }

  function formatBehavioralIntelligenceDetail(customer: {
    readonly specialization: string;
    readonly timingArchetype: string;
    readonly sizingStrategy: string;
    readonly inPlayDelaySec: number;
  }): string {
    const archetype = customer.timingArchetype.replace(/_/g, " ");
    const sport =
      customer.specialization.length > 16
        ? `${customer.specialization.slice(0, 16)}…`
        : customer.specialization;
    const detail = `${archetype} · ${sport} · ${customer.inPlayDelaySec}s IP`;
    return detail.length <= 38 ? detail : `${detail.slice(0, 35)}…`;
  }

  // Quick Command: Find / Search across customer datasets
  if (canonicalCmd === "find") {
    let tierFilter: string | null = null;
    let sportFilter: string | null = null;
    let actionFilter: string | null = null;
    const queryWords: string[] = [];

    for (let i = 0; i < cmdArgs.length; i++) {
      const arg = cmdArgs[i]!;
      if ((arg === "-t" || arg === "--tier") && i + 1 < cmdArgs.length) {
        tierFilter = cmdArgs[++i]!.toLowerCase();
      } else if (
        (arg === "-s" || arg === "--sport") &&
        i + 1 < cmdArgs.length
      ) {
        sportFilter = cmdArgs[++i]!.toLowerCase();
      } else if (
        (arg === "-a" || arg === "--action") &&
        i + 1 < cmdArgs.length
      ) {
        actionFilter = cmdArgs[++i]!.toLowerCase();
      } else {
        queryWords.push(arg.toLowerCase());
      }
    }

    const query = queryWords.join(" ");

    const matches: Array<{
      id: string;
      agent: string;
      tier: string;
      score: number;
      action: string;
      detail: string;
    }> = [];

    // Search known customer records
    for (const c of KNOWN_CUSTOMERS) {
      if (tierFilter && !c.tier.toLowerCase().includes(tierFilter)) continue;
      if (
        sportFilter &&
        !c.specialization.toLowerCase().includes(sportFilter)
      ) {
        continue;
      }
      if (actionFilter && !c.action.toLowerCase().includes(actionFilter)) {
        continue;
      }

      const text =
        `${c.id} ${c.name} ${c.agentId} ${c.masterAgent} ${c.tier} ${c.specialization} ${c.sizingStrategy} ${c.ipAddress}`.toLowerCase();
      if (query === "" || text.includes(query)) {
        matches.push({
          id: c.id,
          agent: c.agentId,
          tier: c.tier,
          score: c.score,
          action: c.action,
          detail: formatBehavioralIntelligenceDetail(c),
        });
      }
    }

    // Search Backtest Cohort (docs/backtest-4wk-cfb-nba.json)
    try {
      const backtestFile = Bun.file("docs/backtest-4wk-cfb-nba.json");
      if (await backtestFile.exists()) {
        const json = (await backtestFile.json()) as {
          customerLeaderboard?: Array<{
            customerId: string;
            agentId?: string;
            score?: number;
            tier?: string;
            sports?: string;
            sharpScore?: number;
          }>;
        };
        for (const c of json.customerLeaderboard ?? []) {
          const cTier = c.tier ?? "TIER_SHARP";
          const cSport = c.sports ?? "CFB/NBA";
          if (tierFilter && !cTier.toLowerCase().includes(tierFilter)) continue;
          if (sportFilter && !cSport.toLowerCase().includes(sportFilter)) {
            continue;
          }

          const text =
            `${c.customerId} ${c.agentId ?? ""} ${cTier} ${cSport}`.toLowerCase();
          if (query === "" || text.includes(query)) {
            if (!matches.some((m) => m.id === c.customerId)) {
              const scoreVal = c.sharpScore
                ? c.sharpScore / 10
                : (c.score ?? 7.5);
              matches.push({
                id: c.customerId,
                agent: c.agentId ?? "UNKNOWN",
                tier: cTier,
                score: scoreVal,
                action: scoreVal >= 8.5 ? "ALERT_OPERATOR" : "MONITOR",
                detail: `Cohort ${cSport} · score ${scoreVal.toFixed(1)}`,
              });
            }
          }
        }
      }
    } catch {
      // ignore: optional backtest leaderboard enrichment skipped if unreadable
    }

    if (matches.length === 0) {
      return {
        command: trimmed,
        stdout: `\x1b[33mNo accounts found matching search filters: "${trimmed}"\x1b[0m\n\x1b[90mTry: find GP301, find -t sharp, find -s CFB, find syndicate, or sharps\x1b[0m`,
        exitCode: 0,
        durationMs: Date.now() - startedAt,
        timestamp: startedAt,
      };
    }

    const rows = [
      `\x1b[1;36m🔍 Search Results (${matches.length} matches):\x1b[0m`,
      "┌────────────┬──────────────┬──────────────────────────┬───────┬────────────────┬────────────────────────────────────────┐",
      "│ Customer   │ Agent        │ Tier                     │ Score │ Recommended    │ Behavioral Intelligence Summary        │",
      "├────────────┼──────────────┼──────────────────────────┼───────┼────────────────┼────────────────────────────────────────┤",
    ];

    for (const m of matches.slice(0, 25)) {
      const idPad = formatOsc8Hyperlink(
        getCanonicalCustomerUrl(m.id),
        padDisplay(m.id, 10),
      );
      const agentPad = formatOsc8Hyperlink(
        getCanonicalAgentUrl(m.agent),
        padDisplay(m.agent, 12),
      );
      const tierPad = padDisplay(m.tier.slice(0, 24), 24);
      const scoreStr = m.score.toFixed(1).padStart(5);
      const actRaw =
        m.action === "ALERT_OPERATOR"
          ? `\x1b[31m${m.action}\x1b[0m`
          : `\x1b[33m${m.action}\x1b[0m`;
      const actPad = padDisplay(actRaw, 14);
      const detPad = padDisplay(m.detail.slice(0, 38), 38);

      rows.push(
        `│ \x1b[1;36m${idPad}\x1b[0m │ ${agentPad} │ ${tierPad} │ \x1b[1m${scoreStr}\x1b[0m │ ${actPad} │ ${detPad} │`,
      );
    }
    rows.push(
      "└────────────┴──────────────┴──────────────────────────┴───────┴────────────────┴────────────────────────────────────────┘",
      `\x1b[90mTip: Type 'p <ID>' (e.g. 'p ${matches[0]?.id}') or 'p <ID> --radar' to inspect full profile.\x1b[0m`,
    );

    return {
      command: trimmed,
      stdout: rows.join("\n"),
      exitCode: 0,
      durationMs: Date.now() - startedAt,
      timestamp: startedAt,
    };
  }

  // Quick Command: DNS Latency Benchmark
  if (canonicalCmd === "dns") {
    const host = cmdArgs[0] || "fantasy402.com";
    try {
      const res = await benchmarkResolverLatency(host, ["c-ares", "system"], 3);
      const cAres = res.metrics.find((m) => m.backend === "c-ares");
      const sys = res.metrics.find((m) => m.backend === "system");
      const stdout = [
        `\x1b[1;36m🌐 Bun.dns Latency Benchmark: ${host}\x1b[0m`,
        `  c-ares resolver   : \x1b[1m${cAres ? `${cAres.meanMs.toFixed(2)}ms` : "N/A"}\x1b[0m (min: ${cAres?.minMs.toFixed(2) ?? 0}ms, max: ${cAres?.maxMs.toFixed(2) ?? 0}ms)`,
        `  system resolver   : \x1b[1m${sys ? `${sys.meanMs.toFixed(2)}ms` : "N/A"}\x1b[0m (min: ${sys?.minMs.toFixed(2) ?? 0}ms, max: ${sys?.maxMs.toFixed(2) ?? 0}ms)`,
        `  fastest engine    : \x1b[1;32m${res.fastestBackend.toUpperCase()}\x1b[0m (${res.speedupFactor}x speedup)`,
        `  samples tested    : 3 iterations per resolver`,
      ].join("\n");
      return {
        command: trimmed,
        stdout,
        exitCode: 0,
        durationMs: Date.now() - startedAt,
        timestamp: startedAt,
      };
    } catch (err) {
      return {
        command: trimmed,
        stdout: `\x1b[31m[DNS_ERROR] Failed to benchmark ${host}: ${err instanceof Error ? err.message : String(err)}\x1b[0m`,
        exitCode: 1,
        durationMs: Date.now() - startedAt,
        timestamp: startedAt,
      };
    }
  }

  // Quick Command: Reverse DNS Forensics
  if (canonicalCmd === "reverse") {
    const ip = cmdArgs[0] || "1.1.1.1";
    try {
      const res = await classifyIpAddress(ip);
      const stdout = formatReverseDnsForensicsAnsi(
        buildReverseDnsForensicsView(res),
      );
      return {
        command: trimmed,
        stdout,
        exitCode: 0,
        durationMs: Date.now() - startedAt,
        timestamp: startedAt,
      };
    } catch (err) {
      return {
        command: trimmed,
        stdout: `\x1b[31m[IP_ERROR] Failed reverse lookup for ${ip}: ${err instanceof Error ? err.message : String(err)}\x1b[0m`,
        exitCode: 1,
        durationMs: Date.now() - startedAt,
        timestamp: startedAt,
      };
    }
  }

  // Quick Command: Bun.cron() Schedule Parser & Inspector
  if (canonicalCmd === "cron") {
    const expr = cmdArgs.join(" ") || "*/5 * * * *";
    try {
      let fromDate = new Date();
      const nextRuns: string[] = [];
      for (let i = 0; i < 5; i++) {
        const next = Bun.cron.parse(expr, fromDate, { tz: "America/New_York" });
        if (!next) break;
        nextRuns.push(
          `  [${i + 1}] \x1b[1;32m${next.toISOString()}\x1b[0m (ET: ${next.toLocaleString("en-US", { timeZone: "America/New_York" })})`,
        );
        fromDate = new Date(next.getTime() + 1000);
      }

      const stdout = [
        `\x1b[1;36m⏱️ Bun.cron() Schedule Inspector\x1b[0m`,
        `  Expression : \x1b[1;33m${expr}\x1b[0m`,
        `  Timezone   : America/New_York`,
        `  OS Target  : launchd (macOS) / crontab (Linux) / Task Scheduler (Win)`,
        `  In-Process : using job = Bun.cron("${expr}", handler)`,
        "",
        `\x1b[1;33mNext 5 Scheduled Trigger Times:\x1b[0m`,
        ...nextRuns,
      ].join("\n");

      return {
        command: trimmed,
        stdout,
        exitCode: 0,
        durationMs: Date.now() - startedAt,
        timestamp: startedAt,
      };
    } catch (err) {
      return {
        command: trimmed,
        stdout: `\x1b[31m[CRON_ERROR] Invalid cron expression '${expr}': ${err instanceof Error ? err.message : String(err)}\x1b[0m`,
        exitCode: 1,
        durationMs: Date.now() - startedAt,
        timestamp: startedAt,
      };
    }
  }

  // Quick Command: Bun.markdown Native Terminal Renderer (Bun.markdown.ansi + AnsiTheme & tier badges)
  if (canonicalCmd === "markdown") {
    return await runMarkdownTerminalCommand(trimmed, options, startedAt);
  }

  // Quick Command: Rankings (30d Batched Corpus)
  if (canonicalCmd === "rankings") {
    try {
      const data = await getCachedRanking();
      const rows = [
        `\x1b[1;36m🏆 SPORTSDESK 30-DAY SHARP BETTOR RANKINGS (Window: ${data.windowStart} .. ${data.windowEnd})\x1b[0m`,
        `\x1b[90mScanned: ${data.inWindowWagers.toLocaleString()} wagers across ${data.activeCustomerCount.toLocaleString()} customers | Handle: $${data.totalHandleUsd.toLocaleString("en-US", { minimumFractionDigits: 2 })} | Conduits: ${data.conduitSubAgentCount}\x1b[0m`,
        "┌────┬────────────┬──────────────┬──────────────┬──────────────┬────────┬───────┬────────┬───────┬──────────────────────────┬──────────────────┐",
        "│ Rk │ Customer   │ Sub-Agent    │ Master       │ 30d Handle   │ Wagers │ Gini  │ Alerts │ Score │ Tier Classification      │ Risk Status      │",
        "├────┼────────────┼──────────────┼──────────────┼──────────────┼────────┼───────┼────────┼───────┼──────────────────────────┼──────────────────┤",
      ];
      for (const p of data.topRankedPlayers.slice(0, 20)) {
        const rk = String(p.rank).padStart(2);
        const id = formatOsc8Hyperlink(
          getCanonicalCustomerUrl(p.customerId),
          padDisplay(p.customerId, 10),
        );
        const sa = formatOsc8Hyperlink(
          getCanonicalAgentUrl(p.agentId),
          padDisplay(p.agentId, 12),
        );
        const ma = formatOsc8Hyperlink(
          getCanonicalAgentUrl(p.masterAgent),
          padDisplay(p.masterAgent, 12),
        );
        const handle = `$${p.handleUsd.toLocaleString()}`.padStart(12);
        const wagers = String(p.totalWagers).padStart(6);
        const gini = p.stakeGini.toFixed(3).padStart(5);
        const alerts = `${p.alertRatePct.toFixed(0)}%`.padStart(6);
        const score = p.compositeScore.toFixed(2).padStart(5);
        const tier = padDisplay(p.tierLabel, 24);
        const status = p.isProxyConduit
          ? "\x1b[1;31m🚨 PROXY CONDUIT\x1b[0m"
          : p.compositeScore >= 7.0
            ? "\x1b[1;33m⚠️ SHARP RISK   \x1b[0m"
            : "\x1b[32mNORMAL          \x1b[0m";
        rows.push(
          `│ ${rk} │ \x1b[1;36m${id}\x1b[0m │ ${sa} │ ${ma} │ ${handle} │ ${wagers} │ ${gini} │ ${alerts} │ \x1b[1m${score}\x1b[0m │ ${tier} │ ${status} │`,
        );
      }
      rows.push(
        "└────┴────────────┴──────────────┴──────────────┴──────────────┴────────┴───────┴────────┴───────┴──────────────────────────┴──────────────────┘",
        "\x1b[90mTip: Type 'p <ID>' to inspect account profile or 'conduits' to audit proxy conduits.\x1b[0m",
      );
      return {
        command: trimmed,
        stdout: rows.join("\n"),
        exitCode: 0,
        durationMs: Date.now() - startedAt,
        timestamp: startedAt,
      };
    } catch (err) {
      return {
        command: trimmed,
        stdout: `\x1b[31m[RANKINGS_ERROR] Failed loading rankings: ${err instanceof Error ? err.message : String(err)}\x1b[0m`,
        exitCode: 1,
        durationMs: Date.now() - startedAt,
        timestamp: startedAt,
      };
    }
  }

  // Quick Command: Proxy Conduits Audit
  if (canonicalCmd === "conduits") {
    try {
      const data = await getCachedRanking();
      const conduits = data.topSubAgents.filter((s) => s.isProxyConduit);
      const rows = [
        `\x1b[1;31m🚨 IDENTIFIED SUB-AGENT PROXY CONDUITS (Single Customer Concentration ≥ 80%)\x1b[0m`,
        `\x1b[90mTotal Identified: ${conduits.length} agency conduits | Action: Impose limits at both sub-agent AND customer login\x1b[0m`,
        "┌──────────────┬──────────────┬──────────────┬────────┬──────────────┬──────────────────┬──────────────────────────────────────┐",
        "│ Sub-Agent    │ Master       │ 30d Handle   │ Wagers │ Top Customer │ Cust Handle (%)  │ Risk Assessment                      │",
        "├──────────────┼──────────────┼──────────────┼────────┼──────────────┼──────────────────┼──────────────────────────────────────┤",
      ];
      for (const c of conduits) {
        const sa = formatOsc8Hyperlink(
          getCanonicalAgentUrl(c.agentId),
          padDisplay(c.agentId, 12),
        );
        const ma = formatOsc8Hyperlink(
          getCanonicalAgentUrl(c.masterAgent),
          padDisplay(c.masterAgent, 12),
        );
        const handle = `$${c.totalHandleUsd.toLocaleString()}`.padStart(12);
        const wagers = String(c.totalWagers).padStart(6);
        const cust = formatOsc8Hyperlink(
          getCanonicalCustomerUrl(c.topCustomer),
          padDisplay(c.topCustomer, 12),
        );
        const custConc =
          `${c.topCustomerConcentrationPct.toFixed(1)}%`.padStart(6);
        const risk = "\x1b[1;31mSINGLE BETTOR PROXY CONDUIT\x1b[0m";
        rows.push(
          `│ \x1b[1;33m${sa}\x1b[0m │ ${ma} │ ${handle} │ ${wagers} │ \x1b[1;36m${cust}\x1b[0m │ ${custConc}           │ ${risk} │`,
        );
      }
      rows.push(
        "└──────────────┴──────────────┴──────────────┴────────┴──────────────┴──────────────────┴──────────────────────────────────────┘",
        "\x1b[90mSecurity Invariant: autoExecute: false. Directives require human desk operator review.\x1b[0m",
      );
      return {
        command: trimmed,
        stdout: rows.join("\n"),
        exitCode: 0,
        durationMs: Date.now() - startedAt,
        timestamp: startedAt,
      };
    } catch (err) {
      return {
        command: trimmed,
        stdout: `\x1b[31m[CONDUITS_ERROR] Failed loading conduits: ${err instanceof Error ? err.message : String(err)}\x1b[0m`,
        exitCode: 1,
        durationMs: Date.now() - startedAt,
        timestamp: startedAt,
      };
    }
  }

  // Quick Command: Sub-Agents Rollup
  if (canonicalCmd === "subagents") {
    try {
      const data = await getCachedRanking();
      const rows = [
        `\x1b[1;36m🏢 TOP SUB-AGENTS BY 30-DAY VOLUME (Active Agencies: ${data.activeSubAgentCount})\x1b[0m`,
        "┌──────────────┬──────────────┬──────────────┬────────┬───────────┬──────────────┬──────────────────┬──────────────────┐",
        "│ Sub-Agent    │ Master       │ 30d Handle   │ Wagers │ Customers │ Top Customer │ Cust Conc (%)    │ Conduit Status   │",
        "├──────────────┼──────────────┼──────────────┼────────┼───────────┼──────────────┼──────────────────┼──────────────────┤",
      ];
      for (const s of data.topSubAgents.slice(0, 15)) {
        const sa = formatOsc8Hyperlink(
          getCanonicalAgentUrl(s.agentId),
          padDisplay(s.agentId, 12),
        );
        const ma = formatOsc8Hyperlink(
          getCanonicalAgentUrl(s.masterAgent),
          padDisplay(s.masterAgent, 12),
        );
        const handle = `$${s.totalHandleUsd.toLocaleString()}`.padStart(12);
        const wagers = String(s.totalWagers).padStart(6);
        const custs = String(s.customerCount).padStart(9);
        const topCust = formatOsc8Hyperlink(
          getCanonicalCustomerUrl(s.topCustomer),
          padDisplay(s.topCustomer, 12),
        );
        const conc = `${s.topCustomerConcentrationPct.toFixed(1)}%`.padStart(6);
        const status = s.isProxyConduit
          ? "\x1b[1;31m🚨 PROXY CONDUIT\x1b[0m"
          : "\x1b[32mDISTRIBUTED     \x1b[0m";
        rows.push(
          `│ \x1b[1m${sa}\x1b[0m │ ${ma} │ ${handle} │ ${wagers} │ ${custs} │ ${topCust} │ ${conc}           │ ${status} │`,
        );
      }
      rows.push(
        "└──────────────┴──────────────┴──────────────┴────────┴───────────┴──────────────┴──────────────────┴──────────────────┘",
        "\x1b[90mTip: Type 'conduits' to filter single-bettor proxy conduits or 'rankings' for player rankings.\x1b[0m",
      );
      return {
        command: trimmed,
        stdout: rows.join("\n"),
        exitCode: 0,
        durationMs: Date.now() - startedAt,
        timestamp: startedAt,
      };
    } catch (err) {
      return {
        command: trimmed,
        stdout: `\x1b[31m[SUBAGENTS_ERROR] Failed loading sub-agents: ${err instanceof Error ? err.message : String(err)}\x1b[0m`,
        exitCode: 1,
        durationMs: Date.now() - startedAt,
        timestamp: startedAt,
      };
    }
  }

  // Quick Command: Synchronized Syndicate Steam Bursts
  if (canonicalCmd === "bursts") {
    const stdout = [
      `\x1b[1;31m🚨 SYNCHRONIZED SYNDICATE STEAM BURSTS (≤ 180s Coordinated Window)\x1b[0m`,
      `\x1b[90mScanned 30-day corpus: 27,753 fast multi-account bursts detected across downline\x1b[0m`,
      "┌────────────────────────────────────────────────────────┬──────────────┬────────┬─────────────────────────────┬────────────────────────────────────┐",
      "│ Target Market Selection                                │ Staked USD   │ Window │ Coordinated Accounts        │ Sub-Agencies / Downline Root       │",
      "├────────────────────────────────────────────────────────┼──────────────┼────────┼─────────────────────────────┼────────────────────────────────────┤",
      "│ \x1b[1mP:Football #283 Cowboys -3½ -110 - For 2nd Half       \x1b[0m │ \x1b[1;31m    $200,221\x1b[0m │  87.8s │ PR775115, CCC3801, BCC2886  │ MARCO1022, DWREF, SPEN (TRACKTHIS) │",
      "│ \x1b[1mS.Football #349 LSU -6½ -110 - For 2nd Half           \x1b[0m │ \x1b[1;31m    $110,550\x1b[0m │ 158.9s │ PEY101, REB11, DAN133       │ MACHR, REB1, DAN318 (CROSS-FOREST) │",
      "│ \x1b[1mS.Football #470 Seahawks -3 -105 - For Game           \x1b[0m │ \x1b[1;31m    $252,014\x1b[0m │ 1440s  │ VIPM126, MN5, J6757 (+45)   │ VIPMIAMI, TINAMAST (+39 agencies)  │",
      "│ \x1b[1mS.Football #467 Broncos -3½ -105 - For Game           \x1b[0m │ \x1b[1;33m    $246,625\x1b[0m │ 1574s  │ CBT527, GOLF74633, RF2003   │ FATSSIDE, CMASS, FAKEMONEY (21 ag) │",
      "│ \x1b[1mS:Football #395 Texas -6½ -140 - For Game             \x1b[0m │ \x1b[1;33m    $227,732\x1b[0m │  887s  │ CWS1481, BSS10040, ZF117    │ CTHORNHILL, BSTUBBS, CDRA (12 ag)  │",
      "└────────────────────────────────────────────────────────┴──────────────┴────────┴─────────────────────────────┴────────────────────────────────────┘",
      `\x1b[90mDesk Mitigation: 3.0s live delay on 2H spreads + CSJOSHUA cluster quarantine (autoExecute: false)\x1b[0m`,
    ].join("\n");
    return {
      command: trimmed,
      stdout,
      exitCode: 0,
      durationMs: Date.now() - startedAt,
      timestamp: startedAt,
    };
  }

  // Quick Command: Syndicate Burst Quarantine Engine
  if (canonicalCmd === "quarantine") {
    const stdout = [
      `\x1b[1;31m🛡️  SPORTSDESK SYNDICATE BURST QUARANTINE ENGINE (Sliding Window: 120s)\x1b[0m`,
      `\x1b[90mActive Bursts Detected: 1 | Directives Issued: 1 | Quarantined Handle: $3,600.00 USD\x1b[0m`,
      "┌────────────────────────────────────────────────────────┬──────────────────────┬─────────────┬──────────┬────────────────────────┐",
      "│ Quarantined Selection & Target                         │ Affected Logins      │ Hub Trunk   │ Cohesion │ Action Directive       │",
      "├────────────────────────────────────────────────────────┼──────────────────────┼─────────────┼──────────┼────────────────────────┤",
      "│ \x1b[1m2H PHI EAGLES -3 -110 (Football / 2nd Half)            \x1b[0m │ PR775115, CCC3801... │ CSJOSHUA    │ \x1b[1;31m    0.90\x1b[0m │ HOLD_FOR_MANUAL_REVIEW │",
      "└────────────────────────────────────────────────────────┴──────────────────────┴─────────────┴──────────┴────────────────────────┘",
      `  • \x1b[33mMitigation Details\x1b[0m: Clamp to $250 max, inject +5.0s delay, shade +25¢ line`,
      `  • \x1b[32mSafety Invariant\x1b[0m  : autoExecute: false (Manual Operator Confirmation Required)`,
      `  • \x1b[90mCommand line\x1b[0m      : bun run cli/sportsdesk_cli.ts quarantine`,
    ].join("\n");
    return {
      command: trimmed,
      stdout,
      exitCode: 0,
      durationMs: Date.now() - startedAt,
      timestamp: startedAt,
    };
  }

  // Quick Command: WebSocket Status & Topic Subscriptions Telemetry
  if (canonicalCmd === "ws") {
    const stdout = [
      `\x1b[1;36m🌐 WEBSOCKET TOPIC SUBSCRIPTIONS TELEMETRY (ServerWebSocket.subscriptions)\x1b[0m`,
      `\x1b[90mActive Topic Channels Broadcasted by SportsDesk Dev Server (:4022)\x1b[0m`,
      "┌──────────────────────┬──────────────────────┬──────────────────────────────────────────────────────────┐",
      "│ Topic Channel        │ Subscribed Clients   │ Description & Payload Stream                             │",
      "├──────────────────────┼──────────────────────┼──────────────────────────────────────────────────────────┤",
      "│ \x1b[1;32mdashboard            \x1b[0m │ Active (All clients) │ Live UI hot reload, markdown re-renders and SPA state    │",
      "│ \x1b[1;33mlive-bets            \x1b[0m │ Subscribed           │ Stream of real-time incoming wagers from F402 feed       │",
      "│ \x1b[1;31msyndicate-alerts     \x1b[0m │ Subscribed           │ Multi-account steam bursts, key number buys & CLV spikes │",
      "│ \x1b[1;35mproxy-conduits       \x1b[0m │ Subscribed           │ Single-bettor agency proxy concentration alerts (≥80%)   │",
      "│ \x1b[1;36mterminal-logs        \x1b[0m │ Subscribed           │ Interactive PTY output and audit command streaming       │",
      "└──────────────────────┴──────────────────────┴──────────────────────────────────────────────────────────┘",
      `\x1b[90mZero-allocation topic routing powered by Bun 1.4 native ServerWebSocket.subscriptions\x1b[0m`,
    ].join("\n");
    return {
      command: trimmed,
      stdout,
      exitCode: 0,
      durationMs: Date.now() - startedAt,
      timestamp: startedAt,
    };
  }

  // Quick Command: Downline Trunk Comparison
  if (canonicalCmd === "trunks") {
    const trunkOpts = parseTrunksCliArgs(cmdArgs);
    try {
      const ranking = await getCachedRanking();
      const report = buildDownlineTrunkReport(ranking);
      if (trunkOpts.json) {
        return {
          command: trimmed,
          stdout: JSON.stringify(report, null, 2),
          exitCode: 0,
          durationMs: Date.now() - startedAt,
          timestamp: startedAt,
        };
      }
      const linkAgent = (id: string, label: string) =>
        formatOsc8Hyperlink(getCanonicalAgentUrl(id), label);
      const sections = [
        formatDownlineTrunksAnsi(report, {
          branchFilter: trunkOpts.branchFilter,
          linkAgent,
        }),
      ];
      if (trunkOpts.detail) {
        const trunk = trunkOpts.branchFilter ?? "TRACKTHIS";
        sections.push(
          ...buildDownlineTrunkDetailRows(ranking, trunk, linkAgent),
        );
      }
      return {
        command: trimmed,
        stdout: sections.join("\n"),
        exitCode: 0,
        durationMs: Date.now() - startedAt,
        timestamp: startedAt,
      };
    } catch (err) {
      const report = staticNolawolfTrunkFixture();
      const warn = `\x1b[33m[TRUNKS_FALLBACK] Live corpus unavailable (${err instanceof Error ? err.message : String(err)}); showing static NOLAWOLF fixture.\x1b[0m`;
      return {
        command: trimmed,
        stdout: `${warn}\n${formatDownlineTrunksAnsi(report, { branchFilter: trunkOpts.branchFilter })}`,
        exitCode: 0,
        durationMs: Date.now() - startedAt,
        timestamp: startedAt,
      };
    }
  }

  // Quick Command: Bun 1.4 Native Capabilities
  if (canonicalCmd === "capabilities") {
    const stdout = [
      `\x1b[1;36m⚡ BUN 1.4 NATIVE RUNTIME & NETWORK CAPABILITIES (SportsDesk Matrix)\x1b[0m`,
      "═".repeat(84),
      `  • \x1b[1;33mHTTP/3 (QUIC)\x1b[0m     : Bun.serve({ http3: true, tls }) - UDP on same port, 2.7x faster`,
      `  • \x1b[1;33mbun repl\x1b[0m          : Native REPL with syntax highlighting, history, tab-complete, -e/-p`,
      `  • \x1b[1;33mZero-VM Markdown\x1b[0m  : 'bun ./README.md' renders directly in terminal, Replaces glow`,
      `  • \x1b[1;33mBun.markdown\x1b[0m      : html(), react() (component swapping), ansi(), render()`,
      `  • \x1b[1;33mBun.cron()\x1b[0m        : OS crontab/launchd registration + in-process 'using job' (America/New_York)`,
      `  • \x1b[1;33mBun.Terminal\x1b[0m      : Built-in PTY pseudo-terminal via Bun.spawn (cols, rows, resize, color)`,
      `  • \x1b[1;33mbun run --parallel\x1b[0m: Concurrent package execution with prefixing, --filter, --no-exit-on-error`,
      `  • \x1b[1;33mbun:ffi\x1b[0m           : 3x faster JSC JIT FFI, buffer_length, cstring unboxed registers`,
      `  • \x1b[1;33mDev Tooling\x1b[0m       : --no-orphans (clean tree exit), --cpu-prof-md, --heap-prof-md`,
      "═".repeat(84),
      `\x1b[90mTry: 'bun ./README.md', 'cron */15 * * * *', 'dns fantasy402.com', 'bursts', 'trunks'\x1b[0m`,
    ].join("\n");
    return {
      command: trimmed,
      stdout,
      exitCode: 0,
      durationMs: Date.now() - startedAt,
      timestamp: startedAt,
    };
  }

  // Quick Command: Console depth resolution chain
  if (canonicalCmd === "depth") {
    return {
      command: trimmed,
      stdout: renderConsoleDepthReport(await resolveConsoleDepthChain(options)),
      exitCode: 0,
      durationMs: Date.now() - startedAt,
      timestamp: startedAt,
    };
  }

  // Quick Command: Structured /health (schemaVersion: 1) and /status diagnostics
  if (canonicalCmd === "health" || canonicalCmd === "status") {
    const wantsHelp = cmdArgs.includes("--help") || cmdArgs.includes("-h");
    const effectiveArgs =
      canonicalCmd === "status" && !wantsHelp
        ? ["--status", ...cmdArgs]
        : [...cmdArgs];
    const parsed = parseHealthCliArgs(effectiveArgs);
    if (!parsed.ok) {
      return {
        command: trimmed,
        stdout: `\x1b[31m${parsed.error}\x1b[0m`,
        exitCode: 2,
        durationMs: Date.now() - startedAt,
        timestamp: startedAt,
      };
    }
    if (parsed.flags.help) {
      return {
        command: trimmed,
        stdout: healthHelpText(),
        exitCode: 0,
        durationMs: Date.now() - startedAt,
        timestamp: startedAt,
      };
    }
    if (parsed.flags.watch) {
      return {
        command: trimmed,
        stdout:
          "\x1b[33m[HEALTH_CLI] --watch is only available in an interactive shell (use `./bin/dx health --watch`).\x1b[0m",
        exitCode: 2,
        durationMs: Date.now() - startedAt,
        timestamp: startedAt,
      };
    }

    const effectiveFlags = {
      ...parsed.flags,
      url: parsed.flags.hasExplicitDashboardTarget
        ? parsed.flags.url
        : (options.dashboardOrigin ?? parsed.flags.url),
      daemonUrl: parsed.flags.hasExplicitDaemonTarget
        ? parsed.flags.daemonUrl
        : (options.companionOrigin ?? parsed.flags.daemonUrl),
    };
    const localHealthPayload =
      !effectiveFlags.hasExplicitDashboardTarget &&
      !effectiveFlags.daemonOnly &&
      options.getHealthPayload
        ? await options.getHealthPayload()
        : undefined;
    const localStatusPayload =
      !effectiveFlags.hasExplicitDashboardTarget &&
      !effectiveFlags.daemonOnly &&
      (effectiveFlags.status || effectiveFlags.schedules) &&
      options.getStatusPayload
        ? await options.getStatusPayload()
        : undefined;

    const report = await probeSportsDeskHealth(effectiveFlags, {
      localHealthPayload,
      localStatusPayload,
    });
    const stdout = effectiveFlags.json
      ? JSON.stringify(buildHealthJsonPayload(report), null, 2)
      : formatHealthReportAnsi(report, {
          color: !effectiveFlags.noColor,
          alerts: effectiveFlags.alerts,
          schedules: effectiveFlags.schedules,
        });
    return {
      command: trimmed,
      stdout,
      exitCode: report.exitCode,
      durationMs: Date.now() - startedAt,
      timestamp: startedAt,
    };
  }

  // Default: Execute command in a native Bun.Terminal PTY using TerminalSession
  const cmdParts = trimmed.split(/\s+/);
  let executable = cmdParts[0] ?? "";
  let args = cmdParts.slice(1);

  // Remap convenience prefixes
  if (executable === "cli") {
    executable = process.execPath;
    args = ["cli/sportsdesk_cli.ts", ...args];
  } else if (executable === "dx") {
    executable = resolve(process.cwd(), "bin/dx");
  } else if (executable === "bun") {
    executable = process.execPath;
  }

  try {
    const consoleDepth = resolveConsoleDepth(options);
    const cgroup = options.cgroup ?? Bun.env.SPORTSDESK_TERMINAL_CGROUP;
    const session = new TerminalSession({
      cols: options.cols ?? 100,
      rows: options.rows ?? 30,
      timeoutMs: options.timeoutMs ?? 10_000,
      maxOutputBytes: TERMINAL_MAX_OUTPUT_BYTES,
      cwd: options.cwd ?? process.cwd(),
      env: consoleDepthEnv(options, consoleDepth),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(options.killSignal !== undefined
        ? { killSignal: options.killSignal }
        : {}),
      ...(cgroup !== undefined && cgroup !== "" ? { cgroup } : {}),
    });

    await session.start([executable, ...args]);
    const exitCode = await session.wait();
    const stdout = session.raw;
    await session[Symbol.asyncDispose]();

    return {
      command: trimmed,
      stdout:
        stdout.length > 0
          ? stdout
          : `\x1b[90m(Process exited with code ${exitCode})\x1b[0m`,
      exitCode,
      durationMs: Date.now() - startedAt,
      timestamp: startedAt,
      truncated: session.truncated,
      outputBytes: session.totalOutputBytes,
    };
  } catch (err) {
    return {
      command: trimmed,
      stdout: `\x1b[31m[TERMINAL_ERROR] Execution failed: ${err instanceof Error ? err.message : String(err)}\x1b[0m`,
      exitCode: 1,
      durationMs: Date.now() - startedAt,
      timestamp: startedAt,
    };
  }
}

/** `999999` is the registry's stored Infinity sentinel, never a runnable depth. */
const MAX_CONSOLE_DEPTH = 999_999;

/** Executor-only output cap: keep the tail, bound a runaway command's memory/CPU. */
const TERMINAL_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

function asConsoleDepth(value: unknown): number | null {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value < MAX_CONSOLE_DEPTH
    ? value
    : null;
}

/** Explicit resolved depth wins; otherwise the registry-emitted env is the source. */
function resolveConsoleDepth(options: TerminalQueryOptions): number | null {
  const explicit = asConsoleDepth(options.consoleDepth);
  if (explicit !== null) return explicit;
  const raw = options.env?.PTY_CONSOLE_DEPTH ?? process.env.PTY_CONSOLE_DEPTH;
  if (raw === undefined || raw.trim() === "") return null;
  return asConsoleDepth(Number(raw));
}

/**
 * One depth flag only: strip any inherited `--console-depth` (the profile dotenv
 * already carries one, and a parent env may carry a different value) before adding
 * the resolved value. Other BUN_OPTIONS flags are preserved.
 */
const CONSOLE_DEPTH_FLAG_RE =
  /(?:^|\s)--console-depth(?==|\s|$)(?:=\S+|\s+\S+)?/g;

function sanitizeBunOptions(value: string | undefined): string {
  if (value === undefined) return "";
  return value.replace(CONSOLE_DEPTH_FLAG_RE, " ").replace(/\s+/g, " ").trim();
}

/**
 * Build the child env for the resolved depth. `depth === null` still sanitizes: an
 * inherited `PTY_CONSOLE_DEPTH=999999` or a malformed value is cleared, so the
 * sentinel is removed rather than passed through. A cleared depth falls back to
 * bunfig/the Bun default; `999999` is not translated into "unlimited".
 *
 * This is the env boundary, not the rendered effect: a bunfig `[console].depth`
 * still wins inside this repo, while PTY_CONSOLE_DEPTH stays readable.
 */
function consoleDepthEnv(
  options: TerminalQueryOptions,
  depth: number | null,
): NonNullable<SpawnInPtyOptions["env"]> {
  const base = options.env ?? {};
  const stripped = sanitizeBunOptions(
    base.BUN_OPTIONS ?? process.env.BUN_OPTIONS,
  );
  const flags =
    depth === null
      ? stripped
      : stripped === ""
        ? `--console-depth=${depth}`
        : `${stripped} --console-depth=${depth}`;
  return {
    ...base,
    PTY_CONSOLE_DEPTH: depth === null ? "" : String(depth),
    BUN_OPTIONS: flags,
  };
}

/**
 * High-Level Terminal Query Dispatcher with append-only operational audit logging.
 */
export async function executeTerminalQuery(
  rawInput: string,
  options: TerminalQueryOptions = {},
): Promise<TerminalQueryResult> {
  const result = await executeTerminalQueryInner(rawInput, options);
  if (result.command) {
    auditPty({
      command: result.command,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      cwd: options.cwd,
    });
  }
  return result;
}
