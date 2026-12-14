/**
 * @file tests/hotspot_ssot_policy.test.ts
 * @description Fixture tests for `scripts/check_hotspot_ssot.ts`. The live tree
 * is scanned by `bun run check:hotspot-ssot`, not here.
 */

import { describe, expect, test } from "bun:test";
import {
  HotspotSsotPolicy,
  REQUIRED_CODEOWNERS_PATTERNS,
} from "../scripts/check_hotspot_ssot.ts";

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
});
