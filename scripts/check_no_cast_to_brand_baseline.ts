#!/usr/bin/env bun
/**
 * @file scripts/check_no_cast_to_brand_baseline.ts
 * @description Per-file baseline ratchet for `bun/no-cast-to-brand`.
 *
 * Fails when any file exceeds its recorded baseline count (or a new file introduces
 * unchecked casts to a branded type outside its declaring module).
 * Passing `--update` rewrites `config/no-cast-to-brand-baseline.json`.
 */

import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";
import { resolveNativeBunLintBin } from "./lint_native.ts";

export const DEFAULT_BASELINE_REL = "config/no-cast-to-brand-baseline.json";

export interface BrandedTypeEntry {
  readonly module: string;
  readonly type: string;
}

/**
 * First-party branded types tracked by `bun/no-cast-to-brand`.
 * Each `module` matches the end of the declaring file path without extension.
 */
export const BRANDED_TYPES: readonly BrandedTypeEntry[] = [
  // lib/brand.ts
  ...[
    "Sha256Hex",
    "IsoTime",
    "SqlTableName",
    "SqlColumnName",
    "SqlIndexName",
    "SqlDomain",
    "JsonText",
    "ContractPriceCents",
    "ContractCount",
  ].map((type) => ({ module: "lib/brand", type })),
  // design/domain-branded-types.ts
  ...[
    "Cents",
    "Dollars",
    "CustomerIdentifier",
    "CustomerId",
    "PaddedCustomerId",
    "AgentIdentifier",
    "AgentId",
    "TicketIdentifier",
    "TicketId",
    "BetGroupIdentifier",
    "BetGroupId",
    "EpochSec",
    "EpochMs",
    "ColorHexInt",
    "ParlayLegCount",
    "RotationNumber",
    "AmericanOdds",
    "HalfPointLine",
    "SharpScore",
    "BasisPoints",
    "SettledCents",
    "LifetimeCents",
    "LineHundredths",
    "EpochDays",
    "DurationMilliseconds",
    "BitSet32",
    "TransportBridgeBitMask32",
    "BridgeChannelPackedWord32",
    "CustomerPackedHandle32",
    "CustomerPackedHandle64",
    "CustomerPackedKey64",
    "ComboPackedKey15",
    "ChannelPackedHandle32",
    "IsoDateTimeUtc",
    "Sha256Hex",
  ].map((type) => ({ module: "design/domain-branded-types", type })),
  // lib/live_bets.ts
  ...["AgentKey", "TicketKey", "CustomerKey"].map((type) => ({
    module: "lib/live_bets",
    type,
  })),
  // Side-brand modules backed by lib/brand.ts
  { module: "lib/audit_run_id", type: "AuditRunId" },
  { module: "lib/token_automation", type: "ProfileId" },
  ...["Millis", "Bytes", "Seconds", "Count"].map((type) => ({
    module: "lib/units",
    type,
  })),
  ...[
    "FileURL",
    "SqliteURL",
    "HttpsURL",
    "HttpsURLAt",
    "DatabaseURL",
    "ManifestURL",
  ].map((type) => ({ module: "lib/urls", type })),
  // Domain-specific branded modules
  { module: "lib/combo_identity", type: "LineHundredths" },
  ...["WagerSpreadColumn", "WagerTotalColumn", "WagerOddsColumn"].map(
    (type) => ({ module: "lib/wager_soa", type }),
  ),
  ...["MarkdownText", "RenderedHtml"].map((type) => ({
    module: "lib/markdown_react_ssr",
    type,
  })),
  ...[
    "TicketStakeCents",
    "ToWinCents",
    "ActionCents",
    "PlayerNetCents",
    "BookProfitCents",
  ].map((type) => ({ module: "lib/plive_report_semantics", type })),
  { module: "lib/fantasy402_hierarchy_cold_ingest", type: "AgentRowIdx15" },
  { module: "services/live_bets_typed_server", type: "WagerNumber64" },
];

export interface NoCastToBrandBaseline {
  readonly schemaVersion: 1;
  readonly rule: "bun/no-cast-to-brand";
  readonly total: number;
  readonly nonTestTotal: number;
  readonly counts: Readonly<Record<string, number>>;
}

export interface RatchetGrowth {
  readonly file: string;
  readonly baseline: number;
  readonly actual: number;
}

export interface RatchetShrink {
  readonly file: string;
  readonly baseline: number;
  readonly actual: number;
}

export interface RatchetComparison {
  readonly ok: boolean;
  readonly baselineTotal: number;
  readonly actualTotal: number;
  readonly growths: readonly RatchetGrowth[];
  readonly shrinks: readonly RatchetShrink[];
}

const DIAGNOSTIC_RE =
  /^(.+?):\d+:\d+:\s+(?:error|warning)\s+bun\(no-cast-to-brand\):/;

export function isTestLikePath(filePath: string): boolean {
  const normalized = filePath.replaceAll("\\", "/");
  return (
    normalized.startsWith("tests/") ||
    normalized.includes(".test.") ||
    normalized.includes(".spec.")
  );
}

export function parseNoCastToBrandOutput(
  output: string,
): Record<string, number> {
  const counts = new Map<string, number>();
  for (const rawLine of output.split(/\r?\n/)) {
    const match = DIAGNOSTIC_RE.exec(rawLine.trim());
    if (!match) continue;
    const rel = match[1]!.replaceAll("\\", "/").replace(/^\.\//, "");
    counts.set(rel, (counts.get(rel) ?? 0) + 1);
  }
  const sorted: Record<string, number> = {};
  for (const key of [...counts.keys()].sort()) {
    sorted[key] = counts.get(key)!;
  }
  return sorted;
}

export function buildBaselineDocument(
  counts: Readonly<Record<string, number>>,
): NoCastToBrandBaseline {
  const sortedCounts: Record<string, number> = {};
  let total = 0;
  let nonTestTotal = 0;
  for (const key of Object.keys(counts).sort()) {
    const count = counts[key]!;
    if (count <= 0) continue;
    sortedCounts[key] = count;
    total += count;
    if (!isTestLikePath(key)) nonTestTotal += count;
  }
  return {
    schemaVersion: 1,
    rule: "bun/no-cast-to-brand",
    total,
    nonTestTotal,
    counts: sortedCounts,
  };
}

export function compareNoCastToBrandBaseline(
  baseline: NoCastToBrandBaseline,
  actualCounts: Readonly<Record<string, number>>,
): RatchetComparison {
  const files = new Set([
    ...Object.keys(baseline.counts),
    ...Object.keys(actualCounts),
  ]);
  const growths: RatchetGrowth[] = [];
  const shrinks: RatchetShrink[] = [];
  let actualTotal = 0;

  for (const file of [...files].sort()) {
    const base = baseline.counts[file] ?? 0;
    const actual = actualCounts[file] ?? 0;
    actualTotal += actual;
    if (actual > base) {
      growths.push({ file, baseline: base, actual });
    } else if (actual < base) {
      shrinks.push({ file, baseline: base, actual });
    }
  }

  return {
    ok: growths.length === 0 && actualTotal <= baseline.total,
    baselineTotal: baseline.total,
    actualTotal,
    growths,
    shrinks,
  };
}

function collectCurrentCounts(root: string): Record<string, number> {
  const bin = resolveNativeBunLintBin();
  if (bin === null) {
    console.error(
      `lint:no-cast-to-brand:baseline unavailable on Bun ${Bun.version} (requires native bun lint binary or BUN_LINT_BIN).`,
    );
    process.exit(2);
  }

  const tmpConfig = join(
    tmpdir(),
    `sportsdesk-no-cast-to-brand-${process.pid}-${Date.now()}.json`,
  );
  const configDoc = {
    categories: {
      correctness: "off",
      suspicious: "off",
      pedantic: "off",
      perf: "off",
      style: "off",
      restriction: "off",
      nursery: "off",
    },
    rules: {
      "bun/no-cast-to-brand": ["error", { branded: BRANDED_TYPES }],
    },
  };

  try {
    writeFileSync(tmpConfig, `${JSON.stringify(configDoc, null, 2)}\n`, "utf8");
    const result = spawnSyncBounded(
      [
        bin,
        "lint",
        "--no-script",
        "-c",
        tmpConfig,
        "--ignore-pattern",
        "node_modules/**",
        "--ignore-pattern",
        "dist/**",
        "--ignore-pattern",
        "scratch/**",
        "--ignore-pattern",
        "data/**",
        "--ignore-pattern",
        "packages/nsh-desk/**",
        "--ignore-pattern",
        "verification/**",
      ],
      {
        cwd: root,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: 120_000,
      },
    );
    const stdout = new TextDecoder().decode(result.stdout);
    const stderr = new TextDecoder().decode(result.stderr);
    const combined = `${stdout}\n${stderr}`;
    if (result.exitCode !== 0 && result.exitCode !== 1) {
      console.error(combined.trim());
      process.exit(2);
    }
    return parseNoCastToBrandOutput(combined);
  } finally {
    rmSync(tmpConfig, { force: true });
  }
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, "..");
  const baselinePath = join(root, DEFAULT_BASELINE_REL);
  const update = Bun.argv.includes("--update");
  const actualCounts = collectCurrentCounts(root);

  if (update) {
    const doc = buildBaselineDocument(actualCounts);
    writeFileSync(baselinePath, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
    console.log(
      `Updated ${DEFAULT_BASELINE_REL}: ${doc.total} total (${doc.nonTestTotal} non-test) across ${Object.keys(doc.counts).length} file(s).`,
    );
    process.exit(0);
  }

  if (!existsSync(baselinePath)) {
    console.error(
      `Missing baseline ${DEFAULT_BASELINE_REL}; run \`bun run scripts/check_no_cast_to_brand_baseline.ts --update\`.`,
    );
    process.exit(1);
  }

  const baseline = JSON.parse(
    readFileSync(baselinePath, "utf8"),
  ) as NoCastToBrandBaseline;
  const cmp = compareNoCastToBrandBaseline(baseline, actualCounts);

  if (!cmp.ok) {
    console.error(
      `lint:no-cast-to-brand:baseline FAILED (${cmp.actualTotal} vs baseline ${cmp.baselineTotal}):`,
    );
    for (const g of cmp.growths) {
      console.error(
        `  + ${g.file}: ${g.actual} (baseline ${g.baseline}, +${g.actual - g.baseline})`,
      );
    }
    console.error(
      "Use the declaring module's validated constructor/guard instead of casting to a branded type.",
    );
    process.exit(1);
  }

  console.log(
    `lint:no-cast-to-brand:baseline OK (${cmp.actualTotal}/${cmp.baselineTotal} across ${Object.keys(actualCounts).length} file(s))`,
  );
  if (cmp.shrinks.length > 0) {
    console.log(
      `  ${cmp.shrinks.length} file(s) shrank below baseline — run \`bun run scripts/check_no_cast_to_brand_baseline.ts --update\` to tighten.`,
    );
  }
}
