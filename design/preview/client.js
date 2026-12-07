/**
 * @file design/preview/client.js
 * @description Browser runtime for the static design preview (served as `app.js`,
 * `<script type="module">`). Pure client-side: it only toggles `data-theme` /
 * `data-density` on `<html>`, reads `getComputedStyle()`, the URL hash, optional
 * `localStorage`, and the clipboard on click. It makes zero network requests
 * (the page ships `connect-src 'none'`).
 *
 * The colour maths (WCAG 2.1 relative luminance / contrast, OKLCH, CIEDE2000) and
 * the keyboard-shortcut guard are exported as pure functions so
 * tests/design_preview_client.test.ts can pin them against lib/validation/token_validator.ts.
 *
 * PR 2 adds (pure helpers exported for tests/design_preview_features.test.ts):
 *  - `#compare=a,b` split view: two same-origin iframe panes of this page, each loaded with
 *    `#embed=pane&theme=…&density=…`, so every `:root[data-theme]` / `:root[data-density]`
 *    rule applies to its own document and nothing bleeds between panes;
 *  - CVD filter (`data-cvd` on the stage), reduced motion (`data-reduced-motion` on <html>)
 *    and viewport width presets (`data-vw` on the stage); `r` resets all of them.
 */

export const THEMES = /** @type {const} */ (["dark", "light", "high-contrast"]);
export const DENSITIES = /** @type {const} */ (["comfortable", "compact"]);
export const SIZES = /** @type {const} */ (["sm", "md", "lg"]);
/** Mirrors design/preview/features.ts (tests pin the two lists together). */
export const VIEWPORTS = /** @type {const} */ (["full", "1280", "768", "390"]);
export const CVD_MODES = /** @type {const} */ ([
  "none",
  "protanopia",
  "deuteranopia",
  "tritanopia",
  "achromatopsia",
]);
export const MOTION_MODES = /** @type {const} */ (["full", "reduced"]);
export const DEFAULTS = Object.freeze({
  theme: "dark",
  density: "comfortable",
  size: "md",
  compare: "",
  cvd: "none",
  motion: "full",
  vw: "full",
});
/** Axes PR 1 mirrors into the hash unconditionally; the PR 2 axes appear only when not default. */
export const BASE_AXES = /** @type {const} */ (["theme", "density", "size"]);
export const EXTRA_AXES = /** @type {const} */ ([
  "compare",
  "cvd",
  "motion",
  "vw",
]);
/** Mirrors packages/ui/src/theme.ts and density.ts storage keys (PR 2 axes are not persisted). */
export const STORAGE_KEYS = Object.freeze({
  theme: "sd-theme",
  density: "sd-density",
  size: "",
  compare: "",
  cvd: "",
  motion: "",
  vw: "",
});

/** Audit floors shown on the live badges (pass / warn). */
export const AUDIT = Object.freeze({
  /** WCAG 2.1 AAA body text; the high-contrast theme must meet it. */
  textAAA: 7,
  /** WCAG 2.1 AA body text; dark and light must meet it. */
  textAA: 4.5,
  /** CIEDE2000 floor between the accent and warn tones (non-amber accent). */
  accentWarnDeltaE: 7,
  /** CIEDE2000 floor between any two status tones. */
  toneDeltaE: 7,
  /** Below this ΔE00 two tones read as the same colour. */
  toneCollisionDeltaE: 3,
  /** OKLCH lightness step the inset tier keeps from canvas / card / elevated. */
  insetStepL: 0.02,
  /** OKLCH lightness step between adjacent text levels (primary > secondary > muted). */
  textStepL: 0.04,
  /** WCAG 2.1 SC 1.4.11 non-text contrast: focus ring and error border vs adjacent surfaces. */
  nonText: 3,
});

/** Surfaces an interactive element can sit on (focus ring / error border must clear 3:1). */
export const INTERACTIVE_SURFACES = Object.freeze([
  "--sd-surface-bg",
  "--sd-surface-card",
  "--sd-surface-elevated",
  "--sd-surface-inset",
  "--sd-surface-hover",
  "--sd-surface-row-hover",
  "--sd-surface-selected",
]);

/** Tier -> background token (design/tokens.toml [variants.surface]). */
export const TIER_TOKENS = Object.freeze({
  canvas: "--sd-surface-bg",
  sunken: "--sd-surface-backdrop",
  inset: "--sd-surface-inset",
  card: "--sd-surface-card",
  elevated: "--sd-surface-elevated",
});
export const TEXT_TOKENS = Object.freeze([
  "--sd-text-primary",
  "--sd-text-secondary",
  "--sd-text-muted",
]);
/** Status tone -> foreground token (design/tokens.toml [variants.status]). */
export const TONE_TOKENS = Object.freeze({
  ok: "--sd-state-ok",
  warn: "--sd-state-warn",
  danger: "--sd-state-danger",
  info: "--sd-state-info",
  accent: "--sd-state-accent",
  neutral: "--sd-text-muted",
});

// ── Colour maths ──────────────────────────────────────────────────────────────

/**
 * Parses a computed CSS colour (`#rgb`, `#rrggbb`, `rgb()`/`rgba()`, `color(srgb …)`)
 * into 0..255 sRGB channels. Returns null for anything else (keywords, `var()`).
 * @param {string} input
 * @returns {[number, number, number] | null}
 */
export function parseColor(input) {
  const s = String(input).trim().toLowerCase();
  let m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/u.exec(s);
  if (m) {
    const h = m[1] ?? "";
    const full = h.length === 3 ? [...h].map((c) => c + c).join("") : h;
    return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16));
  }
  m =
    /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+[\d.]+%?)?\s*\)$/u.exec(
      s,
    );
  if (m) return [1, 2, 3].map((i) => Math.round(Number(m?.[i])));
  m =
    /^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*[\d.]+%?)?\s*\)$/u.exec(
      s,
    );
  if (m) return [1, 2, 3].map((i) => Math.round(Number(m?.[i]) * 255));
  return null;
}

/** @param {readonly number[]} rgb */
export function toHex(rgb) {
  return `#${rgb
    .map((c) =>
      Math.max(0, Math.min(255, Math.round(c)))
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

/** @param {number} c 0..255 */
const linear = (c) => {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
};

/**
 * WCAG 2.1 relative luminance.
 * @param {readonly number[]} rgb
 */
export function relativeLuminance(rgb) {
  const [r, g, b] = rgb.map(linear);
  return 0.2126 * (r ?? 0) + 0.7152 * (g ?? 0) + 0.0722 * (b ?? 0);
}

/**
 * WCAG 2.1 contrast ratio (1..21).
 * @param {readonly number[]} a
 * @param {readonly number[]} b
 */
export function contrastRatio(a, b) {
  const x = relativeLuminance(a);
  const y = relativeLuminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/**
 * sRGB -> OKLCH (Björn Ottosson's OKLab matrices).
 * @param {readonly number[]} rgb
 * @returns {{ l: number, c: number, h: number }}
 */
export function toOklch(rgb) {
  const [r = 0, g = 0, b = 0] = rgb.map(linear);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  const C = Math.hypot(A, B);
  let H = C < 1e-4 ? 0 : (Math.atan2(B, A) * 180) / Math.PI;
  if (H < 0) H += 360;
  return { l: L, c: C, h: H };
}

/** @param {readonly number[]} rgb */
export function formatOklch(rgb) {
  const { l, c, h } = toOklch(rgb);
  return `oklch(${l.toFixed(3)} ${c.toFixed(3)} ${h.toFixed(1)})`;
}

/**
 * sRGB -> CIELAB (D65).
 * @param {readonly number[]} rgb
 * @returns {[number, number, number]}
 */
export function toLab(rgb) {
  const [r = 0, g = 0, b = 0] = rgb.map(linear);
  const x = (0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047;
  const y = 0.2126729 * r + 0.7151522 * g + 0.072175 * b;
  const z = (0.0193339 * r + 0.119192 * g + 0.9503041 * b) / 1.08883;
  /** @param {number} t */
  const f = (t) =>
    t > 216 / 24389 ? Math.cbrt(t) : ((24389 / 27) * t + 16) / 116;
  const [fx, fy, fz] = [f(x), f(y), f(z)];
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

/**
 * CIEDE2000 colour difference between two CIELAB colours (Sharma et al. 2005).
 * @param {readonly number[]} lab1
 * @param {readonly number[]} lab2
 */
export function deltaE00Lab(lab1, lab2) {
  const [L1 = 0, a1 = 0, b1 = 0] = lab1;
  const [L2 = 0, a2 = 0, b2 = 0] = lab2;
  const rad = Math.PI / 180;
  const cBar = (Math.hypot(a1, b1) + Math.hypot(a2, b2)) / 2;
  const g = 0.5 * (1 - Math.sqrt(cBar ** 7 / (cBar ** 7 + 25 ** 7)));
  const a1p = (1 + g) * a1;
  const a2p = (1 + g) * a2;
  const c1p = Math.hypot(a1p, b1);
  const c2p = Math.hypot(a2p, b2);
  /** @param {number} b @param {number} a */
  const hue = (b, a) => {
    if (a === 0 && b === 0) return 0;
    const h = Math.atan2(b, a) / rad;
    return h < 0 ? h + 360 : h;
  };
  const h1p = hue(b1, a1p);
  const h2p = hue(b2, a2p);
  const dL = L2 - L1;
  const dC = c2p - c1p;
  let dh = 0;
  if (c1p * c2p !== 0) {
    dh = h2p - h1p;
    if (dh > 180) dh -= 360;
    else if (dh < -180) dh += 360;
  }
  const dH = 2 * Math.sqrt(c1p * c2p) * Math.sin((dh * rad) / 2);
  const lBar = (L1 + L2) / 2;
  const cBarP = (c1p + c2p) / 2;
  let hBar = h1p + h2p;
  if (c1p * c2p !== 0) {
    hBar =
      Math.abs(h1p - h2p) > 180
        ? (h1p + h2p + (h1p + h2p < 360 ? 360 : -360)) / 2
        : (h1p + h2p) / 2;
  }
  const t =
    1 -
    0.17 * Math.cos((hBar - 30) * rad) +
    0.24 * Math.cos(2 * hBar * rad) +
    0.32 * Math.cos((3 * hBar + 6) * rad) -
    0.2 * Math.cos((4 * hBar - 63) * rad);
  const dTheta = 30 * Math.exp(-(((hBar - 275) / 25) ** 2));
  const rc = 2 * Math.sqrt(cBarP ** 7 / (cBarP ** 7 + 25 ** 7));
  const sl = 1 + (0.015 * (lBar - 50) ** 2) / Math.sqrt(20 + (lBar - 50) ** 2);
  const sc = 1 + 0.045 * cBarP;
  const sh = 1 + 0.015 * cBarP * t;
  const rt = -Math.sin(2 * dTheta * rad) * rc;
  return Math.sqrt(
    (dL / sl) ** 2 +
      (dC / sc) ** 2 +
      (dH / sh) ** 2 +
      rt * (dC / sc) * (dH / sh),
  );
}

/**
 * CIEDE2000 between two sRGB colours.
 * @param {readonly number[]} a
 * @param {readonly number[]} b
 */
export function deltaE00(a, b) {
  return deltaE00Lab(toLab(a), toLab(b));
}

// ── Audit ─────────────────────────────────────────────────────────────────────

/**
 * @param {number} value
 * @param {number} pass
 * @param {number} warn
 * @returns {"pass" | "warn" | "fail"}
 */
export function grade(value, pass, warn) {
  if (value >= pass) return "pass";
  return value >= warn ? "warn" : "fail";
}

/**
 * @typedef {{ id: string, label: string, grade: "pass" | "warn" | "fail", value: string, detail: string, tokens: string[] }} AuditBadge
 */

/**
 * Runs every live audit against a token reader (`getComputedStyle` in the browser,
 * a resolved token map in tests). Throws if a token does not resolve to a colour.
 * @param {(token: string) => readonly number[] | null} read
 * @param {string} theme
 * @returns {AuditBadge[]}
 */
export function runAudit(read, theme) {
  /** @param {string} token */
  const get = (token) => {
    const rgb = read(token);
    if (!rgb) throw new Error(`unresolved colour token ${token}`);
    return rgb;
  };
  const tiers = Object.entries(TIER_TOKENS).map(([tier, token]) => ({
    tier,
    token,
    rgb: get(token),
  }));
  const target = theme === "high-contrast" ? AUDIT.textAAA : AUDIT.textAA;
  const levels = TEXT_TOKENS.map((token) => {
    const rgb = get(token);
    const worst = Math.min(...tiers.map((t) => contrastRatio(rgb, t.rgb)));
    return { token, rgb, worst, l: toOklch(rgb).l };
  });
  const badges = [];
  const minText = Math.min(...levels.map((l) => l.worst));
  badges.push({
    id: "text-contrast",
    label:
      theme === "high-contrast"
        ? "Text AAA (primary / secondary / muted)"
        : "Text AA (primary / secondary / muted)",
    grade: grade(minText, target, AUDIT.textAA),
    value: levels.map((l) => `${l.worst.toFixed(2)}:1`).join(" / "),
    detail: `worst contrast on any surface tier; target >= ${target}:1`,
    tokens: [...TEXT_TOKENS],
  });
  const [p, sec, mut] = levels.map((l) => l.l);
  // Primary sits farthest from the surfaces: lighter on dark themes, darker on light.
  const steps = [(p ?? 0) - (sec ?? 0), (sec ?? 0) - (mut ?? 0)];
  const monotonic =
    Math.sign(steps[0] ?? 0) === Math.sign(steps[1] ?? 0) && steps[0] !== 0;
  const hexes = new Set(levels.map((l) => toHex(l.rgb)));
  const minStep = Math.min(...steps.map(Math.abs));
  badges.push({
    id: "text-hierarchy",
    label: "Text hierarchy distinct",
    grade:
      hexes.size < 3 || !monotonic
        ? "fail"
        : grade(minStep, AUDIT.textStepL, 0.005),
    value: `|ΔL| ${steps.map((s) => Math.abs(s).toFixed(3)).join(" / ")}`,
    detail: `OKLCH lightness steps primary -> secondary -> muted, same direction; target >= ${AUDIT.textStepL}`,
    tokens: [...TEXT_TOKENS],
  });
  const accentWarn = deltaE00(get(TONE_TOKENS.accent), get(TONE_TOKENS.warn));
  badges.push({
    id: "accent-warn",
    label: "Accent vs warn",
    grade: grade(accentWarn, AUDIT.accentWarnDeltaE, AUDIT.toneCollisionDeltaE),
    value: `ΔE00 ${accentWarn.toFixed(1)}`,
    detail: `CIEDE2000; target >= ${AUDIT.accentWarnDeltaE}`,
    tokens: [TONE_TOKENS.accent, TONE_TOKENS.warn],
  });
  const inset = tiers.find((t) => t.tier === "inset");
  const neighbours = tiers.filter((t) =>
    ["canvas", "card", "elevated"].includes(t.tier),
  );
  const insetL = inset ? toOklch(inset.rgb).l : 0;
  const insetSteps = neighbours.map((t) => ({
    tier: t.tier,
    d: Math.abs(insetL - toOklch(t.rgb).l),
  }));
  const minInset = Math.min(...insetSteps.map((s) => s.d));
  badges.push({
    id: "inset-step",
    label: "Inset luminance step",
    grade: grade(minInset, AUDIT.insetStepL, AUDIT.insetStepL / 2),
    value: insetSteps.map((s) => `${s.tier} ${s.d.toFixed(3)}`).join(" / "),
    detail: `|ΔL| OKLCH vs canvas / card / elevated; target >= ${AUDIT.insetStepL}`,
    tokens: [
      TIER_TOKENS.inset,
      TIER_TOKENS.canvas,
      TIER_TOKENS.card,
      TIER_TOKENS.elevated,
    ],
  });
  const tones = Object.entries(TONE_TOKENS).map(([tone, token]) => ({
    tone,
    token,
    rgb: get(token),
  }));
  let closest = { pair: "", d: Infinity };
  for (let i = 0; i < tones.length; i++)
    for (let j = i + 1; j < tones.length; j++) {
      const a = tones[i];
      const b = tones[j];
      if (!a || !b) continue;
      const d = deltaE00(a.rgb, b.rgb);
      if (d < closest.d) closest = { pair: `${a.tone}/${b.tone}`, d };
    }
  badges.push({
    id: "tone-collisions",
    label: "Status tone collisions (pairwise)",
    grade: grade(closest.d, AUDIT.toneDeltaE, AUDIT.toneCollisionDeltaE),
    value: `min ΔE00 ${closest.d.toFixed(1)} (${closest.pair})`,
    detail: `CIEDE2000 over all ${(tones.length * (tones.length - 1)) / 2} tone pairs; target >= ${AUDIT.toneDeltaE}`,
    tokens: tones.map((t) => t.token),
  });
  const card = get(TIER_TOKENS.card);
  const toneContrast = Math.min(
    ...tones.map((t) => contrastRatio(t.rgb, card)),
  );
  badges.push({
    id: "tone-contrast",
    label: "Status tones on card",
    grade: grade(toneContrast, AUDIT.textAA, 3),
    value: `min ${toneContrast.toFixed(2)}:1`,
    detail:
      "WCAG 2.1 contrast of every tone on --sd-surface-card; target >= 4.5:1",
    tokens: tones.map((t) => t.token),
  });
  const surfaces = INTERACTIVE_SURFACES.map((token) => ({
    token,
    rgb: get(token),
  }));
  for (const [id, label, token] of /** @type {const} */ ([
    ["focus-ring", "Focus ring (non-text)", "--sd-focus-ring"],
    ["error-border", "Error border (non-text)", "--sd-state-danger"],
  ])) {
    const rgb = get(token);
    const worst = surfaces
      .map((s) => ({ s: s.token, r: contrastRatio(rgb, s.rgb) }))
      .sort((a, b) => a.r - b.r)[0];
    badges.push({
      id,
      label,
      grade: grade(worst?.r ?? 0, AUDIT.nonText, AUDIT.nonText),
      value: `min ${(worst?.r ?? 0).toFixed(2)}:1 (${String(worst?.s).replace("--sd-surface-", "")})`,
      detail: `WCAG 2.1 SC 1.4.11 contrast of ${token} on ${surfaces.length} interactive surfaces; target >= ${AUDIT.nonText}:1`,
      tokens: [token, ...INTERACTIVE_SURFACES],
    });
  }
  return badges;
}

/**
 * Density delta from the two measured density boxes.
 * @param {{ rowPx: number, chipFontPx: number, chipPadYPx: number, chipPadXPx: number }} comfortable
 * @param {{ rowPx: number, chipFontPx: number, chipPadYPx: number, chipPadXPx: number }} compact
 */
export function densityDelta(comfortable, compact) {
  /** @param {number} n */
  const signed = (n) => (n > 0 ? `+${n}` : `${n}`);
  const row = compact.rowPx - comfortable.rowPx;
  const pct =
    comfortable.rowPx === 0 ? 0 : Math.round((row / comfortable.rowPx) * 100);
  return {
    rowPx: row,
    rowPct: pct,
    chipFontPx: compact.chipFontPx - comfortable.chipFontPx,
    chipPadYPx: compact.chipPadYPx - comfortable.chipPadYPx,
    chipPadXPx: compact.chipPadXPx - comfortable.chipPadXPx,
    text: `compact vs comfortable: row ${signed(row)}px (${signed(pct)}%), chip font ${signed(compact.chipFontPx - comfortable.chipFontPx)}px, chip pad ${signed(compact.chipPadYPx - comfortable.chipPadYPx)}/${signed(compact.chipPadXPx - comfortable.chipPadXPx)}px`,
  };
}

// ── Interaction helpers ───────────────────────────────────────────────────────

/**
 * @template T
 * @param {readonly T[]} values
 * @param {T} current
 * @returns {T}
 */
export function cycle(values, current) {
  const i = values.indexOf(current);
  return /** @type {T} */ (values[(i + 1) % values.length]);
}

/** Text the click-to-copy token labels put on the clipboard. */
/** @param {string} token */
export function copyTextFor(token) {
  if (!/^--sd-[a-z0-9-]+$/u.test(token))
    throw new Error(`not an --sd-* token: ${token}`);
  return `var(${token})`;
}

/**
 * Keyboard shortcut for a keydown event, or null. Ignores modifier chords, IME
 * composition, auto-repeat and any editable target (input, textarea, select,
 * contenteditable) so typing never toggles the preview.
 * @param {{ key: string, metaKey?: boolean, ctrlKey?: boolean, altKey?: boolean, shiftKey?: boolean, isComposing?: boolean, repeat?: boolean, target?: unknown }} event
 * @returns {"theme" | "density" | "surface" | "reset" | null}
 */
export function shortcutAction(event) {
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey)
    return null;
  if (event.isComposing || event.repeat) return null;
  const t =
    /** @type {{ tagName?: string, isContentEditable?: boolean } | null | undefined} */ (
      event.target
    );
  if (
    t &&
    (t.isContentEditable ||
      ["INPUT", "TEXTAREA", "SELECT"].includes(String(t.tagName).toUpperCase()))
  )
    return null;
  switch (event.key) {
    case "t":
      return "theme";
    case "d":
      return "density";
    case "s":
      return "surface";
    case "r":
      return "reset";
    default:
      return null;
  }
}

/**
 * Parses one `#compare=` value: exactly two distinct `theme[:density]` panes, e.g.
 * `dark,light`, `dark,high-contrast`, `dark:comfortable,dark:compact`. Returns null for
 * anything else (unknown theme or density, one or three panes, duplicate panes).
 * @param {string} value
 * @returns {{ key: string, panes: { theme: string, density: string | null }[] } | null}
 */
export function parseCompare(value) {
  const parts = String(value).trim().toLowerCase().split(",");
  if (parts.length !== 2) return null;
  /** @type {{ theme: string, density: string | null }[]} */
  const panes = [];
  for (const part of parts) {
    const m = /^([a-z-]+)(?::([a-z]+))?$/u.exec(part.trim());
    if (!m) return null;
    const theme = m[1] ?? "";
    const density = m[2] ?? null;
    if (!(/** @type {readonly string[]} */ (THEMES).includes(theme)))
      return null;
    if (
      density !== null &&
      !(/** @type {readonly string[]} */ (DENSITIES).includes(density))
    )
      return null;
    panes.push({ theme, density });
  }
  const key = serializeCompare(panes);
  const [a, b] = key.split(",");
  if (a === b) return null;
  return { key, panes };
}

/**
 * Canonical `#compare=` value for two panes.
 * @param {readonly { theme: string, density?: string | null }[]} panes
 */
export function serializeCompare(panes) {
  return panes
    .map((p) => (p.density ? `${p.theme}:${p.density}` : p.theme))
    .join(",");
}

/** @type {Readonly<Record<string, readonly string[]>>} */
const HASH_VALUES = Object.freeze({
  theme: THEMES,
  density: DENSITIES,
  size: SIZES,
  cvd: CVD_MODES,
  motion: MOTION_MODES,
  vw: VIEWPORTS,
  embed: ["pane"],
});

/**
 * Parses `#theme=…&density=…&size=…` plus the PR 2 keys `compare`, `cvd`, `motion`, `vw`
 * and `embed`; unknown keys, invalid values and malformed escapes are dropped.
 * @param {string} hash
 * @returns {{ theme?: string, density?: string, size?: string, compare?: string, cvd?: string, motion?: string, vw?: string, embed?: string }}
 */
export function parseHash(hash) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const part of String(hash).replace(/^#/u, "").split("&")) {
    const [name, raw] = part.split("=");
    if (!name || !raw) continue;
    let value;
    try {
      value = decodeURIComponent(raw);
    } catch {
      // ignore: skip malformed percent-encoded URL hash parameter
      continue;
    }
    if (name === "compare") {
      const parsed = parseCompare(value);
      if (parsed) out.compare = parsed.key;
      continue;
    }
    if (!Object.hasOwn(HASH_VALUES, name)) continue;
    if ((HASH_VALUES[name] ?? []).includes(value)) out[name] = value;
  }
  return out;
}

/**
 * The hash `apply()` writes: the three PR 1 axes always (so PR 1 links stay identical),
 * then each PR 2 axis only when it differs from its default.
 * @param {{ theme: string, density: string, size: string, compare?: string, cvd?: string, motion?: string, vw?: string }} state
 * @param {boolean} [embed]
 */
export function serializeHash(state, embed = false) {
  const parts = BASE_AXES.map((a) => `${a}=${state[a]}`);
  for (const a of EXTRA_AXES) {
    const v = state[a] ?? DEFAULTS[a];
    if (v && v !== DEFAULTS[a]) parts.push(`${a}=${v}`);
  }
  return `#${embed ? "embed=pane&" : ""}${parts.join("&")}`;
}

/**
 * Hash for one compare pane: the pane's theme and density (falling back to the global
 * density), the global size and reduced motion. CVD and width stay on the parent stage.
 * @param {{ theme: string, density: string | null }} pane
 * @param {{ density: string, size: string, motion?: string }} state
 */
export function paneHash(pane, state) {
  return serializeHash(
    {
      theme: pane.theme,
      density: pane.density ?? state.density,
      size: state.size,
      motion: state.motion ?? DEFAULTS.motion,
    },
    true,
  );
}

/**
 * Pixel width for a viewport preset, or null for `full`.
 * @param {string} vw
 */
export function viewportWidth(vw) {
  return vw === "full" ||
    !(/** @type {readonly string[]} */ (VIEWPORTS).includes(vw))
    ? null
    : Number(vw);
}

/**
 * Validates one axis value; invalid values fall back to the default.
 * @param {keyof typeof DEFAULTS} axis
 * @param {string} value
 */
export function normalizeAxis(axis, value) {
  if (axis === "compare") return parseCompare(value)?.key ?? DEFAULTS.compare;
  const allowed = HASH_VALUES[axis] ?? [];
  return allowed.includes(value) ? value : DEFAULTS[axis];
}

/** State after `r` / Reset: every axis back to its default (compare off, no CVD filter, motion on, full width). */
export function resetState() {
  return { ...DEFAULTS };
}

/**
 * The live numeric input in the states matrix is invalid once it holds anything but
 * digits, separators and a sign.
 * @param {string} value
 */
export function isInvalidNumber(value) {
  return /[^\d.,+\-\s]/u.test(String(value));
}

// ── Browser boot (skipped when imported by tests) ─────────────────────────────

function boot() {
  const doc = document;
  const root = doc.documentElement;
  /** @type {{ theme: string, density: string, size: string, compare: string, cvd: string, motion: string, vw: string }} */
  const state = { ...DEFAULTS };
  /** A `#compare=` pane: no control bar, no persistence, no shortcuts, never nests panes. */
  const embedded = parseHash(window.location.hash).embed === "pane";
  if (embedded) root.setAttribute("data-embed", "pane");
  let surfaceIndex = -1;

  /** @param {string} key */
  const readStored = (key) => {
    if (!key || embedded) return null;
    try {
      return window.localStorage.getItem(key);
    } catch {
      // ignore: localStorage may be disabled in sandboxed preview iframes
      return null;
    }
  };
  /** @param {string} key @param {string} value */
  const writeStored = (key, value) => {
    if (!key || embedded) return;
    try {
      window.localStorage.setItem(key, value);
    } catch {
      // ignore: storage disabled; the toggle still works for this view
    }
  };
  const probe = doc.getElementById("pv-probe");
  /** @param {string} token */
  const readToken = (token) => {
    const raw = getComputedStyle(root).getPropertyValue(token).trim();
    const direct = parseColor(raw);
    if (direct || !probe || raw === "") return direct;
    probe.style.color = `var(${token})`;
    return parseColor(getComputedStyle(probe).color);
  };
  /** @param {Element} el */
  const px = (el, prop) =>
    parseFloat(getComputedStyle(el).getPropertyValue(prop)) || 0;

  const renderReadouts = () => {
    for (const tile of doc.querySelectorAll("[data-surface-tier]")) {
      const rgb = parseColor(getComputedStyle(tile).backgroundColor);
      const out = tile.querySelector("[data-readout]");
      if (!out || !rgb) continue;
      const text = readToken("--sd-text-primary");
      out.textContent = `${toHex(rgb)} · ${formatOklch(rgb)}${text ? ` · text ${contrastRatio(text, rgb).toFixed(2)}:1` : ""}`;
    }
  };

  const renderAudit = () => {
    const host = doc.getElementById("pv-audit");
    if (!host) return;
    let badges;
    try {
      badges = runAudit(readToken, state.theme);
    } catch (err) {
      host.textContent = `Audit unavailable: ${String(err)}`;
      return;
    }
    host.replaceChildren(
      ...badges.map((b) => {
        const li = doc.createElement("li");
        li.className = "pv-badge";
        li.dataset.grade = b.grade;
        li.dataset.audit = b.id;
        const g = doc.createElement("strong");
        g.className = "pv-badge-grade";
        g.textContent = b.grade.toUpperCase();
        const label = doc.createElement("span");
        label.textContent = ` ${b.label}: `;
        const value = doc.createElement("span");
        value.className = "pv-mono";
        value.textContent = b.value;
        li.title = b.detail;
        li.append(g, label, value);
        return li;
      }),
    );
    const summary = doc.getElementById("pv-audit-summary");
    if (summary) {
      const fails = badges.filter((b) => b.grade === "fail").length;
      const warns = badges.filter((b) => b.grade === "warn").length;
      summary.textContent = `${badges.length - fails - warns} pass · ${warns} warn · ${fails} fail`;
      summary.dataset.grade = fails ? "fail" : warns ? "warn" : "pass";
    }
  };

  const measureDensity = (density) => {
    const panel = doc.querySelector(`[data-density-panel="${density}"]`);
    const chip = panel?.querySelector('.pv-chip[data-size="md"]');
    const row = doc.querySelector(`[data-density-row="${density}"]`);
    return {
      rowPx: row ? Math.round(row.getBoundingClientRect().height) : 0,
      chipFontPx: chip ? px(chip, "font-size") : 0,
      chipPadYPx: chip ? px(chip, "padding-top") : 0,
      chipPadXPx: chip ? px(chip, "padding-left") : 0,
    };
  };
  const renderDensity = () => {
    const badge = doc.getElementById("pv-density-delta");
    if (!badge) return;
    const delta = densityDelta(
      measureDensity("comfortable"),
      measureDensity("compact"),
    );
    badge.dataset.density = state.density;
    badge.textContent = `${state.density} · ${delta.text}`;
  };

  // ── PR 2: states matrix readouts, motion indicator, viewport, compare panes ──

  /**
   * Contrast of the states the matrix pins, from the resolved tokens (the specimens'
   * own computed colours would read mid-transition right after a theme switch).
   */
  const renderStateReadout = () => {
    const out = doc.getElementById("pv-ix-readout");
    if (!out) return;
    /** @param {string} fg @param {string} bg */
    const ratio = (fg, bg) => {
      const a = readToken(fg);
      const b = readToken(bg);
      return a && b ? `${contrastRatio(a, b).toFixed(2)}:1` : "n/a";
    };
    out.textContent = `disabled text ${ratio("--sd-text-muted", "--sd-surface-backdrop")} · focus ring ${ratio("--sd-focus-ring", "--sd-surface-card")} on card · error border ${ratio("--sd-state-danger", "--sd-surface-card")} on card`;
  };

  const renderMotion = () => {
    const dot = doc.getElementById("pv-motion-dot");
    const out = doc.getElementById("pv-motion-readout");
    if (!dot || !out) return;
    const name = getComputedStyle(dot).animationName;
    const running =
      name !== "none" &&
      (typeof dot.getAnimations !== "function" ||
        dot.getAnimations().some((a) => a.playState === "running"));
    const os = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    out.dataset.motion = running ? "running" : "stopped";
    out.textContent = running
      ? `motion: running (${name})`
      : `motion: stopped (${state.motion === "reduced" ? "reduced motion on" : os ? "OS prefers reduced motion" : "no animation"})`;
  };

  const stage = doc.getElementById("pv-stage");
  const frame = doc.getElementById("pv-frame");
  const compareHost = doc.getElementById("pv-compare");

  const renderViewport = () => {
    const out = doc.getElementById("pv-vw-readout");
    if (!out || !stage) return;
    const panes =
      compareHost && !compareHost.hidden
        ? [...compareHost.querySelectorAll(".pv-pane")]
        : frame
          ? [frame]
          : [];
    const widths = panes.map((p) =>
      Math.round(p.getBoundingClientRect().width),
    );
    const target = viewportWidth(state.vw);
    out.dataset.widths = widths.join(",");
    out.textContent = `stage ${state.vw === "full" ? "Full" : `${target}px`}: ${widths.map((w) => `${w}px`).join(" | ") || "n/a"}`;
  };

  const readPanes = () => {
    if (!compareHost) return;
    for (const fig of compareHost.querySelectorAll(".pv-pane")) {
      const iframe = fig.querySelector("iframe");
      const out = fig.querySelector("[data-pane-readout]");
      let text = "loading";
      try {
        const pdoc = iframe?.contentDocument;
        if (pdoc?.body) {
          const rgb = parseColor(getComputedStyle(pdoc.body).backgroundColor);
          const theme =
            pdoc.documentElement.getAttribute("data-theme") ?? "dark";
          const density =
            pdoc.documentElement.getAttribute("data-density") ?? "comfortable";
          if (fig instanceof HTMLElement && rgb) {
            fig.dataset.computedBg = toHex(rgb);
            fig.dataset.computedTheme = theme;
            fig.dataset.computedDensity = density;
          }
          text = `canvas ${rgb ? toHex(rgb) : "n/a"} · ${theme} / ${density} · ${Math.round(pdoc.documentElement.clientWidth)}px`;
        }
      } catch {
        text = "unreadable";
      }
      if (out) out.textContent = text;
    }
    renderViewport();
  };

  const renderCompare = () => {
    if (!compareHost || !frame) return;
    const parsed =
      embedded || !state.compare ? null : parseCompare(state.compare);
    const close = doc.getElementById("pv-compare-close");
    if (close) close.hidden = !parsed;
    if (!parsed) {
      compareHost.hidden = true;
      compareHost.replaceChildren();
      frame.hidden = false;
      return;
    }
    frame.hidden = true;
    compareHost.hidden = false;
    parsed.panes.forEach((pane, i) => {
      let fig = compareHost.querySelector(`[data-pane="${i}"]`);
      if (!fig) {
        fig = doc.createElement("figure");
        fig.className = "pv-pane";
        fig.setAttribute("data-pane", String(i));
        const cap = doc.createElement("figcaption");
        const name = doc.createElement("strong");
        name.setAttribute("data-pane-label", "");
        const readout = doc.createElement("span");
        readout.className = "pv-mono";
        readout.setAttribute("data-pane-readout", "");
        cap.append(name, readout);
        const iframe = doc.createElement("iframe");
        iframe.setAttribute("sandbox", "allow-scripts allow-same-origin");
        iframe.setAttribute("referrerpolicy", "no-referrer");
        iframe.addEventListener("load", () => {
          iframe.dataset.loaded = "true";
          readPanes();
          iframe.contentWindow?.addEventListener("hashchange", () =>
            window.setTimeout(readPanes, 0),
          );
        });
        fig.append(cap, iframe);
        compareHost.append(fig);
      }
      const density = pane.density ?? state.density;
      const label = fig.querySelector("[data-pane-label]");
      if (label)
        label.textContent = `${i === 0 ? "Left" : "Right"}: ${pane.theme} / ${density}`;
      const iframe = fig.querySelector("iframe");
      if (!iframe) return;
      iframe.title = `Preview pane ${i + 1}: ${pane.theme} / ${density}`;
      const url = `${window.location.pathname}${paneHash(pane, state)}`;
      if (iframe.dataset.src === url) return;
      iframe.dataset.src = url;
      if (iframe.dataset.loaded === "true" && iframe.contentWindow)
        iframe.contentWindow.location.replace(url);
      else iframe.src = url;
    });
  };

  const apply = () => {
    if (state.theme === "dark") root.removeAttribute("data-theme");
    else root.setAttribute("data-theme", state.theme);
    if (state.density === "comfortable") root.removeAttribute("data-density");
    else root.setAttribute("data-density", state.density);
    if (state.motion === "reduced")
      root.setAttribute("data-reduced-motion", "true");
    else root.removeAttribute("data-reduced-motion");
    if (stage) {
      stage.dataset.vw = state.vw;
      stage.dataset.cvd = state.cvd;
    }
    for (const chip of doc.querySelectorAll("[data-live-size]"))
      chip.setAttribute("data-size", state.size);
    for (const input of doc.querySelectorAll("input[data-axis]")) {
      if (input instanceof HTMLInputElement)
        input.checked =
          state[/** @type {keyof typeof state} */ (input.dataset.axis)] ===
          input.value;
    }
    const compareSelect = doc.getElementById("pv-compare-select");
    if (compareSelect instanceof HTMLSelectElement) {
      if (
        state.compare &&
        ![...compareSelect.options].some((o) => o.value === state.compare)
      ) {
        const o = doc.createElement("option");
        o.value = state.compare;
        o.textContent = state.compare.replace(",", " | ");
        compareSelect.append(o);
      }
      compareSelect.value = state.compare;
    }
    const cvdSelect = doc.getElementById("pv-cvd-select");
    if (cvdSelect instanceof HTMLSelectElement) cvdSelect.value = state.cvd;
    const motion = doc.getElementById("pv-motion-toggle");
    if (motion instanceof HTMLInputElement)
      motion.checked = state.motion === "reduced";
    const current = doc.getElementById("pv-current");
    if (current)
      current.textContent = [
        `${state.theme} / ${state.density} / ${state.size}`,
        state.compare ? `compare ${state.compare}` : "",
        state.cvd !== "none" ? `cvd ${state.cvd}` : "",
        state.motion === "reduced" ? "reduced motion" : "",
        state.vw !== "full" ? `${state.vw}px` : "",
      ]
        .filter(Boolean)
        .join(" · ");
    const hash = serializeHash(state, embedded);
    if (window.location.hash !== hash)
      window.history.replaceState(null, "", hash);
    renderReadouts();
    renderAudit();
    renderDensity();
    renderStateReadout();
    renderMotion();
    renderCompare();
    renderViewport();
  };

  /** @param {keyof typeof DEFAULTS} axis @param {string} value @param {boolean} persist */
  const set = (axis, value, persist) => {
    state[axis] = normalizeAxis(axis, value);
    if (persist) writeStored(STORAGE_KEYS[axis], state[axis]);
  };
  const reset = () => {
    const next = resetState();
    for (const axis of /** @type {(keyof typeof DEFAULTS)[]} */ (
      Object.keys(next)
    ))
      set(axis, next[axis], true);
    apply();
  };

  const live = doc.getElementById("pv-live");
  /** @param {HTMLElement} el */
  const copyToken = async (el) => {
    const token = el.dataset.token ?? "";
    const text = copyTextFor(token);
    let ok = false;
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch {
      const area = doc.createElement("textarea");
      area.value = text;
      area.setAttribute("readonly", "");
      area.className = "pv-offscreen";
      doc.body.append(area);
      area.select();
      ok = doc.execCommand("copy");
      area.remove();
    }
    el.dataset.copied = ok ? "true" : "false";
    if (live)
      live.textContent = ok
        ? `Copied ${text}`
        : `Copy failed: select ${text} manually`;
    window.setTimeout(() => {
      delete el.dataset.copied;
    }, 1200);
  };

  /** Live column of the states matrix: pressed / checked / selected toggles. */
  /** @param {Element} el */
  const toggleLive = (el) => {
    const kind = el.getAttribute("data-ix-live");
    const attr =
      kind === "toggle"
        ? "aria-checked"
        : kind === "row"
          ? "aria-selected"
          : "aria-pressed";
    el.setAttribute(attr, el.getAttribute(attr) === "true" ? "false" : "true");
  };

  const init = () => {
    const fromHash = parseHash(window.location.hash);
    for (const axis of BASE_AXES)
      set(
        axis,
        fromHash[axis] ?? readStored(STORAGE_KEYS[axis]) ?? DEFAULTS[axis],
        false,
      );
    for (const axis of EXTRA_AXES)
      set(axis, fromHash[axis] ?? DEFAULTS[axis], false);
    for (const input of doc.querySelectorAll("input[data-axis]")) {
      input.addEventListener("change", () => {
        if (!(input instanceof HTMLInputElement)) return;
        set(
          /** @type {keyof typeof DEFAULTS} */ (input.dataset.axis),
          input.value,
          true,
        );
        apply();
      });
    }
    for (const [id, axis] of /** @type {const} */ ([
      ["pv-compare-select", "compare"],
      ["pv-cvd-select", "cvd"],
    ])) {
      const el = doc.getElementById(id);
      el?.addEventListener("change", () => {
        if (!(el instanceof HTMLSelectElement)) return;
        set(axis, el.value, false);
        apply();
      });
    }
    const motion = doc.getElementById("pv-motion-toggle");
    motion?.addEventListener("change", () => {
      if (!(motion instanceof HTMLInputElement)) return;
      set("motion", motion.checked ? "reduced" : "full", false);
      apply();
    });
    doc.getElementById("pv-compare-close")?.addEventListener("click", () => {
      set("compare", "", false);
      apply();
    });
    doc.getElementById("pv-reset")?.addEventListener("click", reset);
    doc.addEventListener("click", (e) => {
      const el = e.target instanceof Element ? e.target : null;
      const target = el?.closest("[data-token]");
      if (target instanceof HTMLElement) return void copyToken(target);
      const liveEl = el?.closest(
        '[data-ix-live="button"], [data-ix-live="chip"], [data-ix-live="toggle"], [data-ix-live="row"]',
      );
      if (liveEl) toggleLive(liveEl);
    });
    doc.addEventListener("input", (e) => {
      const el = e.target;
      if (el instanceof HTMLInputElement && el.dataset.ixLive === "input")
        el.setAttribute("aria-invalid", String(isInvalidNumber(el.value)));
    });
    doc.addEventListener("keydown", (e) => {
      const row =
        e.target instanceof Element && e.target.matches('[data-ix-live="row"]')
          ? e.target
          : null;
      if (row && (e.key === "Enter" || e.key === " ") && !e.repeat) {
        e.preventDefault();
        toggleLive(row);
        return;
      }
      if (embedded) return;
      const action = shortcutAction(e);
      if (!action) return;
      e.preventDefault();
      if (action === "theme")
        set("theme", cycle(THEMES, /** @type {never} */ (state.theme)), true);
      else if (action === "density")
        set(
          "density",
          cycle(DENSITIES, /** @type {never} */ (state.density)),
          true,
        );
      else if (action === "reset") return reset();
      else {
        const tiles = [...doc.querySelectorAll("[data-surface-tier]")];
        if (tiles.length === 0) return;
        surfaceIndex = (surfaceIndex + 1) % tiles.length;
        const tile = tiles[surfaceIndex];
        if (tile instanceof HTMLElement) {
          tile.focus();
          tile.scrollIntoView({ block: "nearest" });
        }
        return;
      }
      apply();
    });
    window.addEventListener("hashchange", () => {
      const next = parseHash(window.location.hash);
      for (const axis of BASE_AXES)
        if (next[axis]) set(axis, next[axis], false);
      // PR 2 axes are omitted from the hash when default, so absence means default.
      for (const axis of EXTRA_AXES)
        set(axis, next[axis] ?? DEFAULTS[axis], false);
      apply();
    });
    window.addEventListener("resize", renderViewport);
    apply();
  };

  if (doc.readyState === "loading")
    doc.addEventListener("DOMContentLoaded", init);
  else init();
}

if (typeof document !== "undefined" && typeof window !== "undefined") boot();
