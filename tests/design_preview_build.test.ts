/**
 * @file tests/design_preview_build.test.ts
 * @description Static design preview (`design/preview/`, served on design-preview.bookdeskops.com):
 *  - deterministic in-memory build from the in-repo token/desk/variant sources (no vendored copies);
 *  - fail-closed audit: strict CSP (`connect-src 'none'`, `font-src 'none'`), noindex, zero network
 *    APIs / external URLs / webfonts, zero secrets / PII / blocked brand string, full variant
 *    coverage, and every PR 1 hook (sticky bar, tabular numeric column, stretch panels, density
 *    delta, computed readouts, click-to-copy tokens, t/d/s/r shortcuts, live audit);
 *  - the audit actually rejects each of those regressions.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  auditDesignPreview,
  buildDesignPreview,
  darkHex,
  DESIGN_PREVIEW_CSP,
  DESIGN_PREVIEW_FILES,
  diffBundles,
  renderVariantsCss,
  REQUIRED_HOOKS,
  SAMPLE_ROWS,
  type DesignPreviewBundle,
} from "../design/preview/preview.ts";
import { main as buildMain } from "../design/preview/build.ts";

const root = resolve(import.meta.dir, "..");
const read = (p: string) => readFileSync(resolve(root, p), "utf8");
const bundle = buildDesignPreview(root);
const html = bundle.get("index.html")!;
const css = bundle.get("variants.css")!;
const rules = (b: DesignPreviewBundle) =>
  auditDesignPreview(b).issues.map((i) => i.rule);
const withFile = (name: string, text: string) =>
  new Map([...bundle, [name, text]]);

describe("build", () => {
  it("is deterministic and passes the fail-closed audit", () => {
    expect(diffBundles(bundle, buildDesignPreview(root))).toEqual([]);
    const audit = auditDesignPreview(bundle);
    expect(audit.issues).toEqual([]);
    expect(audit.counts).toEqual({
      themes: 3,
      densities: 2,
      sizes: 3,
      surfaceTiers: 5,
      statusTones: 6,
    });
    expect([...bundle.keys()].sort()).toEqual([...DESIGN_PREVIEW_FILES]);
    expect(buildMain(["--check"])).toBe(0);
  });

  it("serves the in-repo sources byte-for-byte (no vendored copies to drift)", () => {
    expect(bundle.get("tokens.generated.css")).toBe(
      read("src/dashboard/tokens.generated.css"),
    );
    expect(bundle.get("desk.css")).toBe(read("packages/ui/src/desk.css"));
    expect(bundle.get("app.js")).toBe(read("design/preview/client.js"));
    expect(html).toContain('<script type="module" src="/app.js"></script>');
  });

  it("CSP keeps connect-src 'none' and font-src 'none'; noindex everywhere", () => {
    const headers = bundle.get("_headers")!;
    expect(DESIGN_PREVIEW_CSP).toContain("connect-src 'none'");
    expect(DESIGN_PREVIEW_CSP).toContain("font-src 'none'");
    expect(DESIGN_PREVIEW_CSP).toContain("script-src 'self'");
    // `#compare=` panes frame this same page; no other origin may frame it.
    expect(DESIGN_PREVIEW_CSP).toContain("frame-ancestors 'self'");
    expect(DESIGN_PREVIEW_CSP).toContain("frame-src 'self'");
    expect(DESIGN_PREVIEW_CSP).not.toMatch(
      /frame-(?:ancestors|src) [^;]*(?:\*|https?:)/u,
    );
    expect(headers).toContain(
      `  Content-Security-Policy: ${DESIGN_PREVIEW_CSP}\n`,
    );
    expect(headers).toContain("  X-Robots-Tag: noindex, nofollow\n");
    expect(html).toContain(
      '<meta name="robots" content="noindex, nofollow" />',
    );
  });

  it("favicon colours are resolved from the generated dark tokens", () => {
    const tokens = read("src/dashboard/tokens.generated.css");
    expect(bundle.get("favicon.svg")).toContain(
      `fill="${darkHex(tokens, "--sd-surface-elevated")}"`,
    );
    expect(bundle.get("favicon.svg")).toContain(
      `fill="${darkHex(tokens, "--sd-border-strong")}"`,
    );
  });

  it("sample data is synthetic placeholders only", () => {
    for (const [label, group] of SAMPLE_ROWS) {
      expect(label).toMatch(/^Sample row [A-Z]$/u);
      expect(group).toMatch(/^Example group \d$/u);
    }
  });
});

describe("PR 1 defects and QA ergonomics", () => {
  it("defect 1: every tier tile carries a live computed hex / OKLCH readout slot", () => {
    for (const tier of ["canvas", "sunken", "inset", "card", "elevated"])
      expect(html).toContain(`data-readout="${tier}"`);
    expect(css).toContain(
      ".pv-surface-inset { background: var(--sd-surface-inset);",
    );
  });

  it("defect 4: numeric Desk columns are right-aligned tabular figures", () => {
    expect(css).toContain(
      ".pv-num { text-align: right; font-variant-numeric: tabular-nums; }",
    );
    expect(html).toContain(
      '<th class="pv-num">Value</th><th class="pv-num">Change</th>',
    );
    expect(html.match(/<td class="pv-num pv-mono">/gu)).toHaveLength(
      SAMPLE_ROWS.length * 2,
    );
  });

  it("defect 5: status tone panels stretch to equal height; explicit density delta badge", () => {
    expect(css).toMatch(/\.pv-matrix \{[^}]*align-items: stretch;/u);
    expect(css).toContain(".pv-matrix > .pv-tile { height: 100%;");
    expect(html).toContain('id="pv-density-delta"');
    expect(html).toContain('data-density-row="comfortable"');
    expect(html).toContain('data-density-row="compact"');
    expect(renderVariantsCss()).toContain(
      ".pv-force-compact .pv-density-row { height: 28px; }",
    );
  });

  it("sticky control bar uses tokens only (z-index, background, border)", () => {
    const bar = /\.pv-bar \{([^}]*)\}/u.exec(css)?.[1] ?? "";
    expect(bar).toContain("position: sticky; top: 0;");
    expect(bar).toContain("z-index: var(--sd-z-sticky-header)");
    expect(bar).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(/iu);
  });

  it("token labels are copy buttons and shortcut hints t / d / s / r are shown", () => {
    const tokens = [...html.matchAll(/data-token="(--sd-[a-z0-9-]+)"/gu)].map(
      (m) => m[1],
    );
    expect(tokens.length).toBeGreaterThanOrEqual(20);
    expect(tokens).toContain("--sd-surface-inset");
    for (const k of ["t", "d", "s", "r"])
      expect(html).toContain(`<kbd>${k}</kbd>`);
    expect(html).toContain('id="pv-live" role="status" aria-live="polite"');
  });

  it("preview chrome carries zero raw hex and zero rgba()", () => {
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/iu);
    expect(css).not.toMatch(/rgba?\(/u);
  });
});

describe("audit rejects regressions", () => {
  it("network APIs, external URLs, webfonts and dynamic imports", () => {
    expect(
      rules(withFile("app.js", `${bundle.get("app.js")}\nfetch("/x");`)),
    ).toContain("network:fetch");
    expect(
      rules(withFile("app.js", `${bundle.get("app.js")}\nnew WebSocket("x");`)),
    ).toContain("network:websocket");
    expect(
      rules(withFile("app.js", `${bundle.get("app.js")}\nimport("./x.js");`)),
    ).toContain("network:dynamic-import");
    expect(
      rules(withFile("variants.css", `${css}\n@font-face { font-family: x; }`)),
    ).toContain("network:font-face");
    expect(
      rules(
        withFile(
          "index.html",
          html.replace(
            "</body>",
            `<img src="${"https:"}//example.test/x.png"></body>`,
          ),
        ),
      ),
    ).toContain("network:external-url");
  });

  it("a CSP without connect-src 'none' or font-src 'none'", () => {
    const headers = bundle.get("_headers")!;
    expect(
      rules(
        withFile(
          "_headers",
          headers.replace("connect-src 'none'", "connect-src *"),
        ),
      ),
    ).toContain("headers:connect-src-none");
    expect(
      rules(withFile("_headers", headers.replace("font-src 'none'; ", ""))),
    ).toContain("headers:font-src-none");
  });

  it("secrets, emails, raw IPs and the blocked brand string", () => {
    const mark = ["D", "O", "D"].join("");
    expect(
      rules(withFile("index.html", `${html}<p>ops${"@"}example.com</p>`)),
    ).toContain("pii:email");
    expect(rules(withFile("index.html", `${html}<p>10.2.3.4</p>`))).toContain(
      "ip:non-loopback-ipv4",
    );
    expect(rules(withFile("index.html", `${html}<p>${mark}</p>`))).toContain(
      "brand:blocked-string",
    );
  });

  it("each PR 1 hook is enforced", () => {
    expect(REQUIRED_HOOKS.map(([r]) => r)).toEqual([
      "hook:sticky-bar",
      "hook:tabular-nums",
      "hook:numeric-column",
      "hook:stretch-panels",
      "hook:density-delta",
      "hook:surface-readout",
      "hook:copy-tokens",
      "hook:shortcuts",
      "hook:live-audit",
      "hook:states-matrix",
      "hook:stress-svg",
      "hook:compare",
      "hook:cvd-filters",
      "hook:reduced-motion",
      "hook:viewport-presets",
    ]);
    expect(
      rules(
        withFile(
          "variants.css",
          css.replace("position: sticky; top: 0;", "position: static;"),
        ),
      ),
    ).toContain("hook:sticky-bar");
    expect(
      rules(
        withFile(
          "app.js",
          bundle.get("app.js")!.replace('case "s":', 'case "q":'),
        ),
      ),
    ).toContain("hook:shortcuts");
    expect(
      rules(
        withFile("index.html", html.replace('id="pv-density-delta"', 'id="x"')),
      ),
    ).toContain("hook:density-delta");
  });

  it("unexpected or missing files", () => {
    expect(rules(withFile("data.json", "{}"))).toContain(
      "layout:unexpected-file",
    );
    const missing = new Map(bundle);
    missing.delete("_headers");
    expect(rules(missing)).toContain("layout:missing-file");
  });
});
