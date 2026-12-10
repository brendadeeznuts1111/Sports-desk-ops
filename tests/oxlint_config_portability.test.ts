import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  CANONICAL_CONFIG_REL,
  PORTABLE_CONFIG_REL,
  renderPortableOxlintConfig,
  type OxlintConfig,
} from "../scripts/render_oxlint_portable.ts";

const ROOT = resolve(import.meta.dir, "..");

function readConfig(rel: string): OxlintConfig {
  return JSON.parse(readFileSync(resolve(ROOT, rel), "utf8")) as OxlintConfig;
}

describe("stock-oxlint portable lint config", () => {
  test("config/oxlintrc.oxlint.json is the canonical config without Bun-only rules", () => {
    const canonical = readConfig(CANONICAL_CONFIG_REL);
    const portable = readConfig(PORTABLE_CONFIG_REL);
    expect(portable).toEqual(renderPortableOxlintConfig(canonical));
    for (const rule of Object.keys(portable.rules ?? {})) {
      expect(
        rule.startsWith("bun/") || rule.startsWith("bun:test/"),
        rule,
      ).toBe(false);
    }
  });

  test("the canonical Bun config still carries the canary-only rules", () => {
    const canonical = readConfig(CANONICAL_CONFIG_REL);
    for (const rule of [
      "bun:test/prefer-snapshot-hint",
      "bun:test/no-large-snapshots",
      "bun:test/no-interpolation-in-snapshots",
      "bun/no-literal-temp-dir",
      "bun/fast-check-no-unseeded-random",
      "bun/no-array-just-to-count",
      "bun/jsx-no-forbidden-nesting",
    ]) {
      expect(canonical.rules?.[rule], rule).toBeDefined();
    }
  });
});
