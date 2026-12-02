# Design token SSOT

- `tokens.toml` — authoritative neuron tokens, surfaces, ingestion lanes, routes, UI chrome
- `domain-branded-types.ts` — generated branded primitives and registry sections (`bun run gen:tokens`)
- `packages/ui/src/tokens.registry.generated.ts` — generated palette/alias data the Build-Matrix
  drawer renders and the dashboard footer reads its token version from

Evidence and OpenAPI cite **`domain-branded-types.ts`** by filename (line numbers match this file).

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
(87 canonical tokens incl. 46 palette primitives + 40 aliases + font/z-index scales at v1.6.0); a
test compares it to `tokens.generated.css`, so the copied block and the page cannot diverge.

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

## Cross-repo registry manifest

`registry.json` (schema: `registry.schema.json`) is the contract shared by Sports-desk-ops,
document-proxy and scratch-ui: CSS-prefix ownership (`--sd-` enforced, `--dp-` reserved),
semantic token roles, zero-collision component IDs (`<owner>.<kind>.<name>`), per-component
reuse/regenerate disposition and hydration boundary, and the publishing path. Consumers keep no
copy of `tokens.toml`, `design/` or `packages/ui`. `bun run check:design-registry` validates it
(`tests/design_registry.test.ts`).
