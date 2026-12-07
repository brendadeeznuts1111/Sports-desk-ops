/**
 * @file tests/design_preview_features.test.ts
 * @description Design-preview PR 2 (design/preview/features.ts + client.js):
 *  - interactive states matrix: 5 components x 7 states, live elements + inert pinned
 *    specimens, every state styled with --sd-* tokens (focus ring, disabled, error border);
 *  - ops stress rows: synthetic-only data, ellipsis labels, signed tabular deltas, SLA / risk /
 *    tier / CAS pills, inline SVG sparklines + diverging bars painted with var(--sd-*) only;
 *  - `#compare=` parser / serializer / validation, pane hashes and reset;
 *  - CVD <feColorMatrix> filters (Machado 2009 + Rec. 709) and the reduced-motion toggle;
 *  - viewport width presets; deterministic --check build and CSP connect-src / font-src 'none'.
 */
import { describe, expect, it } from "bun:test";
import { resolve } from "node:path";
import {
  calculateContrastRatio as cr,
  hexToRgb,
} from "../lib/validation/token_validator.ts";
import {
  CAS_TONES,
  COMPARE_PRESETS,
  CVD_MATRICES,
  CVD_MODES,
  deltaValue,
  feColorMatrixValues,
  INTERACTIVE_COMPONENTS,
  INTERACTIVE_STATES,
  MOTION_MODES,
  renderDeltaBars,
  renderSparkline,
  RISK_TONES,
  SLA_TONES,
  sparklinePoints,
  STATE_STYLES,
  stateSelector,
  STRESS_ROWS,
  syntheticSeries,
  TIER_TONES,
  VIEWPORT_PRESETS,
} from "../design/preview/features.ts";
import {
  auditDesignPreview,
  buildDesignPreview,
  DESIGN_PREVIEW_CSP,
  diffBundles,
} from "../design/preview/preview.ts";
import { main as buildMain } from "../design/preview/build.ts";
import {
  BASE_AXES,
  CVD_MODES as CLIENT_CVD_MODES,
  DEFAULTS,
  EXTRA_AXES,
  INTERACTIVE_SURFACES,
  isInvalidNumber,
  MOTION_MODES as CLIENT_MOTION_MODES,
  normalizeAxis,
  paneHash,
  parseCompare,
  parseHash,
  resetState,
  serializeCompare,
  serializeHash,
  shortcutAction,
  viewportWidth,
  VIEWPORTS,
} from "../design/preview/client.js";
import {
  resolveHex,
  THEMES,
  themeTokenMaps,
} from "./helpers/theme_token_resolver.ts";

const root = resolve(import.meta.dir, "..");
const bundle = buildDesignPreview(root);
const html = bundle.get("index.html")!;
const css = bundle.get("variants.css")!;
const js = bundle.get("app.js")!;
const rules = (b: ReadonlyMap<string, string>) =>
  auditDesignPreview(b).issues.map((i) => i.rule);
const withFile = (name: string, text: string) =>
  new Map([...bundle, [name, text]]);
const HEX_OR_RGBA = /#[0-9a-f]{3,8}\b|rgba?\(/iu;
const TOKENS = new Set(
  [
    ...(bundle.get("tokens.generated.css") ?? "").matchAll(/(--sd-[\w-]+):/gu),
  ].map((m) => m[1]),
);
const varsIn = (text: string) =>
  [...text.matchAll(/var\((--sd-[\w-]+)\)/gu)].map((m) => m[1]!);

describe("1. interactive states matrix", () => {
  it("renders 5 components x 7 states plus a live column", () => {
    expect(INTERACTIVE_STATES).toEqual([
      "default",
      "hover",
      "focus-visible",
      "active",
      "disabled",
      "selected",
      "error",
    ]);
    expect(INTERACTIVE_COMPONENTS).toEqual([
      "button",
      "input",
      "chip",
      "toggle",
      "row",
    ]);
    for (const c of INTERACTIVE_COMPONENTS) {
      expect(html).toContain(`data-ix-component="${c}"`);
      expect(html).toContain(`data-ix-live="${c}"`);
    }
    expect(html.match(/data-ix-state="/gu)?.length).toBe(35);
    expect(html.match(/ data-pin="/gu)?.length).toBe(35);
  });

  it("pinned specimens are inert; disabled / error / selected carry the real ARIA state", () => {
    const pins = [
      ...html.matchAll(/<[a-z]+ [^>]*data-pin="([a-z-]+)"[^>]*>/gu),
    ];
    expect(pins.length).toBe(35);
    for (const [tag, state] of pins) {
      expect(tag).toContain(" inert");
      if (state === "disabled") expect(tag).toContain('aria-disabled="true"');
      if (state === "error") expect(tag).toContain('aria-invalid="true"');
    }
    expect(html).toContain(
      '<button type="button" class="pv-ix-btn" inert data-pin="selected" aria-pressed="true">',
    );
    // Live elements are real, focusable and stateful (not inert).
    expect(html).toMatch(
      /<button [^>]*data-ix-live="button" aria-pressed="false">/u,
    );
    expect(html).toMatch(
      /<tr [^>]*data-ix-live="row" tabindex="0" aria-selected="false">/u,
    );
    expect(html).not.toMatch(/data-ix-live="[a-z]+"[^>]* inert/u);
  });

  it("each state rule pairs the real pseudo-class with its pinned specimen", () => {
    expect(stateSelector(".x", "hover")).toBe(
      '.x:hover:not(:disabled):not([aria-disabled="true"]), .x[data-pin="hover"]',
    );
    expect(stateSelector(".x", "focus-visible")).toBe(
      '.x:focus-visible, .x[data-pin="focus-visible"]',
    );
    expect(stateSelector(".x", "error")).toBe(
      '.x[aria-invalid="true"], .x[data-pin="error"]',
    );
    expect(stateSelector(".x", "selected")).toContain(
      '.x[aria-pressed="true"]',
    );
    for (const sel of [
      ".pv-ix-btn",
      ".pv-ix-input",
      ".pv-ix-chip",
      ".pv-ix-toggle",
      ".pv-ix-row",
    ])
      for (const s of INTERACTIVE_STATES)
        expect(css).toContain(`${stateSelector(sel, s)} {`);
  });

  it("focus ring, disabled and error styling use the design tokens only", () => {
    for (const c of INTERACTIVE_COMPONENTS) {
      const s = STATE_STYLES[c];
      expect(s["focus-visible"]).toContain(
        "outline: var(--sd-layout-focus-ring-width) solid var(--sd-focus-ring);",
      );
      expect(s.error).toContain("var(--sd-state-danger)");
      for (const state of INTERACTIVE_STATES) {
        expect(s[state]).not.toMatch(HEX_OR_RGBA);
        for (const v of varsIn(s[state])) expect(TOKENS.has(v)).toBe(true);
      }
    }
    expect(STATE_STYLES.button.disabled).toContain("var(--sd-text-muted)");
    expect(STATE_STYLES.button.disabled).toContain(
      "var(--sd-surface-backdrop)",
    );
  });

  it("disabled text, focus ring and error border clear their floors in every theme", () => {
    const maps = themeTokenMaps();
    for (const t of THEMES) {
      const r = (a: string, b: string) =>
        cr(hexToRgb(resolveHex(maps[t], a)), hexToRgb(resolveHex(maps[t], b)));
      expect(
        r("--sd-text-muted", "--sd-surface-backdrop"),
      ).toBeGreaterThanOrEqual(4.5);
      for (const s of INTERACTIVE_SURFACES) {
        expect(r("--sd-focus-ring", s)).toBeGreaterThanOrEqual(3);
        expect(r("--sd-state-danger", s)).toBeGreaterThanOrEqual(3);
      }
    }
  });
});

describe("2. ops stress rows + inline SVG", () => {
  it("rows are 100% synthetic placeholders", () => {
    expect(STRESS_ROWS.length).toBe(8);
    for (const [i, r] of STRESS_ROWS.entries()) {
      expect(r.label).toMatch(
        new RegExp(
          `^Synthetic stress row ${String(i + 1).padStart(2, "0")} [a-z ]+$`,
          "u",
        ),
      );
      expect(r.group).toMatch(/^Example group \d$/u);
      expect(r.value).toMatch(/^-?\d{1,3}(?:,\d{3})*(?:\.\d+)?$/u);
      expect(r.delta).toMatch(/^[+-]?\d{1,3}(?:,\d{3})*(?:\.\d+)?%$/u);
      expect(SLA_TONES).toContain(r.sla);
      expect(RISK_TONES).toContain(r.risk);
      expect(TIER_TONES).toContain(r.tier);
      expect(CAS_TONES).toContain(r.cas);
    }
    // Edge cases are present: ultra-long label, 7-digit and negative values, zero delta.
    expect(Math.max(...STRESS_ROWS.map((r) => r.label.length))).toBeGreaterThan(
      100,
    );
    expect(STRESS_ROWS.some((r) => r.value === "-1,000,000.00")).toBe(true);
    expect(STRESS_ROWS.some((r) => r.delta.startsWith("-"))).toBe(true);
    expect(STRESS_ROWS.some((r) => r.delta.startsWith("+"))).toBe(true);
    expect(STRESS_ROWS.some((r) => r.delta === "0.00%")).toBe(true);
  });

  it("labels truncate with an ellipsis; numbers are right-aligned tabular figures; rows wrap below 640px", () => {
    expect(css).toContain(
      ".pv-stress-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }",
    );
    expect(css).toContain(
      ".pv-stress th.pv-num, .pv-stress td.pv-num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }",
    );
    expect(css).toContain("@container pv-stage (max-width: 640px) {");
    expect(css).toContain(
      ".pv-frame { margin: 0 auto; box-sizing: border-box; container-type: inline-size; container-name: pv-stage; }",
    );
    for (const r of STRESS_ROWS)
      expect(html).toContain(
        `<td class="pv-stress-label" title="${r.label}">${r.label}</td>`,
      );
    expect(html.match(/data-sign="neg"/gu)?.length).toBe(
      STRESS_ROWS.filter((r) => r.delta.startsWith("-")).length,
    );
  });

  it("SLA / risk / tier / CAS pills resolve to existing --sd-* family tokens", () => {
    for (const [family, tones] of [
      ["sla", SLA_TONES],
      ["cas", CAS_TONES],
      ["risk", RISK_TONES],
      ["tier", TIER_TONES],
    ] as const)
      for (const t of tones) {
        const rule = css
          .split("\n")
          .find((l) => l.startsWith(`.pv-pill-${family}-${t} {`));
        expect(rule).toBeDefined();
        for (const v of varsIn(rule!)) expect(TOKENS.has(v)).toBe(true);
      }
  });

  it("series and sparkline geometry are deterministic", () => {
    expect(syntheticSeries(3)).toEqual(syntheticSeries(3));
    expect(syntheticSeries(1)).not.toEqual(syntheticSeries(2));
    expect(sparklinePoints([0, 10], 12, 6)).toBe("1.0,5.0 11.0,1.0");
    expect(sparklinePoints([5, 5, 5], 12, 6)).toBe("1.0,5.0 6.0,5.0 11.0,5.0");
    expect(deltaValue("+1,000.0%")).toBe(1000);
    expect(deltaValue("-3.25%")).toBe(-3.25);
  });

  it("sparklines and bars are accessible images painted with var(--sd-*) only", () => {
    const up = renderSparkline([1, 2, 3], "Up");
    const down = renderSparkline([3, 2, 1], "Down");
    expect(up).toMatch(
      /^<svg class="pv-spark" [^>]*role="img" aria-label="Up: 3 synthetic points, min 1, max 3, last 3 \(up\)">/u,
    );
    expect(up).toContain('stroke="var(--sd-state-ok)"');
    expect(down).toContain('stroke="var(--sd-state-danger)"');
    const bars = renderDeltaBars(STRESS_ROWS);
    expect(bars).toMatch(
      /^<svg class="pv-bars" [^>]*role="img" aria-label="Synthetic delta by stress row: /u,
    );
    expect(bars.match(/<rect /gu)?.length).toBe(STRESS_ROWS.length * 2);
    for (const svg of [up, down, bars]) {
      expect(svg).not.toMatch(HEX_OR_RGBA);
      expect(svg).not.toContain("xmlns");
      for (const m of svg.matchAll(/\b(?:fill|stroke)="([^"]+)"/gu))
        expect(m[1]).toMatch(/^(?:none|var\(--sd-[a-z0-9-]+\))$/u);
      for (const v of varsIn(svg)) expect(TOKENS.has(v)).toBe(true);
    }
    expect(html.match(/<svg class="pv-spark"/gu)?.length).toBe(
      STRESS_ROWS.length,
    );
  });
});

describe("3. #compare= split view", () => {
  it("parses valid pairs into canonical keys", () => {
    expect(parseCompare("dark,light")).toEqual({
      key: "dark,light",
      panes: [
        { theme: "dark", density: null },
        { theme: "light", density: null },
      ],
    });
    expect(parseCompare(" Dark:Comfortable , dark:compact ")?.key).toBe(
      "dark:comfortable,dark:compact",
    );
    for (const p of COMPARE_PRESETS) expect(parseCompare(p)?.key).toBe(p);
    expect(
      serializeCompare([
        { theme: "light" },
        { theme: "high-contrast", density: "compact" },
      ]),
    ).toBe("light,high-contrast:compact");
  });

  it("rejects invalid values (unknown theme or density, wrong arity, duplicates)", () => {
    for (const bad of [
      "",
      "dark",
      "dark,",
      "dark,neon",
      "dark:roomy,light",
      "dark,dark",
      "dark:compact,dark:compact",
      "dark,light,high-contrast",
      "dark;light",
      "__proto__,light",
    ])
      expect(parseCompare(bad)).toBeNull();
  });

  it("parseHash keeps a valid compare and silently drops invalid or malformed ones", () => {
    expect(parseHash("#compare=dark,light")).toEqual({ compare: "dark,light" });
    expect(parseHash("#compare=dark%2Clight")).toEqual({
      compare: "dark,light",
    });
    expect(
      parseHash("#theme=light&compare=dark:comfortable,dark:compact"),
    ).toEqual({
      theme: "light",
      compare: "dark:comfortable,dark:compact",
    });
    expect(parseHash("#compare=dark,neon&theme=light")).toEqual({
      theme: "light",
    });
    expect(parseHash("#compare=%E0%A4%A&density=compact")).toEqual({
      density: "compact",
    });
    expect(parseHash("#constructor=1&__proto__=x")).toEqual({});
  });

  it("serializeHash keeps PR 1 links identical and appends PR 2 axes only when set", () => {
    expect(serializeHash(DEFAULTS)).toBe(
      "#theme=dark&density=comfortable&size=md",
    );
    expect(serializeHash({ ...DEFAULTS, compare: "dark,light" })).toBe(
      "#theme=dark&density=comfortable&size=md&compare=dark,light",
    );
    const all = {
      theme: "light",
      density: "compact",
      size: "lg",
      compare: "dark,high-contrast",
      cvd: "tritanopia",
      motion: "reduced",
      vw: "390",
    };
    expect(serializeHash(all)).toBe(
      "#theme=light&density=compact&size=lg&compare=dark,high-contrast&cvd=tritanopia&motion=reduced&vw=390",
    );
    expect(parseHash(serializeHash(all))).toEqual(all);
    expect(BASE_AXES).toEqual(["theme", "density", "size"]);
    expect(EXTRA_AXES).toEqual(["compare", "cvd", "motion", "vw"]);
  });

  it("each pane gets its own embed hash (theme, density fallback, size, motion; never compare)", () => {
    const state = {
      ...DEFAULTS,
      density: "compact",
      size: "lg",
      motion: "reduced",
      compare: "dark,light",
      cvd: "protanopia",
      vw: "390",
    };
    expect(paneHash({ theme: "light", density: null }, state)).toBe(
      "#embed=pane&theme=light&density=compact&size=lg&motion=reduced",
    );
    expect(paneHash({ theme: "dark", density: "comfortable" }, DEFAULTS)).toBe(
      "#embed=pane&theme=dark&density=comfortable&size=md",
    );
    expect(
      parseHash(paneHash({ theme: "high-contrast", density: null }, DEFAULTS)),
    ).toEqual({
      embed: "pane",
      theme: "high-contrast",
      density: "comfortable",
      size: "md",
    });
    expect(parseHash("#embed=frame")).toEqual({});
  });

  it("panes are same-origin documents: the CSP allows only self framing", () => {
    expect(DESIGN_PREVIEW_CSP).toContain("frame-src 'self'");
    expect(DESIGN_PREVIEW_CSP).toContain("frame-ancestors 'self'");
    expect(js).toContain(
      'iframe.setAttribute("sandbox", "allow-scripts allow-same-origin")',
    );
    expect(js).toContain('root.setAttribute("data-embed", "pane")');
    expect(css).toContain(
      ':root[data-embed="pane"] .pv-bar { display: none; }',
    );
    const headers = bundle.get("_headers")!;
    expect(
      rules(
        withFile(
          "_headers",
          headers.replace("frame-ancestors 'self'", "frame-ancestors *"),
        ),
      ),
    ).toContain("headers:frame-ancestors-self");
    expect(
      rules(
        withFile(
          "_headers",
          headers.replace("frame-src 'self'", "frame-src https:"),
        ),
      ),
    ).toContain("headers:frame-src-self");
  });

  it("the control bar offers every preset plus a close button", () => {
    expect(html).toContain(
      '<select id="pv-compare-select" data-control="compare"',
    );
    expect(html).toContain('<option value="">off</option>');
    for (const p of COMPARE_PRESETS)
      expect(html).toContain(`<option value="${p}">`);
    expect(html).toContain(
      '<button type="button" id="pv-compare-close" hidden>Close compare</button>',
    );
    expect(html).toContain('<div class="pv-compare" id="pv-compare" hidden');
  });
});

describe("4. CVD filters + reduced motion", () => {
  it("client and features agree on the mode lists", () => {
    expect([...CLIENT_CVD_MODES]).toEqual([...CVD_MODES]);
    expect([...CLIENT_MOTION_MODES]).toEqual([...MOTION_MODES]);
    expect([...VIEWPORTS]).toEqual([...VIEWPORT_PRESETS]);
  });

  it("matrices are the Machado 2009 (severity 1.0) and Rec. 709 references", () => {
    expect(CVD_MATRICES.protanopia[0]).toEqual([0.152286, 1.052583, -0.204868]);
    expect(CVD_MATRICES.deuteranopia[1]).toEqual([
      0.280085, 0.672501, 0.047413,
    ]);
    expect(CVD_MATRICES.tritanopia[2]).toEqual([0.004733, 0.691367, 0.3039]);
    expect(CVD_MATRICES.achromatopsia).toEqual([
      [0.2126, 0.7152, 0.0722],
      [0.2126, 0.7152, 0.0722],
      [0.2126, 0.7152, 0.0722],
    ]);
    // Each simulated row preserves white (sums to ~1), so neutrals stay neutral.
    for (const m of Object.values(CVD_MATRICES))
      for (const row of m) expect(row[0] + row[1] + row[2]).toBeCloseTo(1, 3);
  });

  it("renders one linearRGB <feColorMatrix> per mode, applied to the stage only", () => {
    expect(feColorMatrixValues(CVD_MATRICES.achromatopsia)).toBe(
      "0.2126 0.7152 0.0722 0 0  0.2126 0.7152 0.0722 0 0  0.2126 0.7152 0.0722 0 0  0 0 0 1 0",
    );
    for (const m of CVD_MODES.filter((x) => x !== "none")) {
      expect(html).toContain(
        `<filter id="pv-cvd-${m}" color-interpolation-filters="linearRGB"><feColorMatrix type="matrix" values="${feColorMatrixValues(CVD_MATRICES[m])}" /></filter>`,
      );
      expect(css).toContain(
        `.pv-stage[data-cvd="${m}"] { filter: url(#pv-cvd-${m}); }`,
      );
    }
    expect(css).not.toMatch(/\.pv-bar[^{]*\{[^}]*filter: url/u);
    // The control bar sits outside the filtered stage.
    expect(html.indexOf('id="pv-bar"')).toBeLessThan(
      html.indexOf('id="pv-stage"'),
    );
    expect(html.indexOf("</header>")).toBeLessThan(
      html.indexOf('id="pv-stage"'),
    );
  });

  it("reduced motion stops every animation and transition, with a live indicator", () => {
    expect(html).toContain(
      '<input type="checkbox" id="pv-motion-toggle" data-control="motion" />',
    );
    expect(html).toContain('id="pv-motion-dot"');
    expect(html).toContain('id="pv-motion-readout"');
    expect(css).toContain(
      ".pv-motion-dot { position: absolute; top: 1px; left: 1px; width: 8px; height: 8px; border-radius: 999px; background: var(--sd-state-accent); animation: pv-motion-slide var(--sd-motion-pulse-critical-period) ease-in-out infinite alternate; }",
    );
    expect(css).toContain(
      ':root[data-reduced-motion="true"] *, :root[data-reduced-motion="true"] *::before, :root[data-reduced-motion="true"] *::after { animation: none !important; transition: none !important; scroll-behavior: auto !important; }',
    );
    expect(css).toContain(
      "@media (prefers-reduced-motion: reduce) { .pv-motion-dot { animation: none; } }",
    );
    expect(normalizeAxis("motion", "reduced")).toBe("reduced");
    expect(normalizeAxis("motion", "off")).toBe("full");
    expect(parseHash("#motion=reduced")).toEqual({ motion: "reduced" });
    expect(parseHash("#cvd=protanopia&cvd=nope")).toEqual({
      cvd: "protanopia",
    });
  });
});

describe("5. viewport presets + reset", () => {
  it("presets map to stage widths", () => {
    expect(VIEWPORT_PRESETS).toEqual(["full", "1280", "768", "390"]);
    expect(VIEWPORT_PRESETS.map(viewportWidth)).toEqual([null, 1280, 768, 390]);
    expect(viewportWidth("1024")).toBeNull();
    for (const v of ["1280", "768", "390"])
      expect(css).toContain(
        `.pv-stage[data-vw="${v}"] .pv-frame, .pv-stage[data-vw="${v}"] .pv-pane { width: ${v}px; }`,
      );
    expect(css).toContain(
      '.pv-stage:not([data-vw="full"]) .pv-frame { border: 1px solid var(--sd-border-strong);',
    );
    for (const v of VIEWPORT_PRESETS)
      expect(html).toContain(`data-axis="vw" value="${v}"`);
    expect(html).toContain('id="pv-vw-readout"');
  });

  it("r / Reset returns every axis to its default", () => {
    expect(shortcutAction({ key: "r" })).toBe("reset");
    expect(resetState()).toEqual({
      theme: "dark",
      density: "comfortable",
      size: "md",
      compare: "",
      cvd: "none",
      motion: "full",
      vw: "full",
    });
    expect(serializeHash(resetState())).toBe(
      "#theme=dark&density=comfortable&size=md",
    );
    expect(normalizeAxis("vw", "390")).toBe("390");
    expect(normalizeAxis("vw", "9999")).toBe("full");
    expect(normalizeAxis("compare", "dark,neon")).toBe("");
    expect(normalizeAxis("cvd", "protanomaly")).toBe("none");
  });

  it("live input validation flags letters only", () => {
    expect(isInvalidNumber("1,240.50")).toBe(false);
    expect(isInvalidNumber("-3.25")).toBe(false);
    expect(isInvalidNumber("12x")).toBe(true);
  });
});

describe("build + guardrails", () => {
  it("--check is deterministic and the fail-closed audit passes", () => {
    expect(diffBundles(bundle, buildDesignPreview(root))).toEqual([]);
    expect(auditDesignPreview(bundle).issues).toEqual([]);
    expect(buildMain(["--check"])).toBe(0);
  });

  it("CSP keeps connect-src 'none' and font-src 'none'", () => {
    expect(DESIGN_PREVIEW_CSP).toContain("connect-src 'none'");
    expect(DESIGN_PREVIEW_CSP).toContain("font-src 'none'");
    expect(DESIGN_PREVIEW_CSP).toContain("default-src 'self'");
  });

  it("zero raw hex / rgba() in the preview markup and stylesheet", () => {
    expect(css).not.toMatch(HEX_OR_RGBA);
    expect(html).not.toMatch(HEX_OR_RGBA);
  });

  it("each PR 2 hook fails closed", () => {
    expect(
      rules(
        withFile("index.html", html.replace('data-ix-component="toggle"', "")),
      ),
    ).toContain("hook:states-matrix");
    expect(
      rules(
        withFile(
          "index.html",
          html.replace('stroke="var(--sd-state-ok)"', 'stroke="red"'),
        ),
      ),
    ).toContain("hook:stress-svg");
    expect(
      rules(withFile("index.html", html.replace('id="pv-compare"', 'id="x"'))),
    ).toContain("hook:compare");
    expect(
      rules(
        withFile(
          "index.html",
          html.replace('id="pv-cvd-tritanopia"', 'id="x"'),
        ),
      ),
    ).toContain("hook:cvd-filters");
    expect(
      rules(
        withFile(
          "variants.css",
          css.replace(':root[data-reduced-motion="true"] *', ".x"),
        ),
      ),
    ).toContain("hook:reduced-motion");
    expect(
      rules(
        withFile(
          "index.html",
          html.replace(
            'data-axis="vw" value="390"',
            'data-axis="vw" value="400"',
          ),
        ),
      ),
    ).toContain("hook:viewport-presets");
  });
});
