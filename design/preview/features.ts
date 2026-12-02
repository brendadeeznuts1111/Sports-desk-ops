/**
 * @file design/preview/features.ts
 * @description Design-preview PR 2 sections, rendered by design/preview/preview.ts:
 *  1. interactive states matrix (default / hover / focus-visible / active / disabled /
 *     selected / error) for buttons, inputs, chips, toggles and table rows: live elements
 *     plus pinned specimens (`data-pin`), so focus rings, disabled contrast and error
 *     borders sit side by side in every theme x density;
 *  2. ops stress-test rows (ultra-long ellipsis labels, signed tabular deltas, SLA / risk /
 *     tier / CAS pills, container-query wrapping) with inline SVG sparklines and a diverging
 *     bar chart painted with `var(--sd-*)` presentation attributes only;
 *  3. `#compare=` split-view chrome (same-origin panes, see client.js);
 *  4. CVD `<feColorMatrix>` filters (Machado, Oliveira & Fernandes 2009, severity 1.0, applied
 *     in linearRGB) + achromatopsia (Rec. 709 luminance) and the reduced-motion indicator;
 *  5. viewport width presets for the preview stage.
 *
 * Everything is synthetic, deterministic and token-styled (zero raw hex, zero rgba()).
 */

export const INTERACTIVE_STATES = [
  "default",
  "hover",
  "focus-visible",
  "active",
  "disabled",
  "selected",
  "error",
] as const;
export type InteractiveState = (typeof INTERACTIVE_STATES)[number];
export const INTERACTIVE_COMPONENTS = [
  "button",
  "input",
  "chip",
  "toggle",
  "row",
] as const;
export type InteractiveComponent = (typeof INTERACTIVE_COMPONENTS)[number];

/** `#compare=` presets offered in the control bar (any valid pair also parses). */
export const COMPARE_PRESETS = [
  "dark,light",
  "dark,high-contrast",
  "light,high-contrast",
  "dark:comfortable,dark:compact",
] as const;
export const CVD_MODES = [
  "none",
  "protanopia",
  "deuteranopia",
  "tritanopia",
  "achromatopsia",
] as const;
export type CvdMode = (typeof CVD_MODES)[number];
export const VIEWPORT_PRESETS = ["full", "1280", "768", "390"] as const;
export const MOTION_MODES = ["full", "reduced"] as const;

type Matrix3 = readonly [
  readonly [number, number, number],
  readonly [number, number, number],
  readonly [number, number, number],
];
/**
 * Linear-RGB simulation matrices. Protanopia / deuteranopia / tritanopia: Machado, Oliveira
 * and Fernandes (2009), severity 1.0. Achromatopsia: Rec. 709 / sRGB relative luminance.
 */
export const CVD_MATRICES: Readonly<Record<Exclude<CvdMode, "none">, Matrix3>> =
  {
    protanopia: [
      [0.152286, 1.052583, -0.204868],
      [0.114503, 0.786281, 0.099216],
      [-0.003882, -0.048116, 1.051998],
    ],
    deuteranopia: [
      [0.367322, 0.860646, -0.227968],
      [0.280085, 0.672501, 0.047413],
      [-0.01182, 0.04294, 0.968881],
    ],
    tritanopia: [
      [1.255528, -0.076749, -0.178779],
      [-0.078411, 0.930809, 0.147602],
      [0.004733, 0.691367, 0.3039],
    ],
    achromatopsia: [
      [0.2126, 0.7152, 0.0722],
      [0.2126, 0.7152, 0.0722],
      [0.2126, 0.7152, 0.0722],
    ],
  };

/** 4x5 `<feColorMatrix type="matrix">` values (RGB rows + identity alpha row). */
export function feColorMatrixValues(m: Matrix3): string {
  return [...m.map((row) => [...row, 0, 0]), [0, 0, 0, 1, 0]]
    .map((row) => row.join(" "))
    .join("  ");
}

/** Hidden inline `<svg><defs>` with one filter per CVD mode (`url(#pv-cvd-<mode>)`). */
export function renderCvdDefs(): string {
  const filters = (
    Object.keys(CVD_MATRICES) as (keyof typeof CVD_MATRICES)[]
  ).map(
    (mode) =>
      `        <filter id="pv-cvd-${mode}" color-interpolation-filters="linearRGB"><feColorMatrix type="matrix" values="${feColorMatrixValues(CVD_MATRICES[mode])}" /></filter>`,
  );
  return [
    '    <svg class="pv-defs" width="0" height="0" aria-hidden="true" focusable="false">',
    "      <defs>",
    ...filters,
    "      </defs>",
    "    </svg>",
  ].join("\n");
}

// ── 1. Interactive states matrix ─────────────────────────────────────────────

const pinAttrs = (state: InteractiveState): string => {
  if (state === "default") return ' data-pin="default"';
  if (state === "disabled") return ' data-pin="disabled" aria-disabled="true"';
  if (state === "selected") return ' data-pin="selected"';
  if (state === "error") return ' data-pin="error" aria-invalid="true"';
  return ` data-pin="${state}"`;
};

/** One pinned specimen (inert: never focusable, state comes from `data-pin`). */
export function renderSpecimen(
  component: InteractiveComponent,
  state: InteractiveState,
): string {
  const pin = pinAttrs(state);
  const sel = state === "selected";
  switch (component) {
    case "button":
      return `<button type="button" class="pv-ix-btn" inert${pin}${sel ? ' aria-pressed="true"' : ""}${state === "disabled" ? " disabled" : ""}>Action</button>`;
    case "input":
      return `<input class="pv-ix-input" inert${pin} value="${state === "error" ? "12x" : "1,240"}" aria-label="${state} input specimen" readonly${state === "disabled" ? " disabled" : ""} />`;
    case "chip":
      return `<span class="pv-chip pv-ix-chip pv-status-info" data-size="md" inert${pin}>info</span>`;
    case "toggle":
      return `<button type="button" class="pv-ix-toggle" role="switch" aria-checked="${sel ? "true" : "false"}" aria-label="${state} toggle specimen" inert${pin}${state === "disabled" ? " disabled" : ""}></button>`;
    case "row":
      return `<table class="pv-ix-table"><tbody><tr class="pv-ix-row" inert${pin}${sel ? ' aria-selected="true"' : ""}><td>Row</td><td class="pv-mono pv-num">-3.25</td></tr></tbody></table>`;
  }
}

/** Real, focusable element for the "live" column (client.js wires the behaviour). */
export function renderLiveElement(component: InteractiveComponent): string {
  switch (component) {
    case "button":
      return '<button type="button" class="pv-ix-btn" data-ix-live="button" aria-pressed="false">Action</button>';
    case "input":
      return '<input class="pv-ix-input" data-ix-live="input" value="1,240" inputmode="decimal" aria-label="Live numeric input (letters mark it invalid)" aria-invalid="false" />';
    case "chip":
      return '<button type="button" class="pv-chip pv-ix-chip pv-status-info" data-size="md" data-ix-live="chip" aria-pressed="false">info</button>';
    case "toggle":
      return '<button type="button" class="pv-ix-toggle" role="switch" data-ix-live="toggle" aria-checked="false" aria-label="Live toggle"></button>';
    case "row":
      return '<table class="pv-ix-table" role="grid" aria-label="Live row"><tbody><tr class="pv-ix-row" data-ix-live="row" tabindex="0" aria-selected="false"><td>Row</td><td class="pv-mono pv-num">-3.25</td></tr></tbody></table>';
  }
}

export function renderStatesMatrix(): string {
  const head = ["component", "live", ...INTERACTIVE_STATES]
    .map((h) => `<th scope="col">${h}</th>`)
    .join("");
  const rows = INTERACTIVE_COMPONENTS.map(
    (c) =>
      `              <tr data-ix-component="${c}"><th scope="row">${c}</th><td>${renderLiveElement(c)}</td>${INTERACTIVE_STATES.map(
        (s) => `<td data-ix-state="${s}">${renderSpecimen(c, s)}</td>`,
      ).join("")}</tr>`,
  ).join("\n");
  return `      <section class="pv-section" aria-labelledby="pv-states">
        <h2 id="pv-states">Interactive states (${INTERACTIVE_STATES.length}) x components (${INTERACTIVE_COMPONENTS.length})</h2>
        <p class="pv-muted">The live column is real (hover, Tab for ${'<span class="pv-mono">:focus-visible</span>'}, press, click to select, type a letter for error); the other columns are pinned specimens. Focus ring ${'<button type="button" class="pv-token pv-mono" data-token="--sd-focus-ring" title="Copy var(--sd-focus-ring)">--sd-focus-ring</button>'}, error border ${'<button type="button" class="pv-token pv-mono" data-token="--sd-state-danger" title="Copy var(--sd-state-danger)">--sd-state-danger</button>'}.</p>
        <div class="pv-ix-meta">
          <span class="pv-motion" aria-hidden="true"><span class="pv-motion-track"><span class="pv-motion-dot" id="pv-motion-dot"></span></span></span>
          <span class="pv-mono" id="pv-motion-readout">motion: (needs JavaScript)</span>
          <span class="pv-mono pv-readout" id="pv-ix-readout">state contrast: (needs JavaScript)</span>
        </div>
        <div class="pv-scroll">
          <table class="pv-states" id="pv-states-matrix">
            <thead><tr>${head}</tr></thead>
            <tbody>
${rows}
            </tbody>
          </table>
        </div>
      </section>`;
}

// ── 2. Ops stress-test rows + inline SVG ─────────────────────────────────────

export const SLA_TONES = ["fresh", "warn", "stale", "poison"] as const;
export const CAS_TONES = [
  "committed",
  "retry",
  "conflict",
  "quarantined",
] as const;
export const RISK_TONES = [
  "watch",
  "elevated",
  "exposure",
  "retained",
] as const;
export const TIER_TONES = ["alert", "blocked", "gateway", "retail"] as const;

export interface StressRow {
  readonly label: string;
  readonly group: string;
  readonly value: string;
  readonly delta: string;
  readonly sla: (typeof SLA_TONES)[number];
  readonly risk: (typeof RISK_TONES)[number];
  readonly tier: (typeof TIER_TONES)[number];
  readonly cas: (typeof CAS_TONES)[number];
  readonly series: readonly number[];
}

const LONG_TAILS = [
  "with an ultra long placeholder label that must truncate with an ellipsis instead of pushing the numeric columns",
  "short",
  "carrying a second extremely long synthetic description so narrow panes prove the wrap and ellipsis rules",
  "mid length placeholder",
] as const;
const VALUES = [
  "1,234,567.89",
  "-98,765.43",
  "0.00",
  "12.50",
  "-1,000,000.00",
  "7",
  "88,888.08",
  "-0.01",
] as const;
const DELTAS = [
  "+12.5%",
  "-3.25%",
  "+104.0%",
  "-18.50%",
  "+0.01%",
  "-99.99%",
  "+1,000.0%",
  "0.00%",
] as const;

/** Deterministic 12-point synthetic series (no randomness: integer sine mix). */
export function syntheticSeries(seed: number, points = 12): number[] {
  return Array.from({ length: points }, (_, i) =>
    Math.round(
      50 +
        30 * Math.sin((i + seed) * 0.9) +
        12 * Math.cos((i * (seed + 2)) / 3) +
        (seed % 2 === 0 ? i * 2 : -i * 2),
    ),
  );
}

export const STRESS_ROWS: readonly StressRow[] = Array.from(
  { length: 8 },
  (_, i): StressRow => ({
    label: `Synthetic stress row ${String(i + 1).padStart(2, "0")} ${LONG_TAILS[i % LONG_TAILS.length]}`,
    group: `Example group ${(i % 4) + 1}`,
    value: VALUES[i]!,
    delta: DELTAS[i]!,
    sla: SLA_TONES[i % SLA_TONES.length]!,
    risk: RISK_TONES[(i + 1) % RISK_TONES.length]!,
    tier: TIER_TONES[(i + 2) % TIER_TONES.length]!,
    cas: CAS_TONES[(i + 3) % CAS_TONES.length]!,
    series: syntheticSeries(i + 1),
  }),
);

/** `points` for a polyline fitting `series` into width x height (1px inset). */
export function sparklinePoints(
  series: readonly number[],
  width: number,
  height: number,
): string {
  const min = Math.min(...series);
  const max = Math.max(...series);
  const span = max - min || 1;
  const step = series.length > 1 ? (width - 2) / (series.length - 1) : 0;
  return series
    .map(
      (v, i) =>
        `${(1 + i * step).toFixed(1)},${(1 + (height - 2) * (1 - (v - min) / span)).toFixed(1)}`,
    )
    .join(" ");
}

/** Inline sparkline: stroke/fill are `var(--sd-*)` presentation attributes. */
export function renderSparkline(
  series: readonly number[],
  label: string,
): string {
  const w = 96;
  const h = 24;
  const first = series[0] ?? 0;
  const last = series.at(-1) ?? 0;
  const token = last >= first ? "--sd-state-ok" : "--sd-state-danger";
  const pts = sparklinePoints(series, w, h);
  const [lx, ly] = (pts.split(" ").at(-1) ?? "0,0").split(",");
  return `<svg class="pv-spark" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="${label}: ${series.length} synthetic points, min ${Math.min(...series)}, max ${Math.max(...series)}, last ${last} (${last >= first ? "up" : "down"})"><line x1="0" y1="${h - 0.5}" x2="${w}" y2="${h - 0.5}" stroke="var(--sd-border-subtle)" stroke-width="1" /><polyline points="${pts}" fill="none" stroke="var(${token})" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round" /><circle cx="${lx}" cy="${ly}" r="2" fill="var(${token})" /></svg>`;
}

/** Signed percentage of a delta string (`+12.5%` -> 12.5). */
export const deltaValue = (delta: string): number =>
  Number(delta.replace(/[%,+]/gu, ""));

/** Diverging horizontal bar chart of the row deltas (log-scaled, zero axis centred). */
export function renderDeltaBars(rows: readonly StressRow[]): string {
  const w = 320;
  const rowH = 18;
  const h = rows.length * rowH + 8;
  const mid = w / 2;
  const scale = (v: number): number =>
    (Math.log10(1 + Math.abs(v)) / Math.log10(1 + 1000)) * (mid - 56);
  const bars = rows
    .map((r, i) => {
      const v = deltaValue(r.delta);
      const len = Math.max(v === 0 ? 0 : 1, scale(v));
      const y = 4 + i * rowH;
      const x = v >= 0 ? mid : mid - len;
      const token =
        v > 0
          ? "--sd-state-ok"
          : v < 0
            ? "--sd-state-danger"
            : "--sd-text-muted";
      const tx = v >= 0 ? mid + len + 4 : mid - len - 4;
      return `<g><title>${r.label.slice(0, 24)}: ${r.delta}</title><rect x="0" y="${y}" width="${w}" height="${rowH - 4}" fill="var(--sd-surface-inset)" /><rect x="${x.toFixed(1)}" y="${y}" width="${len.toFixed(1)}" height="${rowH - 4}" rx="2" fill="var(${token})" /><text x="${tx.toFixed(1)}" y="${y + rowH - 8}" font-size="10" text-anchor="${v >= 0 ? "start" : "end"}" fill="var(--sd-text-secondary)" font-family="var(--sd-font-mono)">${r.delta}</text></g>`;
    })
    .join("");
  return `<svg class="pv-bars" viewBox="0 0 ${w} ${h}" width="100%" preserveAspectRatio="xMidYMin meet" role="img" aria-label="Synthetic delta by stress row: ${rows.map((r) => r.delta).join(", ")} (log scale, zero axis centred)"><line x1="${mid}" y1="0" x2="${mid}" y2="${h}" stroke="var(--sd-border-strong)" stroke-width="1" />${bars}</svg>`;
}

const pill = (family: string, tone: string): string =>
  `<span class="pv-pill pv-pill-${family}-${tone}" data-pill="${family}">${family} ${tone}</span>`;

export function renderStressSection(): string {
  const rows = STRESS_ROWS.map(
    (r, i) =>
      `              <tr data-stress-row="${i + 1}"><td class="pv-stress-label" title="${r.label}">${r.label}</td><td class="pv-stress-group">${r.group}</td><td class="pv-mono pv-num">${r.value}</td><td class="pv-mono pv-num" data-sign="${r.delta.startsWith("-") ? "neg" : r.delta.startsWith("+") ? "pos" : "zero"}">${r.delta}</td><td class="pv-stress-pills">${pill("sla", r.sla)}${pill("risk", r.risk)}${pill("tier", r.tier)}${pill("cas", r.cas)}</td><td class="pv-stress-trend">${renderSparkline(r.series, `Trend for stress row ${String(i + 1).padStart(2, "0")}`)}</td></tr>`,
  ).join("\n");
  return `      <section class="pv-section" aria-labelledby="pv-stress">
        <h2 id="pv-stress">Ops stress test (${STRESS_ROWS.length} synthetic rows, SLA / risk / tier / CAS pills, inline SVG)</h2>
        <p class="pv-muted">Ellipsis labels, signed tabular deltas and pills; below 640px of stage width the rows wrap into cards (container query). Sparklines and bars paint with var(--sd-*) only.</p>
        <div class="pv-stress-wrap">
          <table class="pv-stress" id="pv-stress-table">
            <colgroup><col class="pv-col-label" /><col class="pv-col-group" /><col class="pv-col-num" /><col class="pv-col-num" /><col class="pv-col-pills" /><col class="pv-col-trend" /></colgroup>
            <thead><tr><th>Label</th><th>Group</th><th class="pv-num">Value</th><th class="pv-num">Delta</th><th>SLA / risk / tier / CAS</th><th>Trend</th></tr></thead>
            <tbody>
${rows}
            </tbody>
          </table>
        </div>
        <div class="pv-surface-card pv-tile pv-chart">
          <strong>Delta by row (diverging, log scale)</strong>
          ${renderDeltaBars(STRESS_ROWS)}
        </div>
      </section>`;
}

// ── Stylesheet ───────────────────────────────────────────────────────────────

/** Selector for a component state: the real pseudo-class plus its pinned specimen. */
export function stateSelector(base: string, state: InteractiveState): string {
  switch (state) {
    case "default":
      return base;
    case "hover":
      return `${base}:hover:not(:disabled):not([aria-disabled="true"]), ${base}[data-pin="hover"]`;
    case "focus-visible":
      return `${base}:focus-visible, ${base}[data-pin="focus-visible"]`;
    case "active":
      return `${base}:active:not(:disabled):not([aria-disabled="true"]), ${base}[data-pin="active"]`;
    case "disabled":
      return `${base}:disabled, ${base}[aria-disabled="true"], ${base}[data-pin="disabled"]`;
    case "selected":
      return `${base}[aria-pressed="true"], ${base}[aria-selected="true"], ${base}[aria-checked="true"], ${base}[data-pin="selected"]`;
    case "error":
      return `${base}[aria-invalid="true"], ${base}[data-pin="error"]`;
  }
}

const FOCUS =
  "outline: var(--sd-layout-focus-ring-width) solid var(--sd-focus-ring); outline-offset: var(--sd-layout-focus-ring-offset);";
const T = "var(--sd-motion-drawer-transition)";

/** Per-component state declarations (tokens only). */
export const STATE_STYLES: Readonly<
  Record<InteractiveComponent, Readonly<Record<InteractiveState, string>>>
> = {
  button: {
    default: `font: inherit; background: var(--sd-surface-elevated); color: var(--sd-text-primary); border: var(--sd-layout-border-interactive-width) solid var(--sd-border-strong); border-radius: var(--sd-layout-radius-badge); padding: 4px 12px; cursor: pointer; transition: background-color ${T} ease, border-color ${T} ease, transform ${T} ease;`,
    hover: "background: var(--sd-surface-hover); color: var(--sd-text-hover);",
    "focus-visible": FOCUS,
    active:
      "background: var(--sd-surface-raised); border-color: var(--sd-border-emphasis); transform: translateY(1px);",
    disabled:
      "background: var(--sd-surface-backdrop); color: var(--sd-text-muted); border-color: var(--sd-border-subtle); cursor: not-allowed; transform: none;",
    selected:
      "background: var(--sd-surface-selected); border-color: var(--sd-state-accent); color: var(--sd-text-primary);",
    error:
      "border-color: var(--sd-state-danger); box-shadow: inset 0 0 0 1px var(--sd-state-danger);",
  },
  input: {
    default: `font: inherit; font-family: var(--sd-font-mono); width: 88px; background: var(--sd-surface-inset); color: var(--sd-text-primary); border: var(--sd-layout-border-interactive-width) solid var(--sd-border-strong); border-radius: var(--sd-layout-radius-badge); padding: 4px 8px; text-align: right; font-variant-numeric: tabular-nums; transition: border-color ${T} ease;`,
    hover: "border-color: var(--sd-border-emphasis);",
    "focus-visible": `${FOCUS} border-color: var(--sd-focus-ring);`,
    active: "border-color: var(--sd-state-accent);",
    disabled:
      "background: var(--sd-surface-backdrop); color: var(--sd-text-muted); border-color: var(--sd-border-subtle); cursor: not-allowed;",
    selected:
      "border-color: var(--sd-state-accent); background: var(--sd-surface-selected);",
    error:
      "border-color: var(--sd-state-danger); box-shadow: inset 0 0 0 1px var(--sd-state-danger);",
  },
  chip: {
    default: `cursor: pointer; font-family: inherit; transition: background-color ${T} ease;`,
    hover: "background: color-mix(in srgb, currentColor 24%, transparent);",
    "focus-visible": FOCUS,
    active:
      "background: color-mix(in srgb, currentColor 32%, transparent); transform: translateY(1px);",
    disabled:
      "color: var(--sd-text-muted); cursor: not-allowed; transform: none;",
    selected:
      "background: color-mix(in srgb, currentColor 32%, transparent); box-shadow: 0 0 0 1px var(--sd-state-accent);",
    error: "color: var(--sd-state-danger);",
  },
  toggle: {
    default: `position: relative; width: 36px; height: 20px; padding: 0; border-radius: 999px; border: var(--sd-layout-border-interactive-width) solid var(--sd-border-strong); background: var(--sd-surface-inset); cursor: pointer; transition: background-color ${T} ease, border-color ${T} ease;`,
    hover:
      "border-color: var(--sd-border-emphasis); background: var(--sd-surface-hover);",
    "focus-visible": FOCUS,
    active: "background: var(--sd-surface-raised);",
    disabled:
      "background: var(--sd-surface-backdrop); border-color: var(--sd-border-subtle); cursor: not-allowed;",
    selected:
      "background: var(--sd-state-accent); border-color: var(--sd-state-accent);",
    error:
      "border-color: var(--sd-state-danger); box-shadow: 0 0 0 1px var(--sd-state-danger);",
  },
  row: {
    default: `background: var(--sd-surface-card); color: var(--sd-text-primary); cursor: pointer; transition: background-color ${T} ease;`,
    hover: "background: var(--sd-surface-row-hover);",
    "focus-visible": `${FOCUS} outline-offset: -2px;`,
    active: "background: var(--sd-surface-raised);",
    disabled:
      "background: var(--sd-surface-backdrop); color: var(--sd-text-muted); cursor: not-allowed;",
    selected:
      "background: var(--sd-surface-selected); box-shadow: inset 3px 0 0 var(--sd-state-accent);",
    error:
      "box-shadow: inset 3px 0 0 var(--sd-state-danger); color: var(--sd-state-danger);",
  },
};
const COMPONENT_SELECTORS: Readonly<Record<InteractiveComponent, string>> = {
  button: ".pv-ix-btn",
  input: ".pv-ix-input",
  chip: ".pv-ix-chip",
  toggle: ".pv-ix-toggle",
  row: ".pv-ix-row",
};

const pillTones = (
  family: string,
  tones: readonly string[],
  withBg: boolean,
): string[] =>
  tones.map((t) =>
    withBg
      ? `.pv-pill-${family}-${t} { color: var(--sd-${family}-${t}); background: var(--sd-${family}-${t}-bg); border-color: var(--sd-${family}-${t}-border); }`
      : `.pv-pill-${family}-${t} { color: var(--sd-${family}-${t}); }`,
  );

export function renderFeaturesCss(): string {
  const states: string[] = [];
  for (const c of INTERACTIVE_COMPONENTS)
    for (const s of INTERACTIVE_STATES)
      states.push(
        `${stateSelector(COMPONENT_SELECTORS[c], s)} { ${STATE_STYLES[c][s]} }`,
      );
  return [
    "",
    "/* ── PR 2: preview stage, viewport presets, compare panes, CVD filters ── */",
    ".pv-defs { position: absolute; width: 0; height: 0; overflow: hidden; }",
    ".pv-stage { overflow-x: auto; }",
    ".pv-frame { margin: 0 auto; box-sizing: border-box; container-type: inline-size; container-name: pv-stage; }",
    '.pv-stage:not([data-vw="full"]) .pv-frame { border: 1px solid var(--sd-border-strong); border-radius: var(--sd-layout-radius-card); margin-top: 16px; margin-bottom: 16px; }',
    '.pv-stage[data-vw="1280"] .pv-frame, .pv-stage[data-vw="1280"] .pv-pane { width: 1280px; }',
    '.pv-stage[data-vw="768"] .pv-frame, .pv-stage[data-vw="768"] .pv-pane { width: 768px; }',
    '.pv-stage[data-vw="390"] .pv-frame, .pv-stage[data-vw="390"] .pv-pane { width: 390px; }',
    ...CVD_MODES.filter((m) => m !== "none").map(
      (m) => `.pv-stage[data-cvd="${m}"] { filter: url(#pv-cvd-${m}); }`,
    ),
    ".pv-compare { display: flex; gap: 12px; padding: 12px; justify-content: center; align-items: stretch; }",
    ".pv-compare[hidden], .pv-frame[hidden] { display: none; }",
    '.pv-stage[data-vw="full"] .pv-pane { flex: 1 1 0; min-width: 0; }',
    ".pv-pane { margin: 0; display: grid; gap: 6px; box-sizing: border-box; flex: 0 0 auto; }",
    ".pv-pane figcaption { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; font-size: 12px; color: var(--sd-text-secondary); }",
    ".pv-pane iframe { width: 100%; height: 78vh; min-height: 480px; border: 1px solid var(--sd-border-strong); border-radius: var(--sd-layout-radius-card); background: var(--sd-surface-bg); box-sizing: border-box; }",
    ':root[data-embed="pane"] .pv-bar { display: none; }',
    ':root[data-embed="pane"] .pv-main { padding-top: 8px; }',
    ".pv-controls select { font: inherit; background: var(--sd-surface-elevated); color: var(--sd-text-primary); border: 1px solid var(--sd-border-strong); border-radius: 4px; padding: 2px 6px; }",
    ".pv-controls select:focus-visible, .pv-controls input:focus-visible { outline: 2px solid var(--sd-focus-ring); outline-offset: 2px; }",
    "",
    "/* ── PR 2: reduced motion (preview toggle + OS preference) ── */",
    "@keyframes pv-motion-slide { from { transform: translateX(0); } to { transform: translateX(40px); } }",
    ".pv-ix-meta { display: flex; flex-wrap: wrap; gap: 8px 16px; align-items: center; }",
    ".pv-motion-track { display: inline-block; width: 52px; height: 12px; border: 1px solid var(--sd-border-subtle); border-radius: 999px; background: var(--sd-surface-inset); position: relative; vertical-align: middle; }",
    ".pv-motion-dot { position: absolute; top: 1px; left: 1px; width: 8px; height: 8px; border-radius: 999px; background: var(--sd-state-accent); animation: pv-motion-slide var(--sd-motion-pulse-critical-period) ease-in-out infinite alternate; }",
    ':root[data-reduced-motion="true"] *, :root[data-reduced-motion="true"] *::before, :root[data-reduced-motion="true"] *::after { animation: none !important; transition: none !important; scroll-behavior: auto !important; }',
    "@media (prefers-reduced-motion: reduce) { .pv-motion-dot { animation: none; } }",
    "",
    "/* ── PR 2: interactive states matrix (live + pinned specimens) ── */",
    ".pv-scroll { overflow-x: auto; }",
    ".pv-states { border-collapse: collapse; width: 100%; }",
    ".pv-states th, .pv-states td { padding: 8px; border-bottom: 1px solid var(--sd-border-subtle); text-align: left; vertical-align: middle; white-space: nowrap; }",
    ".pv-states thead th { color: var(--sd-text-muted); font-size: 12px; font-weight: 600; }",
    ".pv-ix-table { border-collapse: collapse; min-width: 96px; }",
    ".pv-ix-table td { padding: 4px 8px; border-bottom: 1px solid var(--sd-border-subtle); }",
    '.pv-ix-toggle::after { content: ""; position: absolute; top: 2px; left: 2px; width: 14px; height: 14px; border-radius: 999px; background: var(--sd-text-secondary); transition: transform var(--sd-motion-drawer-transition) ease; }',
    '.pv-ix-toggle[aria-checked="true"]::after, .pv-ix-toggle[data-pin="selected"]::after { transform: translateX(16px); background: var(--sd-text-on-accent); }',
    '.pv-ix-toggle:disabled::after, .pv-ix-toggle[data-pin="disabled"]::after { background: var(--sd-text-muted); }',
    ...states,
    "",
    "/* ── PR 2: ops stress rows, pills, inline SVG ── */",
    ".pv-stress-wrap { overflow-x: auto; }",
    ".pv-stress { border-collapse: collapse; width: 100%; table-layout: fixed; }",
    ".pv-stress th, .pv-stress td { padding: 6px 8px; border-bottom: 1px solid var(--sd-border-subtle); text-align: left; vertical-align: middle; }",
    ".pv-stress th.pv-num, .pv-stress td.pv-num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }",
    ".pv-col-label { width: 30%; } .pv-col-group { width: 13%; } .pv-col-num { width: 12%; } .pv-col-pills { width: 21%; } .pv-col-trend { width: 112px; }",
    ".pv-stress-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }",
    ".pv-stress-group { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--sd-text-secondary); }",
    '.pv-stress td[data-sign="pos"] { color: var(--sd-state-ok); }',
    '.pv-stress td[data-sign="neg"] { color: var(--sd-state-danger); }',
    '.pv-stress td[data-sign="zero"] { color: var(--sd-text-muted); }',
    ".pv-stress-pills { display: flex; flex-wrap: wrap; gap: 4px; }",
    ".pv-pill { display: inline-flex; align-items: center; border: 1px solid currentColor; border-radius: 999px; padding: 0 6px; font-size: 11px; line-height: 1.5; white-space: nowrap; background: color-mix(in srgb, currentColor 12%, transparent); }",
    ...pillTones("sla", SLA_TONES, true),
    ...pillTones("cas", CAS_TONES, true),
    ...pillTones("risk", RISK_TONES, false),
    ...pillTones("tier", TIER_TONES, false),
    ".pv-spark { display: block; overflow: visible; }",
    ".pv-chart { gap: 8px; }",
    ".pv-bars { display: block; max-width: 640px; }",
    "@container pv-stage (max-width: 640px) {",
    "  .pv-stress, .pv-stress tbody { display: block; }",
    "  .pv-stress colgroup, .pv-stress thead { display: none; }",
    "  .pv-stress tr { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 2px 8px; padding: 8px 0; border-bottom: 1px solid var(--sd-border-subtle); }",
    "  .pv-stress td { border-bottom: 0; padding: 0 4px; }",
    "  .pv-stress-label { grid-column: 1 / -1; }",
    "  .pv-stress-pills { grid-column: 1 / -1; }",
    "}",
    "",
  ].join("\n");
}
