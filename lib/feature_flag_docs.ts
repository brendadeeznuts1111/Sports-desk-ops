/**
 * @file lib/feature_flag_docs.ts
 * @description Shared render/validation helpers for the generated FLAGS block in types/README.md.
 * The generator and the scoped `check:features` gate both use these so table shape and parsing
 * cannot drift apart.
 */

import { BUILD_FEATURES, DESCRIPTIONS, FEATURES } from "../types/features.ts";

export const FEATURE_FLAGS_START = "<!-- FLAGS:START -->";
export const FEATURE_FLAGS_END = "<!-- FLAGS:END -->";

export interface FeatureFlagDocRow {
  readonly flag: string;
  readonly purpose: string;
}

/** Render the table between the README FLAGS markers (before bun fmt aligns the columns). */
export function renderFeatureFlagTable(
  features: readonly string[] = FEATURES,
  descriptions: Readonly<Record<string, string>> = DESCRIPTIONS,
): string {
  return [
    "| Flag | Purpose |",
    "| :--- | :--- |",
    ...features.map((flag) => `| \`${flag}\` | ${descriptions[flag] ?? ""} |`),
  ].join("\n");
}

/** Parse table body rows (header and separator skipped) from a FLAGS block. */
export function parseFeatureFlagRows(block: string): FeatureFlagDocRow[] {
  return block
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("|"))
    .slice(2)
    .map((line) => {
      const cells = line
        .replace(/^\|/, "")
        .replace(/\|$/, "")
        .split("|")
        .map((cell) => cell.trim().replace(/^`|`$/g, ""));
      return { flag: cells[0] ?? "", purpose: cells[1] ?? "" };
    });
}

/** Return human-readable drift errors; empty array means the README FLAGS block is in sync. */
export function checkFeatureFlagsBlock(
  readme: string,
  features: readonly string[] = FEATURES,
  descriptions: Readonly<Record<string, string>> = DESCRIPTIONS,
): string[] {
  const errors: string[] = [];
  const start = readme.indexOf(FEATURE_FLAGS_START);
  const end = readme.indexOf(FEATURE_FLAGS_END);
  if (start === -1 || end === -1 || end < start) {
    return ["missing or misordered FLAGS markers in types/README.md"];
  }
  const block = readme.slice(start + FEATURE_FLAGS_START.length, end);
  const rows = parseFeatureFlagRows(block);
  const known = new Set(features);
  const byFlag = new Map(rows.map((row) => [row.flag, row.purpose]));
  for (const flag of features) {
    if (!byFlag.has(flag)) errors.push(`missing flag ${flag}`);
    else if (byFlag.get(flag) !== descriptions[flag]) {
      errors.push(
        `description drift for ${flag}: expected ${JSON.stringify(descriptions[flag])}; got ${JSON.stringify(byFlag.get(flag))}`,
      );
    }
  }
  for (const row of rows) {
    if (!known.has(row.flag))
      errors.push(`unexpected flag row ${JSON.stringify(row.flag)}`);
  }
  if (rows.length !== features.length) {
    errors.push(`expected ${features.length} flag rows; found ${rows.length}`);
  }
  return errors;
}

/** Return errors for the generated `sportsdesk-ssot-config` script block in the example dashboard. */
export function checkFeatureFlagDashboard(
  html: string,
  features: readonly string[] = FEATURES,
  buildFeatures: Readonly<Record<string, readonly string[]>> = BUILD_FEATURES,
  descriptions: Readonly<Record<string, string>> = DESCRIPTIONS,
): string[] {
  const match = /<script id="sportsdesk-ssot-config">([\s\S]*?)<\/script>/.exec(
    html,
  );
  if (match === null || match[1] === undefined) {
    return ["missing sportsdesk-ssot-config script block"];
  }
  const block = match[1];
  const errors: string[] = [];
  const valueFor = (name: string): unknown => {
    const pattern = new RegExp(
      "window\\." + name + "\\s*=\\s*([\\s\\S]*?);\\s*(?:window\\.|$)",
    );
    const found = pattern.exec(block);
    if (found === null || found[1] === undefined) {
      errors.push(`missing ${name} assignment in sportsdesk-ssot-config`);
      return undefined;
    }
    try {
      // The generated block is a JS object literal; YAML flow syntax parses it without eval.
      return Bun.YAML.parse(found[1].trim());
    } catch (error) {
      errors.push(
        `${name} is not parseable: ${error instanceof Error ? error.message : String(error)}`,
      );
      return undefined;
    }
  };
  const expected: Record<string, unknown> = {
    CANONICAL_FEATURES: features,
    CANONICAL_BUILD_FEATURES: buildFeatures,
    CANONICAL_DESCRIPTIONS: descriptions,
  };
  for (const [name, wanted] of Object.entries(expected)) {
    const actual = valueFor(name);
    if (
      actual !== undefined &&
      JSON.stringify(actual) !== JSON.stringify(wanted)
    ) {
      errors.push(`${name} out of sync with feature SSOT`);
    }
  }
  return errors;
}

export const FEATURE_TARGETS_START = "<!-- TARGETS:START -->";
export const FEATURE_TARGETS_END = "<!-- TARGETS:END -->";

/** Render the generated target matrix for examples/feature_flags/README.md. */
export function renderFeatureTargetsBlock(
  buildFeatures: Readonly<Record<string, readonly string[]>> = BUILD_FEATURES,
): string {
  const rows = Object.entries(buildFeatures)
    .map(
      ([target, flags]) =>
        `- \`${target}\`: \`[${flags.map((flag) => `"${flag}"`).join(", ")}]\``,
    )
    .join("\n");
  return `\n${rows}\n`;
}

/** Return drift errors for the generated BUILD_FEATURES target matrix block. */
export function checkFeatureTargetsBlock(
  readme: string,
  buildFeatures: Readonly<Record<string, readonly string[]>> = BUILD_FEATURES,
): string[] {
  const start = readme.indexOf(FEATURE_TARGETS_START);
  const end = readme.indexOf(FEATURE_TARGETS_END);
  if (start === -1 || end === -1 || end < start) {
    return [
      "missing or misordered TARGETS markers in examples/feature_flags/README.md",
    ];
  }
  const block = readme.slice(start + FEATURE_TARGETS_START.length, end);
  const errors: string[] = [];
  const parsed: Record<string, string[]> = {};
  for (const line of block
    .split("\n")
    .map((entry) => entry.trim())
    .filter(Boolean)) {
    const match = /^- `([^`]+)`: `(.+)`$/.exec(line);
    if (match === null || match[1] === undefined || match[2] === undefined) {
      errors.push(`unparseable target row ${JSON.stringify(line)}`);
      continue;
    }
    try {
      const flags: unknown = JSON.parse(match[2]);
      if (
        !Array.isArray(flags) ||
        flags.some((flag) => typeof flag !== "string")
      ) {
        errors.push(`invalid flags for target ${match[1]}`);
        continue;
      }
      parsed[match[1]] = flags as string[];
    } catch {
      errors.push(`unparseable flags for target ${match[1]}`);
    }
  }
  for (const [target, expected] of Object.entries(buildFeatures)) {
    if (!(target in parsed)) errors.push(`missing target ${target}`);
    else if (JSON.stringify(parsed[target]) !== JSON.stringify(expected)) {
      errors.push(`target ${target} flags out of sync with BUILD_FEATURES`);
    }
  }
  for (const target of Object.keys(parsed)) {
    if (!(target in buildFeatures)) errors.push(`unexpected target ${target}`);
  }
  return errors;
}
