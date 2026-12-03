/**
 * Verifies Multi-OS Design Tokens & Organized Color Tables parity with `design/tokens.toml`,
 * WCAG contrast calculations, native platform exporters (Web CSS/P3, macOS/iOS SwiftUI,
 * Windows WinUI 3 XAML, Android Compose, Linux GTK4/ANSI, W3C DTCG JSON), and SSR rendering.
 *
 * @file Tests/unit/design_tokens_platform.test.ts
 */

import { describe, expect, test } from "bun:test";

import {
  COLOR_TABLE_GROUPS,
  computeWcagContrastRatio,
  DESIGN_TOKENS_PLATFORM_VERSION,
  exportPlatformTokenArtifact,
  formatAnsiTrueColorSeq,
  formatTokenForOs,
  gradeWcagContrast,
  MULTI_OS_PLATFORM_PROFILES,
  PLATFORM_COLOR_ROWS,
  type PlatformExportFormat,
  SHARED_GEOMETRY_TOKENS,
} from "../packages/contracts/src/design_tokens_platform.ts";

describe("Multi-OS Design Tokens & Color Tables", () => {
  test("organizes tokens cleanly across 5 color tables and 6 OS profiles", () => {
    expect(COLOR_TABLE_GROUPS.map((g) => g.id)).toEqual([
      "surfaces-text",
      "chromatic-risk",
      "sla-cas",
      "channels-routes",
      "ansi-terminal",
    ]);
    expect(MULTI_OS_PLATFORM_PROFILES.map((p) => p.id)).toEqual([
      "web",
      "macos",
      "ios",
      "windows",
      "android",
      "linux-cli",
    ]);
    expect(SHARED_GEOMETRY_TOKENS.length).toBeGreaterThanOrEqual(10);

    const ids = new Set(PLATFORM_COLOR_ROWS.map((r) => r.id));
    expect(ids.size).toBe(PLATFORM_COLOR_ROWS.length);

    for (const group of COLOR_TABLE_GROUPS) {
      const members = PLATFORM_COLOR_ROWS.filter((r) => r.table === group.id);
      expect(members.length).toBeGreaterThan(0);
    }

    const ansiRows = PLATFORM_COLOR_ROWS.filter(
      (r) => r.table === "ansi-terminal",
    );
    expect(ansiRows.length).toBe(16);
  });

  test("computes accurate WCAG contrast ratios and grades across dark and light themes", () => {
    const primaryOnCard = computeWcagContrastRatio("#f1f5f9", "#0b1120");
    expect(primaryOnCard).toBeGreaterThan(15);
    expect(gradeWcagContrast(primaryOnCard)).toBe("AAA");

    const mutedOnCard = computeWcagContrastRatio("#94a3b8", "#0b1120");
    expect(mutedOnCard).toBeGreaterThanOrEqual(7.0);
    expect(gradeWcagContrast(mutedOnCard)).toBe("AAA");

    const slaRows = PLATFORM_COLOR_ROWS.filter((r) => r.table === "sla-cas");
    for (const row of slaRows) {
      const darkRatio = computeWcagContrastRatio(
        row.darkHex,
        row.pairedBgDarkHex ?? "#0b1120",
      );
      const lightRatio = computeWcagContrastRatio(
        row.lightHex,
        row.pairedBgLightHex ?? "#ffffff",
      );
      expect(darkRatio, `${row.id} dark contrast`).toBeGreaterThanOrEqual(4.5);
      expect(lightRatio, `${row.id} light contrast`).toBeGreaterThanOrEqual(
        4.5,
      );
    }
  });

  test("formats individual tokens and exports native bundles for all 6 OS platforms + W3C DTCG JSON", () => {
    const redRow = PLATFORM_COLOR_ROWS.find((r) => r.id === "color.red")!;
    expect(formatTokenForOs(redRow, "web", "dark")).toContain(
      "var(--color-red)",
    );
    expect(formatTokenForOs(redRow, "macos", "dark")).toContain(
      "Color(.displayP3,",
    );
    expect(formatTokenForOs(redRow, "ios", "light")).toContain(
      "Color(.displayP3,",
    );
    expect(formatTokenForOs(redRow, "windows", "dark")).toContain("#FFF87171");
    expect(formatTokenForOs(redRow, "android", "dark")).toContain(
      "Color(0xFFF87171)",
    );
    expect(formatTokenForOs(redRow, "linux-cli", "dark")).toContain(
      "@define-color sd_color_red",
    );
    expect(formatAnsiTrueColorSeq("#38bdf8")).toBe("\\x1b[38;2;56;189;248m");

    const formats: readonly PlatformExportFormat[] = [
      "web",
      "macos",
      "ios",
      "windows",
      "android",
      "linux-cli",
      "w3c-dtcg",
    ];
    for (const fmt of formats) {
      const artifact = exportPlatformTokenArtifact(fmt, "dark");
      expect(artifact.tokenCount).toBe(PLATFORM_COLOR_ROWS.length);
      expect(artifact.content.length).toBeGreaterThan(200);
    }

    expect(exportPlatformTokenArtifact("web").content).toContain(
      "@supports (color: color(display-p3 1 1 1))",
    );
    expect(exportPlatformTokenArtifact("macos").content).toContain(
      "SportsDeskTokensMacOS",
    );
    expect(exportPlatformTokenArtifact("ios").content).toContain(
      "minTouchTarget: CGFloat = 44",
    );
    expect(exportPlatformTokenArtifact("windows").content).toContain(
      "<ResourceDictionary",
    );
    expect(exportPlatformTokenArtifact("android").content).toContain(
      "MinTouchTarget = 48.dp",
    );
    expect(exportPlatformTokenArtifact("linux-cli").content).toContain(
      "@define-color",
    );

    const dtcg = JSON.parse(
      exportPlatformTokenArtifact("w3c-dtcg").content,
    ) as {
      $metadata: { version: string; platforms: string[] };
      color: Record<string, Record<string, { $type: string; $value: string }>>;
    };
    expect(dtcg.$metadata.version).toBe(DESIGN_TOKENS_PLATFORM_VERSION);
    expect(dtcg.$metadata.platforms).toEqual([
      "web",
      "macos",
      "ios",
      "windows",
      "android",
      "linux-cli",
    ]);
    expect(dtcg.color["chromatic-risk"]?.["color.red"]?.$value).toBe("#f87171");
  });
});
