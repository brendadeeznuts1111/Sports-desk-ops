# Design token SSOT

- `tokens.toml` (**v1.9.0**, schema `sportsdesk-tokens/v1`) — authoritative neuron tokens,
  surfaces, ingestion lanes, routes, UI chrome
- `registry.json` (**v1.3.0**, schema `registry.schema.json`) — cross-repo contract (prefixes,
  token roles, component IDs, variants, publish path); `source_of_truth.stylesheets_manifest`
  points at the stylesheet manifest below
- `stylesheets.manifest.json` (**v1.0.0**, schema `stylesheets.manifest.schema.json`) — every
  stylesheet with exact bytes, sha256, role, LVHA status and token prefixes, plus each surface's
  cascade/load order (checked by `bun run check:metadata` and `bun run check:design-registry`)
- `metadata-policy.json` — Phase 0 rules (hard vs soft, ratchet ceilings) for `check:metadata`
- `domain-branded-types.ts` — generated branded primitives and registry sections (`bun run gen:tokens`)
- `packages/ui/src/tokens.registry.generated.ts` — generated palette/alias data the Build-Matrix
  drawer renders and the dashboard footer reads its token version from

Evidence and OpenAPI cite **`domain-branded-types.ts`** by filename (line numbers match this file).

The design toolchain is official Bun **1.4.5+**: `bun run gen:tokens`, `bun design/variants.ts`,
`bun design/preview/build.ts` and `bun run check:design-registry`.

## `:root` alias layer

`[aliases.legacy]` and `[aliases.dashboard]` hold every non-token custom property the generated
stylesheets emit, as `<alias> = "<target token>"`:

- `legacy` is emitted into every generated stylesheet (dashboard CSS and the static snapshots).
  Each ingestion channel's `legacy_token_name` must appear here and point back at that channel's
  token, so the two sources cannot drift.
- `dashboard` is emitted into `src/dashboard/tokens.generated.css` only; the static snapshots keep
  their own hand-maintained theme mapping (`--sd-primary`, `--primary`, …).

Aliases are never emitted as `@property` and never introduce a colour. `bun run gen:tokens` fails
if an alias targets an unknown token, shadows a canonical token, is defined twice, or if a
`legacy_token_name` is missing/mismatched here.

The drawer's **Copy registry** action rebuilds the served `:root` from the generated registry
(127 canonical tokens incl. 86 palette primitives + 46 aliases + font/z-index scales at v1.9.0,
plus the 73 light-theme overrides); a test compares it to `tokens.generated.css`, so the copied
block and the page cannot diverge.

## Light theme (opt-in)

Dark is the default and is untouched by the light theme: `[themes.light]` only emits a separate
`:root[data-theme="light"]` block (`color-scheme: light` + `--sd-token: var(--sd-palette-…)`), with
no `prefers-color-scheme` switch. Set `data-theme="light"` on `<html>` to opt in; no component
changes are needed because components read semantic tokens.

The dashboard header's theme toggle (`sd.panel.theme-toggle`, `packages/ui/src/panels/ThemeToggle.tsx`)
does that for operators. `sd.primitive.theme-preference` (`packages/ui/src/theme.ts`) persists the
choice in `localStorage["sd-theme"]` (`"dark"` | `"light"`) and `src/dashboard/index.tsx` applies it
before first paint. With nothing stored (or an invalid value, or storage that is missing or throws)
the DOM is left alone, so the dark default renders exactly as before
(`tests/theme_toggle.test.tsx`).

- Values must be `--sd-palette-*` primitives (the palette stays the only tier holding hex).
- `gen:tokens` fails (`ERR_TOKEN_THEME_*`) on an unknown theme or token, a non-palette value, an
  override of an alias whose target is not a palette token (that alias follows its target
  instead), or an incomplete theme: every canonical non-palette token, every CAS colour and every
  palette-backed alias must be overridden.
- `tests/tokens_light_theme.test.ts` holds the light values to the same WCAG and ΔE00 gates as dark
  (`tests/verify_tokens.test.ts`), checks the CSS block matches `LIGHT_THEME_OVERRIDES`, and pins
  the dark layer to PR #548 (`tests/fixtures/tokens_dark_layer_pr548.json`): no existing dark
  declaration may change.

## Dashboard-only primitives and scales

There is no hand-written token layer: every custom property the dashboard reads comes from
`src/dashboard/tokens.generated.css` (`tests/dashboard_ui_token_layers.test.ts` enforces zero raw
hex in dashboard CSS and `packages/ui/src` TS/TSX, and that every `var()` resolves to a generated
token).

- `[palette]` → `--sd-palette-<family>-<step>` (Tailwind-named) and `--sd-palette-ink-<L*×100>`
  for custom dark navies. A palette hex may not duplicate a `[surfaces]`/`[ui]` hex (use the
  semantic token instead) or another palette entry; `gen:tokens` fails otherwise.
- `[typography]` → `--sd-font-sans` / `--sd-font-mono`: system stacks only (no `url()`), so the
  dashboard makes zero web-font requests and has no font-swap layout shift.
- `[z_index]` → `--sd-z-<layer>` (integers 0..1000).
- Desk roles (`--sd-surface-backdrop`, `--sd-border-subtle`, `--sd-scrollbar-*`, `--sd-risk-*`, …)
  are `[aliases.dashboard]` entries pointing at semantic or palette tokens. Prefer semantic tokens;
  reach for a palette primitive only when no semantic role fits.
- Inline style objects in `packages/ui` compose `packages/ui/src/style_primitives.ts`
  (`token()`, `tint()` = `color-mix()` of a token, `hairline()`, `SURFACES`, `TONES`, and the
  `textTone()` / `flexRow()` / `flexColumn()` layout bags), never raw `rgba()`.
  `dashboard_styles.ts` is built on them (`tests/dashboard_styles_registry.test.ts`: dark parity
  with #548, zero raw colours, no duplicate bags). `packages/ui` as a whole holds **zero**
  `rgb()/rgba()/hsl()` literals (TS, TSX and CSS; `tests/ui_rgba_zero.test.ts`); CSS uses the
  same `color-mix(in srgb, var(--sd-…) p%, transparent)` that `tint()` emits, and
  `tests/fixtures/ui_rgba_tint_map.json` pins each migrated rgb to its token's dark value.

## Variants: theme, density, size, surface, status

Semantic values (defaults emit nothing and leave the DOM untouched):

- **Theme:** `dark` (default `:root`) · `light` (`:root[data-theme="light"]`, from `[themes.light]`)
  · `high-contrast` (`:root[data-theme="high-contrast"]`, from `[variants]`).
- **Density:** `comfortable` (default) · `compact` (`:root[data-density="compact"]`).
- **Size:** `sm` · `md` (default) · `lg`.
- **Surface:** `canvas` · `sunken` · `inset` · `card` · `elevated` (`SURFACE_VARIANTS`; `inset`
  reads `--sd-surface-inset`).
- **Status / tone:** `ok` · `warn` · `danger` · `info` · `accent` · `neutral` (`STATUS_VARIANTS`).

`[variants]` in `tokens.toml` is built by `design/variants.ts`, not by `gen:tokens` (which ignores
the table, so the generated dark `:root` and `[themes.light]` stay byte-identical;
`tests/design_variants_build.test.ts` proves it). `bun design/variants.ts` checks and
`bun design/variants.ts --write` regenerates two artifacts:

- the marked block at the end of `packages/ui/src/desk.css`: `:root[data-density="compact"]`
  (`--sd-density-*` geometry for the toolbar, KPI strip, chips and framed table rows) and
  `:root[data-theme="high-contrast"]` (palette-only map with the same keys as `[themes.light]`);
- `packages/ui/src/design_variants.generated.ts` (`sd.primitive.design-variants`): typed
  `DENSITY_VARIANTS`, `SIZE_VARIANTS`, `SURFACE_VARIANTS`, `STATUS_VARIANTS` and
  `HIGH_CONTRAST_OVERRIDES` for `style_primitives.ts` (`surfaceVariant()`, `chipBox()`,
  `statusChip()`, `densityBox()`) and `density.ts`.

Defaults emit nothing and touch no DOM: comfortable density, md size and the dark theme are the
shipped literal geometry and `:root` (tests pin each comfortable/md value to its desk.css literal).
`sd.primitive.density-preference` (`packages/ui/src/density.ts`) persists `localStorage["sd-density"]`
and is restored by the same `initTheme()` boot hook; `localStorage["sd-theme"]` also accepts
`"high-contrast"`. The parser fails closed on unknown keys, non-integer px, tokens `gen:tokens`
does not emit and non-palette theme values. `tests/theme_variants_contrast.test.ts` holds
high-contrast to AAA text, AA status/tier colours and 3:1 borders on every surface, never below
dark or light.

## Contrast & colour guardrails

Pinned by `tests/verify_tokens.test.ts`, `tests/tokens_light_theme.test.ts`,
`tests/theme_variants_contrast.test.ts` and the design-preview live audit (`runAudit` in
`design/preview/client.js`):

- Body text is WCAG 2.1 AA (>= 4.5:1) on every surface in dark and light.
- High-contrast primary, secondary and muted text are WCAG 2.1 **AAA (>= 7:1)** on every surface,
  with three distinct shades and same-direction OKLCH lightness steps (>= 0.04).
- Accent vs warn is CIEDE2000 **ΔE00 >= 7.0** in every theme (high-contrast accent is non-amber).
- The `inset` surface keeps an OKLCH lightness step **|ΔL| >= 0.02** from canvas, card and elevated.
- Focus ring (`--sd-focus-ring`) and error border (`--sd-state-danger`) meet WCAG 2.1 SC 1.4.11
  **>= 3:1** on every surface an interactive element can sit on.

## Presentation copy (tokens stay brand-neutral)

Product and app display strings live only in `packages/ui/src/presentation_copy.ts` (`UI_COPY`).
They are not coupled to design tokens, `style_primitives.ts`, or the variant pipeline: those
layers stay on `--sd-*` semantic roles. Copy changes are a one-file edit;
`tests/ui_inline_style_dupes.test.ts` holds the isolation.

## Cross-repo registry manifest

`registry.json` **v1.3.0** (schema: `registry.schema.json`) is the contract shared by Sports-desk-ops,
document-proxy and scratch-ui: CSS-prefix ownership (`--sd-` enforced, `--dp-` reserved),
semantic token roles, zero-collision component IDs (`<owner>.<kind>.<name>`), per-component
reuse/regenerate disposition and hydration boundary, the light and high-contrast theme states and
selectors (colour roles must be covered), the `[variants]` build contract, forbidden prefixes (`--sdo-`, `--bdo-`) and the publishing path
(`@sportsdesk-ops/tokens` + `@sportsdesk-ops/ui`). Consumers keep no
copy of `tokens.toml`, `design/` or `packages/ui`. `bun run check:design-registry` validates it
(`tests/design_registry.test.ts`).

## Static design preview (`design/preview/`)

`bun design/preview/build.ts` (Bun 1.4.5+) builds the static preview served on
`design-preview.bookdeskops.com` (`sd.pattern.design-preview` in `registry.json` v1.3.0) straight
from `tokens.generated.css` (tokens.toml v1.9.0), `desk.css`, `design_variants.generated.ts`,
`design/preview/features.ts` and `design/preview/client.js` (no vendored copies). `--check` builds
in memory and runs the fail-closed audit (CSP `connect-src 'none'` / `font-src 'none'`, zero raw
hex, synthetic content only). It covers all 3 themes × 2 densities, the 5 surface tiers and 6
status tones, plus the states matrix, ops stress rows, `#compare=` panes, CVD filters, reduced
motion and viewport presets. See `design/preview/README.md`.

## Stylesheet manifest & metadata gate (Phase 0)

`stylesheets.manifest.json` is Option B from the stylesheet baseline: a sibling of
`registry.json` (which only points at it) so per-file hashes can move without touching the token
contract. Object keys are sorted by UTF-16 code unit. `cascade.layers`, `loadOrder` (and each
`hrefs` list), `surfaces.*.ids` and `variants.*` are **semantic order** and are compared exactly,
never sorted: `<link>` / `import` / `@import` / `@layer` order decides the cascade, and the
variant lists mirror `design_variants.generated.ts` and `SD_THEME_VARIANTS`.

`bun run check:metadata` (`bun --no-env-file scripts/check-metadata.ts --check`, policy in
`metadata-policy.json`) is Bun-native and zero-dependency (`Bun.JSONC`, `Bun.YAML`,
`HTMLRewriter`, `Bun.Glob`, `Bun.CryptoHasher`). It reads files as text and never imports a
scanned file; MCP schemas and HTTP headers are static literal scans.

- **Hard (exit 1):** invalid JSONC/YAML frontmatter/JSON-LD, duplicate JSONC keys, `wrangler`
  config without a top-level `name`, `og:image` without `og:image:width`, `Cache-Control`
  `no-store` with `max-age`/`s-maxage` > 0 (`max-age=0` is fine), LVHA (`:link` → `:visited` →
  `:hover` → `:active`, nested `@media (hover: hover)` included), and manifest integrity: a
  missing, unregistered or changed stylesheet (bytes/sha256), a changed `<link>` / `import` /
  `@import` / `@layer` order, unsorted manifest keys, or variant order that no longer matches the
  generated modules.
- **Soft (warn + ratchet):** `<head>` order (`charset` → `viewport` → `title`), `<meta name>` and
  `og:*` sort, metadata JSON key order, MCP `properties`/`required` sort, `package.json`
  dependency/`exports`/`scripts` order, `Vary` field order, frontmatter key order and `tags`.
  `ratchet` in `metadata-policy.json` holds today's counts; a soft rule fails only when its count
  rises above its ceiling, and the gate tells you when a ceiling can be lowered.

The gate never writes CSS and never sorts generated token CSS. After a reviewed stylesheet change,
`bun run check:metadata -- --update-stylesheets` re-measures bytes, sha256, LVHA status and token
prefixes (nothing else). For a generated sheet, regenerate it from its source instead
(`bun run gen:tokens`); the manifest drift message says so.

Mismatch evidence uses `Bun.diff.arrays` when the runtime has it
([`Bun.diff` docs](https://bun.com/reference/bun/diff)). The pinned stable `1.4.5+a7733435c` does
not ship `Bun.diff` (measured 2026-12-07), so the gate feature-detects it and falls back to a
deterministic LCS diff; the 1.4.6 canary build has the documented namespace. Both engines render the
same `  keep` / `- expected` / `+ actual` lines. Diff output is evidence only, never merge authority.
