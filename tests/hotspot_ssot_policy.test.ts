/**
 * @file tests/hotspot_ssot_policy.test.ts
 * @description Tests for `scripts/check_hotspot_ssot.ts`, `.github/CODEOWNERS`, and
 * `design/tokens.toml` section-scope enforcement.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";
import {
  DESIGN_TOKENS_SECTION_ALLOWLIST,
  HotspotSsotPolicy,
  REQUIRED_CODEOWNERS_PATTERNS,
} from "../scripts/check_hotspot_ssot.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");

describe("HotspotSsotPolicy", () => {
  test("rejects feature-local top-level tables added to design/tokens.toml", () => {
    const sample = `
[meta]
version = "1"

[deployment_lab]
lease_ttl_ms = 600000
`;
    const disallowed = HotspotSsotPolicy.findDisallowedTokenSections(sample);
    expect(disallowed).toEqual(["deployment_lab"]);

    const res = HotspotSsotPolicy.evaluate({
      tokensTomlText: sample,
      codeownersText: REQUIRED_CODEOWNERS_PATTERNS.map(
        (p) => `${p} @bw496915-cmyk`,
      ).join("\n"),
      trackedFiles: REQUIRED_CODEOWNERS_PATTERNS.map((p) =>
        p.endsWith("/") ? `${p.slice(1)}file.ts` : p.slice(1),
      ),
    });
    expect(res.ok).toBe(false);
    expect(res.code).toBe("ERR_TOKENS_TOML_FEATURE_CREEP");
    expect(res.message).toContain("deployment_lab");
    expect(res.message).toContain("lib/brand.ts");
  });

  test("flags missing and stale CODEOWNERS patterns", () => {
    const res = HotspotSsotPolicy.evaluate({
      tokensTomlText: "[meta]\nversion = '1'\n",
      codeownersText:
        "/design/tokens.toml @bw496915-cmyk\n/does/not/exist.ts @bw496915-cmyk\n",
      trackedFiles: ["design/tokens.toml"],
    });
    expect(res.ok).toBe(false);
    expect(res.code).toBe("ERR_CODEOWNERS_DRIFT");
    expect(res.missingCodeownersPatterns).toContain("/lib/live_bets.ts");
    expect(res.staleCodeownersPatterns).toEqual(["/does/not/exist.ts"]);
  });

  test("current repository satisfies design/tokens.toml allowlist and .github/CODEOWNERS coverage", () => {
    const tokensText = readFileSync(
      path.resolve(REPO_ROOT, "design/tokens.toml"),
      "utf8",
    );
    const codeownersText = readFileSync(
      path.resolve(REPO_ROOT, ".github/CODEOWNERS"),
      "utf8",
    );
    const listed = spawnSyncBounded(["git", "ls-files"], {
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 15_000,
    });
    expect(listed.exitCode).toBe(0);
    const trackedFiles = new TextDecoder()
      .decode(listed.stdout)
      .split(/\r?\n/)
      .filter((l) => l !== "");

    expect(DESIGN_TOKENS_SECTION_ALLOWLIST.length).toBeGreaterThan(0);
    const result = HotspotSsotPolicy.evaluate({
      tokensTomlText: tokensText,
      codeownersText,
      trackedFiles,
    });
    expect(result.ok).toBe(true);
    expect(result.disallowedTokenSections).toEqual([]);
    expect(result.missingCodeownersPatterns).toEqual([]);
    expect(result.staleCodeownersPatterns).toEqual([]);
  });
});
