/**
 * @file scripts/render_oxlint_portable.ts
 * @description Derives `config/oxlintrc.oxlint.json` from `config/oxlintrc.json` by removing the
 * Bun-lint-only rules (`bun/*`, `bun:test/*`), so stock oxlint 1.87 can run the same policy. The
 * canonical config stays the Bun canary config used by `bunfig.toml` `[lint].config`; this file is
 * the portable projection and is checked for staleness by tests/oxlint_config_portability.test.ts.
 *
 * Usage: `bun scripts/render_oxlint_portable.ts` (check) or `--write` (regenerate).
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

export const CANONICAL_CONFIG_REL = "config/oxlintrc.json";
export const PORTABLE_CONFIG_REL = "config/oxlintrc.oxlint.json";

const BUN_LINT_RULE_PREFIXES = ["bun/", "bun:test/"] as const;

export type OxlintConfig = Record<string, unknown> & {
  readonly rules?: Readonly<Record<string, unknown>>;
};

function isBunLintRule(rule: string): boolean {
  return BUN_LINT_RULE_PREFIXES.some((prefix) => rule.startsWith(prefix));
}

/** Drop the rules stock oxlint does not know; everything else is shared verbatim. */
export function renderPortableOxlintConfig(
  canonical: OxlintConfig,
): OxlintConfig {
  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(canonical)) {
    if (key !== "rules") rest[key] = value;
  }
  const portableRules: Record<string, unknown> = {};
  for (const [rule, severity] of Object.entries(canonical.rules ?? {})) {
    if (!isBunLintRule(rule)) portableRules[rule] = severity;
  }
  return { ...rest, rules: portableRules };
}

function readCanonicalConfig(root = process.cwd()): OxlintConfig {
  return JSON.parse(
    readFileSync(resolve(root, CANONICAL_CONFIG_REL), "utf8"),
  ) as OxlintConfig;
}

function renderPortableText(root = process.cwd()): string {
  return `${JSON.stringify(renderPortableOxlintConfig(readCanonicalConfig(root)), null, 2)}\n`;
}

function portableRuleCount(root: string): number {
  return Object.keys(
    renderPortableOxlintConfig(readCanonicalConfig(root)).rules ?? {},
  ).length;
}

function main(): void {
  const root = process.cwd();
  const expected = renderPortableText(root);
  const portablePath = resolve(root, PORTABLE_CONFIG_REL);

  if (Bun.argv.includes("--write")) {
    writeFileSync(portablePath, expected);
    console.log(
      `lint:portable: wrote ${PORTABLE_CONFIG_REL} (${String(portableRuleCount(root))} oxlint rules)`,
    );
    return;
  }

  if (!existsSync(portablePath)) {
    console.error(
      `lint:portable: missing ${PORTABLE_CONFIG_REL}; run \`bun run lint:portable:write\``,
    );
    process.exit(1);
  }
  const actual = JSON.parse(readFileSync(portablePath, "utf8")) as unknown;
  const wanted = JSON.parse(expected) as unknown;
  if (JSON.stringify(actual) !== JSON.stringify(wanted)) {
    console.error(
      `lint:portable: ${PORTABLE_CONFIG_REL} is stale; run \`bun run lint:portable:write\``,
    );
    process.exit(1);
  }
  console.log(
    `lint:portable: ok (${String(portableRuleCount(root))} oxlint rules; bun/* rules stay canary-only)`,
  );
}

if (import.meta.main) main();
