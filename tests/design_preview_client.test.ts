/**
 * @file tests/design_preview_client.test.ts
 * @description Pure parts of the design-preview browser runtime (design/preview/client.js):
 *  - WCAG 2.1 luminance/contrast and CIEDE2000 match lib/validation/token_validator.ts and
 *    the Sharma et al. (2005) reference pairs; OKLCH and colour parsing;
 *  - keyboard shortcuts t / d / s / r ignore modifiers, IME, auto-repeat and editable targets;
 *  - click-to-copy text, theme/density cycling, hash parsing and the density delta badge.
 */
import { describe, expect, it } from "bun:test";
import {
  calculateContrastRatio,
  calculateDeltaE00,
  hexToRgb,
  rgbToLab,
} from "../lib/validation/token_validator.ts";
import {
  contrastRatio,
  copyTextFor,
  cycle,
  DEFAULTS,
  deltaE00,
  deltaE00Lab,
  DENSITIES,
  densityDelta,
  formatOklch,
  grade,
  parseColor,
  parseHash,
  relativeLuminance,
  shortcutAction,
  STORAGE_KEYS,
  THEMES,
  toHex,
  toOklch,
} from "../design/preview/client.js";

const SAMPLE = [
  "#000000",
  "#ffffff",
  "#0f172a",
  "#7dd3fc",
  "#fcd34d",
  "#facc15",
  "#e2e8f0",
  "#d1d5db",
  "#070b14",
  "#e5e7eb",
  "#c4b5fd",
  "#86efac",
];

describe("colour maths", () => {
  it("contrast equals token_validator for every sample pair; black/white is 21:1", () => {
    expect(contrastRatio([0, 0, 0], [255, 255, 255])).toBe(21);
    for (const a of SAMPLE)
      for (const b of SAMPLE)
        expect(contrastRatio(parseColor(a)!, parseColor(b)!)).toBeCloseTo(
          calculateContrastRatio(hexToRgb(a), hexToRgb(b)),
          10,
        );
    expect(relativeLuminance([255, 255, 255])).toBe(1);
  });

  it("CIEDE2000 matches the Sharma et al. reference pairs (4 dp)", () => {
    const pairs: [number[], number[], number][] = [
      [[50, 2.6772, -79.7751], [50, 0, -82.7485], 2.0425],
      [[50, 0, 0], [50, -1, 2], 2.3669],
      [[50, 2.5, 0], [50, 3.1736, 0.5854], 1.0],
      [[50, 2.5, 0], [73, 25, -18], 27.1492],
      [[60.2574, -34.0099, 36.2677], [60.4626, -34.1751, 39.4387], 1.2644],
      [[2.0776, 0.0795, -1.135], [0.9033, -0.0636, -0.5514], 0.9082],
    ];
    for (const [a, b, want] of pairs)
      expect(Number(deltaE00Lab(a, b).toFixed(4))).toBe(want);
  });

  it("ΔE00 is identical to token_validator on the same Lab input; sRGB->Lab differs only by matrix rounding", () => {
    for (const a of SAMPLE)
      for (const b of SAMPLE) {
        const la = rgbToLab(hexToRgb(a));
        const lb = rgbToLab(hexToRgb(b));
        expect(deltaE00Lab([la.L, la.a, la.b], [lb.L, lb.a, lb.b])).toBeCloseTo(
          calculateDeltaE00(la, lb),
          9,
        );
        // client.js uses the full-precision sRGB->XYZ matrix; token_validator rounds to 4 dp.
        expect(
          Math.abs(
            deltaE00(parseColor(a)!, parseColor(b)!) -
              calculateDeltaE00(la, lb),
          ),
        ).toBeLessThan(0.25);
      }
  });

  it("OKLCH: white/black/neutral anchors and a known chromatic value", () => {
    expect(toOklch([255, 255, 255]).l).toBeCloseTo(1, 3);
    expect(toOklch([0, 0, 0])).toEqual({ l: 0, c: 0, h: 0 });
    expect(toOklch([128, 128, 128]).c).toBeLessThan(1e-4);
    expect(formatOklch(parseColor("#0f172a")!)).toBe(
      "oklch(0.208 0.040 265.8)",
    );
    expect(formatOklch(parseColor("#7dd3fc")!)).toBe(
      "oklch(0.828 0.101 230.3)",
    );
  });

  it("parses computed colour spellings and rejects the rest", () => {
    expect(parseColor("#0F172A")).toEqual([15, 23, 42]);
    expect(parseColor("#fff")).toEqual([255, 255, 255]);
    expect(parseColor(" rgb(15, 23, 42) ")).toEqual([15, 23, 42]);
    expect(parseColor("rgba(15, 23, 42, 0.5)")).toEqual([15, 23, 42]);
    expect(parseColor("rgb(15 23 42 / 50%)")).toEqual([15, 23, 42]);
    expect(parseColor("color(srgb 0 0.5 1)")).toEqual([0, 128, 255]);
    for (const bad of [
      "",
      "var(--sd-x)",
      "red",
      "#12345",
      "color-mix(in srgb, red 10%, transparent)",
    ])
      expect(parseColor(bad)).toBeNull();
    expect(toHex([15, 23, 42])).toBe("#0f172a");
    expect(toHex([300, -4, 15.6])).toBe("#ff0010");
  });

  it("grades pass / warn / fail at the floors", () => {
    expect([
      grade(7, 7, 4.5),
      grade(6.99, 7, 4.5),
      grade(4.49, 7, 4.5),
    ]).toEqual(["pass", "warn", "fail"]);
  });
});

describe("keyboard shortcuts", () => {
  it("maps t / d / s / r and nothing else", () => {
    expect(
      ["t", "d", "s", "r", "x", "T", "Enter"].map((key) =>
        shortcutAction({ key }),
      ),
    ).toEqual(["theme", "density", "surface", "reset", null, null, null]);
  });

  it("ignores modifier chords, IME composition and auto-repeat", () => {
    for (const mod of [
      "metaKey",
      "ctrlKey",
      "altKey",
      "shiftKey",
      "isComposing",
      "repeat",
    ])
      expect(shortcutAction({ key: "t", [mod]: true })).toBeNull();
  });

  it("ignores input, textarea, select and contenteditable targets", () => {
    for (const tagName of ["INPUT", "textarea", "SELECT"])
      expect(shortcutAction({ key: "t", target: { tagName } })).toBeNull();
    expect(
      shortcutAction({
        key: "d",
        target: { tagName: "DIV", isContentEditable: true },
      }),
    ).toBeNull();
    expect(shortcutAction({ key: "d", target: { tagName: "BUTTON" } })).toBe(
      "density",
    );
  });

  it("t cycles dark -> light -> high-contrast -> dark; d toggles density", () => {
    expect(cycle(THEMES, "dark")).toBe("light");
    expect(cycle(THEMES, "light")).toBe("high-contrast");
    expect(cycle(THEMES, "high-contrast")).toBe("dark");
    expect(cycle(DENSITIES, "comfortable")).toBe("compact");
    expect(cycle(DENSITIES, "compact")).toBe("comfortable");
  });

  it("reset defaults and storage keys match the dashboard (theme.ts / density.ts)", () => {
    expect(DEFAULTS).toEqual({
      theme: "dark",
      density: "comfortable",
      size: "md",
      compare: "",
      cvd: "none",
      motion: "full",
      vw: "full",
    });
    // PR 2 axes (compare, cvd, motion, vw) live in the hash only, never in localStorage.
    expect(STORAGE_KEYS).toEqual({
      theme: "sd-theme",
      density: "sd-density",
      size: "",
      compare: "",
      cvd: "",
      motion: "",
      vw: "",
    });
  });
});

describe("click-to-copy and URL state", () => {
  it("copies var(--sd-*) and refuses anything else", () => {
    expect(copyTextFor("--sd-surface-inset")).toBe("var(--sd-surface-inset)");
    for (const bad of ["--bg", "sd-surface", "--sd-x;}body{", "javascript:x"])
      expect(() => copyTextFor(bad)).toThrow();
  });

  it("parses the hash, dropping unknown keys and values", () => {
    expect(parseHash("#theme=high-contrast&density=compact&size=lg")).toEqual({
      theme: "high-contrast",
      density: "compact",
      size: "lg",
    });
    expect(parseHash("#theme=neon&density=compact&evil=1&size")).toEqual({
      density: "compact",
    });
    expect(parseHash("")).toEqual({});
  });

  it("density delta badge reports row, chip font and padding deltas", () => {
    const d = densityDelta(
      { rowPx: 36, chipFontPx: 11, chipPadYPx: 2, chipPadXPx: 8 },
      { rowPx: 28, chipFontPx: 10, chipPadYPx: 1, chipPadXPx: 6 },
    );
    expect(d).toEqual({
      rowPx: -8,
      rowPct: -22,
      chipFontPx: -1,
      chipPadYPx: -1,
      chipPadXPx: -2,
      text: "compact vs comfortable: row -8px (-22%), chip font -1px, chip pad -1/-2px",
    });
  });
});
