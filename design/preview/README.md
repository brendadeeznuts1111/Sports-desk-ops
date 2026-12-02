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
- `client.js`: the browser runtime, served verbatim as `app.js` (`<script type="module">`). Its
  colour maths and keyboard guard are exported pure functions with unit tests.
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

## Guardrails (enforced by `auditDesignPreview`)

- CSP `connect-src 'none'`, `font-src 'none'`, `script-src 'self'`, `frame-ancestors 'none'`;
  `X-Robots-Tag: noindex, nofollow`.
- No network APIs (`fetch`, XHR, WebSocket, EventSource, beacons, dynamic `import()`, `@import`,
  `@font-face`), no external URLs, secrets, emails, non-loopback IPs or the blocked brand string.
- Exactly the nine expected files, under 1 MiB, with full variant coverage and every QA hook.

## Deploy

Deploys are not run from this repo or CI. The deploy repo copies the nine files from
`design/preview/public/` 1:1 into its Worker assets after `--check` passes on the merged commit.
