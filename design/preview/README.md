# Static design preview

Source of the static, assets-only preview served on `https://design-preview.bookdeskops.com`
(`sd.pattern.design-preview` in `design/registry.json`). It shows every design variant:
3 themes (`dark`, `light`, `high-contrast`) x 2 densities x 3 sizes, 5 surface tiers and 6 status
tones, with synthetic placeholder content only.

```sh
bun design/preview/build.ts           # write design/preview/public/ (git-ignored)
bun design/preview/build.ts --check   # in-memory build: determinism + fail-closed audit
bun test tests/design_preview_*.test.ts
```

## Files

- `preview.ts`: renders `index.html`, `variants.css`, `_headers`, `404.html`, the favicon (colours
  resolved from the generated tokens) and the audit. `tokens.generated.css` and `desk.css` are
  copied byte-for-byte from the repo, so the preview cannot drift from the design system.
- `features.ts` (PR 2): the interactive states matrix, ops stress rows with inline SVG sparklines
  and bars, the CVD `<feColorMatrix>` defs, the compare / viewport / motion chrome and their CSS.
- `client.js`: the browser runtime, served verbatim as `app.js` (`<script type="module">`). Its
  colour maths, keyboard guard and hash / compare parsers are exported pure functions with unit
  tests.
- `build.ts`: CLI wrapper.

## What the page does (client-side only)

- Theme / density / size controls in a sticky bar (`position: sticky; top: 0`), mirrored in the URL
  hash and in `localStorage` (`sd-theme`, `sd-density`, the same keys as the dashboard).
- Keyboard shortcuts: `t` theme (dark -> light -> high-contrast), `d` density, `s` next surface
  tile, `r` reset. They ignore modifier chords, IME, auto-repeat and editable targets.
- Every `--sd-*` label is a button that copies `var(--sd-...)`, with a "Copied" state and a polite
  live-region message.
- Each surface tile shows its computed hex, OKLCH and text contrast.
- Live audit badges, recomputed from `getComputedStyle()` on every theme or density change:
  text contrast (AAA in high-contrast, AA otherwise), text hierarchy steps, accent vs warn ΔE00
  (>= 7), inset luminance step (|ΔL| >= 0.02 vs canvas / card / elevated), pairwise status-tone
  ΔE00 collisions and status-tone contrast on card.
- A density delta badge measured from the comfortable and compact panels.
- Live audit badges for non-text contrast (WCAG 2.1 SC 1.4.11, >= 3:1): the focus ring and the
  error border on every surface an interactive element can sit on.

## PR 2 additions

- **Interactive states matrix**: buttons, inputs, chips, toggles and table rows x `default`,
  `hover`, `focus-visible`, `active`, `disabled`, `selected`, `error`. The live column is real
  (hover, Tab, press, click to select, type a letter to mark the input invalid); the other columns
  are inert pinned specimens (`data-pin`). Each rule pairs the real pseudo-class with its pin.
- **Ops stress rows**: 8 synthetic rows with ultra-long ellipsis labels, signed tabular values and
  deltas, SLA / risk / tier / CAS pills (`--sd-sla-*`, `--sd-risk-*`, `--sd-tier-*`, `--sd-cas-*`)
  and inline SVG sparklines plus a diverging bar chart (`role="img"`, `aria-label`; every `fill` /
  `stroke` is `var(--sd-*)`). Below 640px of stage width the rows wrap into cards (container query).
- **`#compare=a,b`**: e.g. `#compare=dark,light`, `#compare=dark,high-contrast`,
  `#compare=light,high-contrast`, `#compare=dark:comfortable,dark:compact`. Each pane is a
  same-origin `<iframe>` of this page loaded with `#embed=pane&theme=…&density=…`, so the shipped
  `:root[data-theme]` / `:root[data-density]` rules apply to each pane's own document with zero
  bleed. Invalid values (unknown theme or density, one or three panes, duplicates) are ignored.
  The Compare select and the Close button update `location.hash`; `r` closes compare.
- **CVD filters**: protanopia, deuteranopia, tritanopia (Machado, Oliveira & Fernandes 2009,
  severity 1.0) and achromatopsia (Rec. 709 luminance) as `<feColorMatrix>` in linearRGB, applied
  to the preview stage (`data-cvd`), never to the control bar.
- **Reduced motion**: the toggle sets `<html data-reduced-motion="true">`, which stops every
  animation and transition; the matrix shows a live motion indicator and readout.
- **Viewport presets**: Full, 1280px, 768px, 390px constrain the stage (`data-vw`) in a bordered
  frame, with a live computed width readout. In compare mode each pane gets the preset width.
- Only theme and density persist to `localStorage`; the PR 2 axes live in the hash and are written
  only when they differ from their defaults, so PR 1 links are unchanged. `r` / Reset restores
  theme, density, size, compare, CVD, motion and width.

## Guardrails (enforced by `auditDesignPreview`)

- CSP `connect-src 'none'`, `font-src 'none'`, `script-src 'self'`, `frame-src 'self'` and
  `frame-ancestors 'self'` (only the page's own compare panes may frame it);
  `X-Robots-Tag: noindex, nofollow`.
- No network APIs (`fetch`, XHR, WebSocket, EventSource, beacons, dynamic `import()`, `@import`,
  `@font-face`), no external URLs, secrets, emails, non-loopback IPs or the blocked brand string.
- Exactly the nine expected files, under 1 MiB, with full variant coverage and every PR 1 + PR 2
  QA hook.

## Deploy

Deploys are not run from this repo or CI. The deploy repo copies the nine files from
`design/preview/public/` 1:1 into its Worker assets after `--check` passes on the merged commit.
