# DESIGN.md — BookDeskOps Design System, `Bun.markdown` Specification & Unified Operational Registry

**Authoritative Reference:** `https://desk.bookdeskops.com` · Runtime: Node.js v22.23.2 (`server.ts`) & Bun v1.3+ (`lib/bun-runtime-apis.ts`) · Grounded in [`bun.com/docs/runtime/markdown`](https://bun.com/docs/runtime/markdown#parser-options) and [`bun.com/reference`](https://bun.com/reference).

---

## 1. Interactive Route, Metadata, OpenGraph & `Bun.test` Contract Checklist

Every navigation link, history push, `<head>` metadata mutation, server HTML rewrite, and `/og/:slug.jpg` social card in BookDeskOps obeys the following 10-point isomorphic contract mapped directly to Web API and Bun runtime primitives:

- [x] **TopBar renders `<a href>` from `routeFor()`**
  - `Web API · global · <a href>` — Every primary navigation item in `src/components/TopBar.tsx` renders a semantic anchor tag with `href={routeFor(item.id)}`.
- [x] **`handleClick` preserves modifier-clicks**
  - `Web API · event · MouseEvent.metaKey, ctrlKey, shiftKey, altKey` — Clicking with `metaKey`, `ctrlKey`, `shiftKey`, `altKey`, or middle-click (`button !== 0`) bypasses `event.preventDefault()` so operators can Cmd/Ctrl+Click any screen into a new browser tab.
- [x] **`navigate(route)` updates history + metadata**
  - `Web API · method · history.pushState()`
  - `Web API · global · document.querySelector()`
- [x] **`updateCanonicalLink`, `updateOgImage`, `updateOgUrl`, `updateOgTitle` helpers**
  - `Web API · method · element.setAttribute()` — Synchronizes `<link rel="canonical">`, `<meta property="og:image">`, `<meta property="og:url">`, `<meta property="og:title">`, and `document.title` on every client route transition.
- [x] **`copyShareLink` reads `canonicalFor(route)`**
  - `Web API · method · navigator.clipboard.writeText()` — Copies the exact canonical URL (`https://desk.bookdeskops.com/desk?screen=...`) for the active screen.
- [x] **Server `/*` handler uses `parseRoute` + `HTMLRewriter`**
  - `Web API · class · HTMLRewriter` — Rewrites `<link rel="canonical">`, `og:url`, `og:title`, `og:image`, and `twitter:image` on the server shell using `parseRoute(req.url)`.
- [x] **`/og/:slug.jpg` handler uses `ogRouteFromSlug` + `Bun.Image`**
  - `Bun · method · .blob()`
  - `Web API · class · Response` — Resolves `:slug` via `ogRouteFromSlug()`, encodes the 1200×630 JPEG off-thread via `Bun.Image` `.blob()`, and serves `new Response(blob, { headers: { 'Content-Type': 'image/jpeg' } })`.
- [x] **Round-trip test — every `TopBar` item's `routeFor` parses back to the same `Route`**
  - `Bun · namespace · Bun.test` — Verifies `parseRoute(routeFor(screen)) === screen` across both query (`/desk?screen=4c`) and path (`/desk/4c`) styles for all 17 `ScreenId`s.
- [x] **Share test — every `ogImageFor` returns a slug that `/og/:slug.jpg` serves**
  - `Bun · namespace · Bun.test` — Verifies `ogRouteFromSlug(ogImageFor(screen)) === screen` and asserts `/og/:slug.jpg` returns a valid `image/jpeg` `Blob` (`FF D8 FF` SOI header, 1200×630).
- [x] **Live `Bun.markdown` Workbench with full `ParserOptions`**
  - `Bun · method · Bun.markdown.html()`
  - `Bun · method · Bun.markdown.render()`
  - `Bun · method · Bun.markdown.react()`

---

## 2. Visual Direction, Typography & Semantic Token Architecture

### 2.1 Aesthetic Persona

**Quantitative Sportsbook & Syndicate Risk Terminal** — Engineered for zero-ambiguity legibility under high-velocity market steam. Combines a daylight-first ledger surface (`#F8FAFC` / `#FFFFFF`) with a low-glare carbon-slate dark mode (`#090D16` / `#0F172A`), separated by 1px structural hairlines (`--color-border`) instead of decorative drop shadows.

### 2.2 Font Stack & Typographic Scale

| Token            | Font Family            | Weights                    | Tracking & Features                  | Assigned UI Role                                                                                                                                                          |
| :--------------- | :--------------------- | :------------------------- | :----------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--font-display` | `'Plus Jakarta Sans'`  | `600`, `700`               | `-0.025em`                           | Workspace headers, modal titles, KPI hero numerals                                                                                                                        |
| `--font-sans`    | `'Inter'`, `'DM Sans'` | `400`, `500`, `600`        | `-0.011em`                           | Navigation links, filter bars, form labels, runbook prose                                                                                                                 |
| `--font-mono`    | `'JetBrains Mono'`     | `400`, `500`, `600`, `700` | `font-variant-numeric: tabular-nums` | ROT numbers (`#101`), American/Decimal odds (`-110` / `1.9091`), integer cents (`$18,500.00`), basis points (`+225 bps`), timestamps, entity IDs, keyboard shortcut chips |

### 2.3 Semantic Color Tokens (`oklch`)

| CSS Custom Property   | Light Mode (`html[data-theme="light"]`) | Dark Mode (`html[data-theme="dark"]`) | Semantic Usage                                          |
| :-------------------- | :-------------------------------------- | :------------------------------------ | :------------------------------------------------------ |
| `--color-surface`     | `oklch(100% 0 0)` (`#FFFFFF`)           | `oklch(19% 0.02 255)` (`#0F172A`)     | Primary cards, tables, modals, sticky `TopBar`          |
| `--color-surface-alt` | `oklch(98.2% 0.004 248)` (`#F8FAFC`)    | `oklch(14.5% 0.018 255)` (`#090D16`)  | App canvas background, table header strips              |
| `--color-border`      | `oklch(91.5% 0.008 248)` (`#E2E8F0`)    | `oklch(28.5% 0.022 255)` (`#1E293B`)  | 1px structural hairlines and cell dividers              |
| `--color-text`        | `oklch(18.5% 0.025 255)` (`#0F172A`)    | `oklch(95% 0.008 250)` (`#F1F5F9`)    | Primary copy, team names, active prices                 |
| `--color-text-muted`  | `oklch(51% 0.022 255)` (`#64748B`)      | `oklch(72% 0.016 250)` (`#94A3B8`)    | Secondary metadata, column headers, inactive tabs       |
| `--color-primary`     | `oklch(54% 0.21 260)` (`#2563EB`)       | `oklch(68% 0.17 255)` (`#60A5FA`)     | Active screen indicator, focus rings, primary CTAs      |
| `--color-success`     | `oklch(52% 0.16 155)` (`#059669`)       | `oklch(72% 0.16 155)` (`#34D399`)     | Positive CLV, verified channels, healthy feeds          |
| `--color-warning`     | `oklch(58% 0.16 68)` (`#D97706`)        | `oklch(78% 0.15 75)` (`#FBBF24`)      | Edge warnings, late window (`7s–60s`), unverified chats |
| `--color-danger`      | `oklch(55% 0.21 26)` (`#DC2626`)        | `oklch(70% 0.19 25)` (`#F87171`)      | Critical steam, twin confirms (`≤6s`), security holds   |

### 2.4 Per-Screen Row Density & Table Alignment Rules

| Density Mode  | `--density-row-py` | `--density-row-px` | `--density-font-size`   | `--density-meta-display` | Default Screens                                   |
| :------------ | :----------------- | :----------------- | :---------------------- | :----------------------- | :------------------------------------------------ |
| `compact`     | `0.32rem`          | `0.50rem`          | `0.71875rem` (`11.5px`) | `none`                   | `grid`, `f402`                                    |
| `comfortable` | `0.65rem`          | `0.75rem`          | `0.75rem` (`12px`)      | `none`                   | `desk`, `4c`, `performance`, `predictive`, `docs` |
| `verbose`     | `0.95rem`          | `1.00rem`          | `0.8125rem` (`13px`)    | `block`                  | Operator opt-in (`Shift+2` / `Alt+6`)             |

- **Left-Aligned Columns**: Entity IDs (`SLIP-*`, `ACC-*`, `EVT-*`), ROT badges (`#101`), Team/Matchup names, Agent/Operator owners, and Status badges.
- **Right-Aligned Tabular Columns (`text-right font-mono tabular-nums`)**: Stake (`Cents` / USD), To-Win, Net Profit, ROI %, Win-Loss-Push ratios, American/Decimal Odds, CLV (`bps`), Beat-Close %, Liquidity Depth, and Latency (`ms`).

---

## 3. `Bun.markdown` Specification & Parser Options (`bun.com/docs/runtime/markdown#parser-options`)

BookDeskOps standardizes all documentation rendering (`DESIGN.md`, `AGENTS.md`, `README.md`, `ROADMAP.md`, and runbooks) on the `Bun.markdown` API family:

- **`Bun.markdown.html(markdown, options?)`**: Compiles Markdown to an HTML string using Zig-accelerated GFM + extension rules.
- **`Bun.markdown.render(markdown, callbacks, options?)`**: Invokes custom element callbacks (`heading`, `paragraph`, `code`, `table`, `listitem`, `link`) for custom AST wrappers.
- **`Bun.markdown.react(markdown, components?, options?)`**: Returns a live React element tree for direct mounting inside `?screen=docs`.

### Official Parser Options Matrix

| Option Key             | Type                             | Workbench Default                       | Effect on Output                                                                                                      |
| :--------------------- | :------------------------------- | :-------------------------------------- | :-------------------------------------------------------------------------------------------------------------------- |
| `tables`               | `boolean`                        | `true`                                  | Parses GFM pipe tables (`<thead>`, `<tbody>`, `:---`, `:---:`, `---:`) with automatic `tabular-nums` on numeric cells |
| `strikethrough`        | `boolean`                        | `true`                                  | Parses `~~strikethrough~~` into `<del>` elements                                                                      |
| `tasklists`            | `boolean`                        | `true`                                  | Parses `- [x]`, `- [ ]`, and `□` / `☑` into `<input type="checkbox" disabled>` task items                             |
| `autolinks`            | `boolean \| { url, www, email }` | `{ url: true, www: true, email: true }` | Automatically links bare `https://`, `www.`, and email addresses                                                      |
| `headings`             | `boolean \| { ids, autolink }`   | `{ ids: true, autolink: true }`         | Generates slugified `id="..."` attributes and `#` anchor links on `<h1>`–`<h6>`                                       |
| `latexMath`            | `boolean`                        | `true`                                  | Parses inline `$E = mc^2$` (`span.math-inline`) and display `$$...$$` (`div.math-display`)                            |
| `collapseWhitespace`   | `boolean`                        | `false`                                 | Collapses consecutive non-semantic whitespace in text nodes                                                           |
| `permissiveAtxHeaders` | `boolean`                        | `false`                                 | Allows ATX headings without a space after `#` (`#Heading`)                                                            |
| `wikiLinks`            | `boolean`                        | `true`                                  | Parses `[[Page]]` and `[[Target\|Label]]` internal documentation cross-links                                          |
| `underline`            | `boolean`                        | `true`                                  | Parses `__underline__` into `<u>` tags instead of `<strong>`                                                          |
| `noIndentedCodeBlocks` | `boolean`                        | `false`                                 | Disables 4-space indented code blocks (fenced ` ``` ` blocks only)                                                    |
| `noHtmlBlocks`         | `boolean`                        | `false`                                 | Escapes raw block-level HTML tags                                                                                     |
| `noHtmlSpans`          | `boolean`                        | `false`                                 | Escapes raw inline HTML spans                                                                                         |
| `tagFilter`            | `boolean`                        | `true`                                  | Escapes dangerous raw GFM tags (`<script>`, `<iframe>`, `<style>`, `<textarea>`, `<title>`, `<xmp>`, `<plaintext>`)   |

---

## 4. Domain 1 — Canonical Screen URLs, `URLPattern` Routes & `/og/:slug.jpg` Map

| Screen ID     | Query Route (`routeFor(id, 'query')`) | Path Route (`routeFor(id, 'path')`) | Canonical URL (`canonicalFor(id)`)                     | OG Image Slug (`ogImageFor(id)`) | Primary Key |
| :------------ | :------------------------------------ | :---------------------------------- | :----------------------------------------------------- | :------------------------------- | :---------- |
| `desk`        | `/desk`                               | `/desk`                             | `https://desk.bookdeskops.com/desk`                    | `/og/desk.jpg`                   | `1`         |
| `4c`          | `/desk?screen=4c`                     | `/desk/4c`                          | `https://desk.bookdeskops.com/desk?screen=4c`          | `/og/4c.jpg`                     | `2` / `B`   |
| `grid`        | `/desk?screen=grid`                   | `/desk/grid`                        | `https://desk.bookdeskops.com/desk?screen=grid`        | `/og/grid.jpg`                   | `3` / `G`   |
| `f402`        | `/desk?screen=f402`                   | `/desk/f402`                        | `https://desk.bookdeskops.com/desk?screen=f402`        | `/og/f402.jpg`                   | `4` / `F`   |
| `accounts`    | `/desk?screen=accounts`               | `/desk/accounts`                    | `https://desk.bookdeskops.com/desk?screen=accounts`    | `/og/accounts.jpg`               | `5`         |
| `positions`   | `/desk?screen=positions`              | `/desk/positions`                   | `https://desk.bookdeskops.com/desk?screen=positions`   | `/og/positions.jpg`              | `6`         |
| `patterns`    | `/desk?screen=patterns`               | `/desk/patterns`                    | `https://desk.bookdeskops.com/desk?screen=patterns`    | `/og/patterns.jpg`               | `7`         |
| `alerts`      | `/desk?screen=alerts`                 | `/desk/alerts`                      | `https://desk.bookdeskops.com/desk?screen=alerts`      | `/og/alerts.jpg`                 | `8`         |
| `security`    | `/desk?screen=security`               | `/desk/security`                    | `https://desk.bookdeskops.com/desk?screen=security`    | `/og/security.jpg`               | `9`         |
| `overview`    | `/desk?screen=overview`               | `/desk/overview`                    | `https://desk.bookdeskops.com/desk?screen=overview`    | `/og/overview.jpg`               | `0`         |
| `performance` | `/desk?screen=performance`            | `/desk/performance`                 | `https://desk.bookdeskops.com/desk?screen=performance` | `/og/performance.jpg`            | `Y`         |
| `predictive`  | `/desk?screen=predictive`             | `/desk/predictive`                  | `https://desk.bookdeskops.com/desk?screen=predictive`  | `/og/predictive.jpg`             | `P`         |
| `connections` | `/desk?screen=connections`            | `/desk/connections`                 | `https://desk.bookdeskops.com/desk?screen=connections` | `/og/connections.jpg`            | `C`         |
| `logs`        | `/desk?screen=logs`                   | `/desk/logs`                        | `https://desk.bookdeskops.com/desk?screen=logs`        | `/og/logs.jpg`                   | `L`         |
| `docs`        | `/desk?screen=docs`                   | `/desk/docs`                        | `https://desk.bookdeskops.com/desk?screen=docs`        | `/og/docs.jpg`                   | `M`         |
| `config`      | `/desk?screen=config`                 | `/desk/config`                      | `https://desk.bookdeskops.com/desk?screen=config`      | `/og/config.jpg`                 | `Mod+,`     |
| `admin4c`     | `/desk?screen=admin4c`                | `/desk/admin4c`                     | `https://desk.bookdeskops.com/desk?screen=admin4c`     | `/og/admin4c.jpg`                | —           |

---

## 5. Domain 2 — Conflict-Free 3-Tier Keyboard Shortcut Registry (`src/utils/shortcuts.ts`)

| Tier                       | Shortcut ID                                  | Default Key          | Target / Action                                                                               | Scope      |
| :------------------------- | :------------------------------------------- | :------------------- | :-------------------------------------------------------------------------------------------- | :--------- |
| **Tier 1 · Screens**       | `nav.desk` .. `nav.overview`                 | `1`–`9`, `0`         | Direct navigation to primary desk & data screens                                              | `desk`     |
| **Tier 2 · Quick Actions** | `nav.performance`                            | `Y`                  | Open Performance Analytics & Sharp Customer DB (`?screen=performance`)                        | `global`   |
| **Tier 2 · Quick Actions** | `nav.predictive`                             | `P`                  | Toggle / Open Predictive Alpha & DaaS Workbench (`?screen=predictive`)                        | `global`   |
| **Tier 2 · Quick Actions** | `nav.connections`                            | `C`                  | Open Connections, Endpoints & Telemetry Hub (`?screen=connections`)                           | `global`   |
| **Tier 2 · Quick Actions** | `nav.logs`                                   | `L`                  | Open Immutable Activity & Security Logs (`?screen=logs`)                                      | `global`   |
| **Tier 2 · Quick Actions** | `nav.docs`                                   | `M`                  | Open DESIGN.md, `Bun.markdown` Workbench & API Registry (`?screen=docs`)                      | `global`   |
| **Tier 2 · Quick Actions** | `action.board4c` / `grid` / `f402`           | `B`, `G`, `F`        | Quick jump to 4C Board, Odds Grid, or Fantasy402 Tape                                         | `global`   |
| **Tier 2 · Quick Actions** | `action.review` / `telegram` / `devig`       | `R`, `T`, `D`        | Open Sharp Review (`?open=review`), Telegram Hub (`?open=telegram`), or Devig (`?open=devig`) | `global`   |
| **Tier 2 · Quick Actions** | `timeline.nextRow` / `prevRow` / `expandRow` | `j`, `k`, `Enter`    | Navigate and expand rows in `/desk` timeline                                                  | `timeline` |
| **Tier 2 · Quick Actions** | `global.escape` / `global.help`              | `Escape`, `?`        | Close active modal / return to `/desk` / open Shortcut Reference (`?open=keys`)               | `global`   |
| **Tier 3 · Modifiers**     | `combo.commandPalette` / `shortcutHints`     | `Mod+K`, `Mod+/`     | Open fuzzy-search Command Palette / reveal inline shortcut chips                              | `global`   |
| **Tier 3 · Modifiers**     | `combo.cycleTheme` .. `cycleRotation`        | `Shift+1`..`Shift+4` | Cycle Theme, Row Density, Name Length, Rotation Display                                       | `global`   |
| **Tier 3 · Modifiers**     | `combo.filterNFL` .. `filterNHL`             | `Alt+1`..`Alt+4`     | Filter `/desk` and boards by Sport (`NFL`, `NBA`, `MLB`, `NHL`)                               | `global`   |

---

## 6. Domain 3 — Canonical Entity IDs, Ownership & Telegram Supergroup Routing

### 6.1 Downline Agents (`AGT-*`) vs. Internal House Desk Operators (`OP-*`)

| Entity ID | Handle / Name    | Role / Classification                                            | Authority / Credit Cap                             |
| :-------- | :--------------- | :--------------------------------------------------------------- | :------------------------------------------------- |
| `AGT-01`  | `AGT-BILLY666`   | Master Sheet Downline Agent                                      | `$2,500,000` credit cap (`149,263` indexed wagers) |
| `AGT-02`  | `AGT-VEGAS_MAIN` | Syndicate Sheet Downline Agent                                   | `$1,800,000` credit cap                            |
| `AGT-03`  | `AGT-MARCO_EAST` | Regional Downline Agent                                          | `$950,000` credit cap                              |
| `OP-01`   | `M. Vance`       | Head of Trading & Risk (`MOD_MARKET_BOARD`, `MOD_WAGER_INTAKE`)  | `$100,000` single-slip approval                    |
| `OP-02`   | `E. Rostova`     | Quantitative Lead (`MOD_RISK_POSITIONS`, `MOD_ACCOUNT_IDENTITY`) | `$75,000` single-slip approval                     |
| `OP-03`   | `S. Takahashi`   | Security & Syndicate Forensics (`MOD_SECURITY_SIGNALS`)          | `$50,000` single-slip approval                     |
| `OP-04`   | `D. Kowalski`    | Live In-Play Trader (`MOD_WAGER_INTAKE`)                         | `$50,000` single-slip approval                     |
| `OP-05`   | `C. Lin`         | Feed & Microstructure Engineer (`MOD_FEED_PRICING`)              | `$35,000` single-slip approval                     |

### 6.2 Telegram Bot API 9.x (`@BookDeskOpsMain_bot`) Supergroup & Topic Map

| Risk Category             | Supergroup ID    | Channel Title                                   | Forum `message_thread_id`   | Score Band |
| :------------------------ | :--------------- | :---------------------------------------------- | :-------------------------- | :--------- |
| `CRITICAL_BOT_ATO`        | `-1001984421001` | `BookDeskOps · Critical Bot & ATO Intercepts`   | `401` (`#critical-bot-ato`) | `80–100`   |
| `HIGH_SYNDICATE_VELOCITY` | `-1001984421002` | `BookDeskOps · High Syndicate & Steam Velocity` | `402` (`#syndicate-steam`)  | `60–79`    |
| `MODERATE_WATCH`          | `-1001984421003` | `BookDeskOps · Moderate Watch & Prop Snipers`   | `403` (`#moderate-watch`)   | `35–59`    |
| `LOW_ORGANIC_HUMAN`       | `-1001984421004` | `BookDeskOps · Organic Retail & VIP Flow`       | `404` (`#organic-flow`)     | `0–34`     |

---

## 7. Domain 4 & 5 — Server Endpoints, `sportsbook-mcp` Tools (11 Tools + 7 Resources), Environment & Storage Keys

### 7.1 Environment Variables (`.env.example`) & `localStorage` Keys

- **Server-Only Secrets (`lib/env.ts`)**: `GEMINI_API_KEY`, `TELEGRAM_BOT_TOKEN`, `FOURCODDS_SESSION_TOKEN`, `FANTASY402_SESSION_COOKIE`, `SESSION_SECRET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `TURNSTILE_SECRET_KEY`.
- **Client `localStorage` Keys**: `theme`, `bookdeskops.shortcuts.v1`, `bookdeskops.pref.nameLength.<screen>`, `bookdeskops.pref.density.<screen>`, `bookdeskops.pref.rotationMode`, `bookdeskops_slips_v1`, `bookdeskops_sources_v1`, `bookdeskops_roster_v1`, `bookdeskops_logs_v1`, `bookdeskops_rules_v1`, `bookdeskops_tiers_v1`, `bookdeskops_accounts_v2`, `bookdeskops_turnins_v3`, `bookdeskops_algopicks_v2`.

### 7.2 Fantasy402 `sportsbook-mcp` Server (`lib/sportsbook-mcp.ts`) — Complete Tool & Resource Matrix

| Tool / Resource URI                                   | Category        | Required Scope                     | Input Schema / Safety Guardrail                                                                                                            | Description                                                                                                |
| :---------------------------------------------------- | :-------------- | :--------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------- |
| `f402_get_weekly_figures`                             | `READ_TOOL`     | `f402:read`                        | `{ agent?: "BILLY666"\|"MARCO_EAST"\|"VEGAS_MAIN"\|"ALL", weekOffset?: 0\|-1, timezone?: 0..3 }`                                           | Weekly & Mon–Sun daily agent figures, carry-over, makeup, pending exposure & net settlement                |
| `f402_get_pending_wagers`                             | `READ_TOOL`     | `f402:read`                        | `{ agent?, customer?, league?, wagerType?, segment?, minRiskUsd?, limit?: 25 }`                                                            | Live pending wagers & `getBetTicker` spool filtered by agent, customer, sport, or sharp segment            |
| `f402_get_player_profile`                             | `READ_TOOL`     | `accounts:read`                    | `{ customer: string }`                                                                                                                     | Comprehensive player profile: sharp score, 24h/lifetime ROI & CLV, beat-close %, parlay %, shared IP       |
| `f402_get_player_limits`                              | `READ_TOOL`     | `accounts:read`                    | `{ customer?: string ("ALL" default) }`                                                                                                    | Player credit limit, temp credit, max straight/parlay/teaser/live caps & live bet delay timer (`0–30s`)    |
| `f402_get_transactions`                               | `READ_TOOL`     | `f402:read`                        | `{ customer?, agent?, type?, limit?: 20 }`                                                                                                 | Cashier & ledger transactions (`DEPOSIT`, `WITHDRAWAL`, `CREDIT_ADJUSTMENT`, `FREE_PLAY`, `WEEKLY_SETTLE`) |
| `f402_get_ip_report`                                  | `READ_TOOL`     | `security:forensics`               | `{ customer?, ip?, onlyShared?: boolean }`                                                                                                 | Shared IP clusters across accounts, login frequency, session IDs & twin-confirm wager gaps                 |
| `f402_get_session_status`                             | `READ_TOOL`     | `system:telemetry`                 | `{ checkUpstream?: boolean }`                                                                                                              | Fantasy402 Manager `v1.0.270` session health, `?bust=1.0.270`, `.content-page-out` / `#msg-session`        |
| `f402_update_player_limits`                           | `GUARDED_WRITE` | `f402:write:guarded`               | `dryRun: true` default · `confirmWrite: true` required · Max `$50,000` credit · `0–30s` delay · `reason >= 6`                              | Updates player credit limit, max straight/parlay wager, or live delay; appends to `f402://audit/write-log` |
| `f402_set_player_status`                              | `GUARDED_WRITE` | `f402:write:guarded`               | `dryRun: true` default · `confirmWrite: true` required · `ACTIVE \| SUSPENDED \| READ_ONLY_HOLD`                                           | Sets player account status or sharp classification override (`PROMOTE`, `DEMOTE`, `CLEAR`)                 |
| `f402_post_credit_adjustment`                         | `GUARDED_WRITE` | `f402:write:guarded`               | `dryRun: true` default · `confirmWrite: true` required · Hard `±$5,000` cap · `idempotencyKey` required                                    | Posts bounded balance or free-play adjustment (`CREDIT_ADJUSTMENT` or `FREE_PLAY`)                         |
| `f402_grade_or_flag_wager`                            | `GUARDED_WRITE` | `f402:write:guarded`               | `dryRun: true` default · `confirmWrite: true` required · `HIT\|CONFIRM\|LATE\|ORPHAN\|SHAREDIP\|OFFMKT`                                    | Attaches operator surveillance flag or updates sharp grade (`A..F`) on a pending ticket                    |
| `f402://dashboard/config` .. `f402://audit/write-log` | `MCP_RESOURCE`  | `f402:read` / `f402:write:guarded` | 7 JSON Resources + 4 Prompts (`sharp-action-triage`, `weekly-agent-settlement-audit`, `ip-syndicate-investigation`, `player-limit-review`) | Full STDIO (`bun run mcp:sportsbook`) and HTTP (`POST /api/mcp/sportsbook/call`) resource & prompt catalog |

---

## 8. Nominal Branded Types, Operational Domains, Scopes & Origin-Typed Routes (`src/types/branded.ts`)

1. **Nominal Branded Primitives (`Brand<T, B>`)**:
   - **Scalars**: `BrandedCents`, `BrandedBasisPoints`, `BrandedDecimalOdds`, `BrandedAmericanOdds`, `BrandedRotationNumber`, `BrandedIsoTimestamp` (`asCents()`, `asBasisPoints()`, `asDecimalOdds()`, `asRotationNumber()`, `asIsoTimestamp()`).
   - **Entity IDs**: `BrandedEventId` (`EVT-*`), `BrandedMarketId` (`MKT-*`), `BrandedSelectionId` (`SEL-*`), `BrandedQuoteId` (`QUO-*`), `BrandedSlipId` (`SLIP-*`), `BrandedWagerId` (`WGR-*`), `BrandedAccountId` (`ACC-*`), `BrandedAgentId` (`AGT-*`), `BrandedOperatorId` (`OP-*`), `BrandedSignalId` (`SIG-*`), `BrandedTurnInId` (`TI-*`), `BrandedPartnerId` (`PRT-*`), `BrandedDealId` (`DEAL-*`), `BrandedSupergroupChatId` (`-100*`), `BrandedForumThreadId`.
2. **Typed Origins (`AllowedOrigin`)**:
   - `CANONICAL_DESK_ORIGIN` (`https://desk.bookdeskops.com`), `CANONICAL_CDN_ORIGIN` (`https://cdn.bookdeskops.com`), `FOURCODDS_UPSTREAM_ORIGIN` (`https://4codds.com`), `FANTASY402_UPSTREAM_ORIGIN` (`https://fantasy402.com`), `TELEGRAM_API_ORIGIN` (`https://api.telegram.org`), validated at runtime via `isAllowedOrigin()`.
3. **17 Operational Domains (`OperationalDomain`) & 22 Scopes (`OperationalScope`)**:
   - Every `ScreenId` maps via `SCREEN_DOMAIN_SCOPE_MAP` (`src/types/branded.ts`) and `resolveTypedRoute()` (`src/utils/routes.ts`) to its owning `OperationalDomain` (e.g., `COMMAND_DESK`, `SURVEILLANCE_4C`, `PERFORMANCE_ANALYTICS`, `PREDICTIVE_ALPHA_DAAS`, `DESIGN_DOCS_SPEC`), required `OperationalScope[]` permissions (`desk:read`, `consensus:read`, `f402:write:guarded`, `docs:markdown`, etc.), and origin-typed URLs (`QueryRouteHref<S>`, `PathRouteHref<S>`, `CanonicalScreenUrl<S>`, `AbsoluteOgImageUrl<S>`).
4. **Boot Splash Keyframe Step Sweep & Staggered Sub-System Entrance (`#bookdesk-boot-splash`)**:
   - **Progress Fill (`#bookdesk-boot-progress-fill`)**: Uses `@keyframes bookdesk-boot-step-sweep` driven by `--boot-from-pct` and `--boot-to-pct` CSS custom properties (`cubic-bezier(0.22, 1, 0.36, 1)`) paired with `@keyframes bookdesk-boot-sheen` in `index.html` and `public/runtime-config.js` (`window.__BOOKDESK__.updateBootSplashStage`).
   - **Staggered Sub-System Boxes (`#bookdesk-boot-subsystems > [data-boot-step]`)**: Fade in sequentially on initial paint via `@keyframes bookdesk-boot-subsystem-enter` with per-box `--boot-step-delay` (`feeds: 0ms`, `consensus: 90ms`, `analytics: 180ms`, `telegram: 270ms`), and trigger `@keyframes bookdesk-boot-subsystem-activate` sequentially as each stage transitions from `queued` → `active` → `done`.

---

## 9. `@public` Visual Assets, `Bun.*` Full-Shape CLI & Real-Time Operational Guardrails

1. **`@public` Architectural Diagrams & Multi-Format Asset Pipeline (`scripts/build-assets.ts` & `public/assets/*`)**:
   - `/assets/command-wall-hero.svg` (`.png` / `.webp`): Institutional Command Wall, Fake-Line Market Movement Alert & Historical Wager Correlation overview (`1600×900`).
   - `/assets/headfake-surveillance-diagram.svg` (`.png` / `.webp`): 4-Stage Head-Fake → Circa Hit (`-115`) → Buckeye `+110` Under → `$5,000` Finisher Buyback (`#764505845 · G441`) with `±10s` Recharts trajectory (`1200×630`).
   - `/assets/r2-spool-memory-gauge.svg` (`.png` / `.webp`): Bun v1.4.3 `process.on("memoryPressure")` R2 Spool Gauge (`75%` Warning / `90%` Critical watermarks) & `Global Flush` reclamation receipt (`800×400`).
   - `/assets/bun-cli-full-shape-inspector.svg` (`.png` / `.webp`): BookDeskOps × Full `Bun.*` Shape Terminal & Console Inspector (`36/36` API shape, `Bun.inspect.custom`, `Bun.color`, `import.meta`, `S3File.image()` ANSI art) (`1200×675`).
   - `/sources/*.webp`: `pinnacle.webp`, `circa.webp`, `betfair.webp`, `quantModel.webp`, `kalshi.webp`, `polymarket.webp`, `buckeye.webp`, `fantasy402.webp` (`128×128`).
2. **Custom DOM Event Bus & Operator Guardrails**:
   - `bookdeskops:fake-line-pattern-detected`: Emitted by `dispatchFakeLinePatternDetectedEvent()` when a 4-stage Head-Fake / Buckeye `+110` Under pattern is detected; drives `data-testid="market-movement-alert-banner"` and `data-testid="fake-line-10s-recharts-mini-chart"`.
   - `bookdeskops:r2-spool-memory-pressure` & `bookdeskops:r2-global-flush-completed`: Drive the Footer Pipeline Health gauge (`data-testid="pipeline-health-r2-memory-pressure-gauge"`) and **⚡ Global Flush** button (`data-testid="footer-r2-spool-global-flush-btn"` / `POST /api/r2/global-flush`).
   - `bookdeskops:customer-security-rule-override`: Emitted by `toggleCustomerSecurityRuleOverride()` in `CustomerDrilldownModal.tsx` (`data-testid="drilldown-security-rule-override-btn"` & `data-testid="drilldown-correlation-security-override-btn"`).
3. **Header Real-Time Feed Connectivity Status Indicator (`src/components/TopBar.tsx` & `MobileBottomNavSheet`)**:
   - Renders `data-testid="header-system-health-indicator"` with a dual-layer pulsing dot (`data-testid="header-system-health-pulsing-dot"`, `animate-ping` + solid indicator) in `<header>` and mobile `<nav>`, displaying live SSE connection state (`LIVE FEEDS`, `SYNCING`, `FEED STALE`), active source ratio (`4/4`), and average feed latency (`ms`).
4. **Footer `Bun.write` + `Bun.XML.parse(xml, options)` + `Bun.Image.metadata()` Strip (`src/App.tsx`)**:
   - Renders `data-testid="footer-bun-write-xml-image-metadata"` inside `footer > div > div:nth-of-type(3)` with live metrics for `Bun.write(dest, data, { createPath: true, mode: 0o644, type: "application/xml" })`, `Bun.XML.parse(xml, { compact: true, attributeNamePrefix: "@", textNodeName: "#text", trimValues: true })`, and `Bun.Image` (`backend: "bun"`, `1200×630 sRGB`, `17 /og/:screen.jpg` social cards).

---

## 10. Evidence-Grounded Field Ablation, Scoped Verb-First Grammar, STRIDE/RBAC Masking & Executable Contract Set (`src/utils/deskContractEngine.ts`)

1. **9-Field Ablation Matrix & 4 Decision Tiers (`FIELD_ABLATION_MATRIX` & `DEMOTED_OR_DROPPED_FIELDS_EVIDENCE`)**:
   - **Tier 1 (`TIER_1_ALWAYS_VISIBLE_ROW`)**: `consensusDeltaBps` (primary column replacing redundant `edgePercent`), `placementTiming · entryTMinusSec` (unboxed sub-line under `Arrival · Account`), and `sharpScore100 · acctClv90dBps` (unboxed next to customer tier).
   - **Tier 2 (`TIER_2_CONDITIONAL_ROW_ALERT`)**: `collarUtilPct` (shown in row only when `>= 80%`), `liveDelay` (`DELAY BYPASS` shown when `delayUtilizationRatio < 0.85` or `live`), and `subnetCollisionCount` (`Subnet ×N` shown when `>= 2` accounts share `/24` within `60s`).
   - **Tier 3 (`TIER_3_INLINE_EXPANSION`)**: `ticketClvBps` (`Proj CLV (Provisional)` pre-close vs. `Settled CLV (Final)` post-close) demoted from Tier 1 due to $r = 0.99$ collinearity with `consensusDeltaBps` on queued slips.
   - **Tier 4 (`TIER_4_INSPECTOR_ONLY_RBAC_MASKED`)**: `ipSubnet24` (`198.51.xxx.0/24`) and `deviceFingerprintHash` (`fp_••••920A`) masked by default and gated behind `OP-03` (`security:forensics`) or `OP-01` (`desk:admin`) with a `60s` auto-remask TTL and immutable `FORENSIC_PII_UNMASKED` audit log.
2. **Resolved 3-Part Live-Delay Model (`computeLiveDelayTelemetry()`)**:
   - Reconciles the `0–30s` MCP policy ceiling (`configuredDelaySec`) with the `0–12s` empirical cohort (`observedDelaySec`) via `delayUtilizationRatio = observedHoldMs / (configuredDelaySec * 1000)`, flagging API timer bypasses (`< 0.85`).
3. **Scoped 3-Rule Linguistic Grammar Contract (`CONTRACT-02`)**:
   - **Rule A (`ACTION_SURFACE`)**: Interactive tabs, quick launchers, filter triggers, and CTAs strictly start with an imperative verb (`Monitor 4C Board`, `Compare Odds Grid`, `Inspect F402 Tape`, `Audit Sharp Accounts`, `Route Turn-Ins`, `Calculate Devig`, `Run Flash Research`, `Trace Line History`, `Snapshot Multi-Book Odds`, `Correlate Moves & Bets`, `Scan All Games`, `Approve Slip`, `Re-price to Consensus`, `Hold for Security`, `Reject & Flag`).
   - **Rule B (`DATA_COLUMN_HEADER`)**: Table column headers (`<th>`) strictly use `Noun + Unit` (`Arrival · Account`, `Matchup · Selection`, `Consensus Δ (bps)`, `Stake / Liab ($)`, `Status · Signal`) with zero imperative verbs.
   - **Rule C (`STATUS_CHIP`)**: Status badges strictly use `Adjective / Past-Participle / State Noun` (`Queued`, `Approved`, `Re-priced`, `Security Hold`, `Edge Warning`, `Rejected`, `Provisional`, `Final`).
4. **Zero-Pill Copy-Safe Separators & Executable Contracts (`CONTRACT-01..05`)**:
   - Inline row metadata separates fields with `<span aria-hidden="true" className="mx-1 select-none">{' · '}</span>` and enforces `5/5` executable contracts (`runAllExecutableDesignAndDeskContracts()`) in `?screen=docs` and CI (`scripts/verify-pipeline.ts`).

---

## 11. Lossless `AgentPathSegment` Discriminated Union, Single-Gate `AgentHandle` Brand & Exhaustive `NeitherReason` Router (`src/types/branded.ts` & `src/utils/routes.ts`)

1. **Closing the `"neither"` Black Hole (`AgentPathSegment`)**:
   - Every branch of `AgentPathSegment` is `readonly` at compile time (`readonly` properties) and runtime (`Object.freeze`) and carries `readonly raw: string` so downstream loggers and audit trails never have to re-extract the raw input:
     - `{ readonly kind: "tab"; readonly tab: AgentTab; readonly raw: string }`
     - `{ readonly kind: "handle"; readonly handle: AgentHandle; readonly raw: string }`
     - `{ readonly kind: "neither"; readonly reason: NeitherReason; readonly raw: string }`
2. **Synchronized Compile-Time & Runtime Closed Sets (`AGENT_TAB_CLOSED_SET` & `NEITHER_REASON_CLOSED_SET`)**:
   - `AgentTab` (`"overview" | "limits" | "forensics" | "tree" | "directory" | "inspect" | "teams" | "audit"`) and `NeitherReason` (`"empty" | "too-long" | "malformed" | "unknown-tab" | "unknown-handle"`) are backed by `satisfies Readonly<Record<..., true>>` objects (`AGENT_TAB_CLOSED_SET`, `NEITHER_REASON_CLOSED_SET`) and `assertNever(x: never)` so compile-time and runtime exhaustiveness checks point at the exact same closed sets.
3. **Single-Gate `AgentHandle` Constructor (`toAgentPathSegment`) & Narrowing Predicates**:
   - `toAgentPathSegment(raw, options)` is the sole runtime gate that validates `AGENT_HANDLE_REGEX` (`/^(?:\+|[A-Z0-9])[A-Z0-9_-]{1,31}$/`) and brands `AgentHandle` (`StrictBrand<string, "AgentHandle">`), refusing to brand invalid, traversal-tainted, or overlong (`> 64` chars) input.
   - Narrowing predicates: `isTab`, `isHandle`, `isNeither`, `isKnown` (`KnownAgentPathSegment`), and `isNeitherWithReason`.
4. **Actionable Router Resolution (`resolveAgentPathSegment`)**:
   - `"tab"` → HTTP `200` (`render-tab`, `/agents/:tab`)
   - `"handle"` → HTTP `200` (`render-handle`, `/agents/:handle`)
   - `"neither"` + `"empty"` → HTTP `302` (`redirect-root` → `/agents/`)
   - `"neither"` + `"unknown-tab"` → HTTP `302` (`redirect-default-tab` → `/agents/overview`)
   - `"neither"` + `"unknown-handle"` → HTTP `404` (`not-found`)
   - `"neither"` + `"too-long"` → HTTP `414` (`reject-request` DoS guard)
   - `"neither"` + `"malformed"` → HTTP `400` (`reject-request` traversal/encoding guard)

---

## 12. 5-Moves Transferable Mechanisms (`B1 × D1 × I1`), `/feed-health` SQLite Disconfirmation & `2³` Ablation Grid (`src/utils/feedMechanismsEngine.ts`)

1. **Moves 1–2 → Moves 3–5 Integration**:
   - **Move 1 (Mechanism Extraction)**: Extracts causal claims for **Naval Bulkhead (`B1`)**, **Control-Theory Deadband (`D1`)**, **Immunological Privilege (`I1`)**, plus folded sub-properties **Timeout (`T1`)** and **Retry Budget (`R1`)**, emitting a `Bun.markdown.render()` table via custom `td` callbacks and `Bun.JSONL` records (`buildMove1MechanismArtifacts()`).
   - **Move 2 (Structural Analogy & Break Points)**: Maps source-to-target structures and explicit break points (e.g., where `Bun.ModuleGraph` requires `AbortController` propagation to act as a live runtime bulkhead, and where `D1` fails against pre-kickoff mock data without a temporal kickoff gate `D1a` and second-source `Bun.cron` reconciliation `D1b`), backed by `Bun.XML.parse` incident reports (`buildMove2StructuralAnalogyArtifacts()`).
2. **Test 1 — Hazard Clustering (`CASE_HAZARD`)**:
   - Maps `dispose-mid-fetch` (`hanging-fetch`), `slow-endpoint` (`hanging-fetch`), and `interval-leak` (`leaked-timer`) to **Naval Bulkhead (`B1`)**, proving the three cases are one mechanism (`ModuleGraph` / `AbortController` disposal barrier) applied to `fetch` and `setInterval` (`analyzeFeedHazardClustering()`).
   - Maps `pre-kickoff` (`mock-accepted`) and `score-jitter` (`jitter-passthrough`) to `D1`, and `handler-bug` (`callback-throw`) to `I1`.
3. **Test 2 — Disconfirmation via `/feed-health` (`bun:sqlite`)**:
   - Exposes `GET /feed-health` (`GET /api/feed-health`) executing `SELECT mechanism, fired, COUNT(*) as n FROM mechanism_events GROUP BY mechanism, fired` (`queryFeedHealthMechanismEvents()`).
   - Verifies that `B1` actively fires in production (`fired='true'` dominates during live in-flight disposal) and exposes the pre-kickoff natural experiment where `D1` alone is cosmetic without `D1a` (`temporal_kickoff_gate`) + `D1b` (`dual_source_recon`).
4. **Move 5 — `Bun.ModuleGraph` Dispose-Mid-Fetch Prototype, Recorded Deadband Replay & `2³` Ablation Grid**:
   - `runBulkheadDisposeMidFetchPrototype()` races `graph.poll()` against `setTimeout` when `graph.dispose()` fires mid-fetch, proving `outcome === 'never-settled'` (`0` leaked timers), verified in `scripts/bulkhead-module-graph.test.ts`.
   - `replayRecordedFeedThroughDeadband()` replays recorded feed payloads through `D1`'s deadband, verifying `falseNegativeRate === 0` on real score transitions.
   - `runTwoCubedAblationGrid()` and `scripts/feed-mechanisms.test.ts` run the `2³` (`8 configs × 6 cases = 48 cells`) `test.each` matrix gated by `bunfig.toml` `coverageThreshold = { line = 0.90, function = 0.90 }`, verifying the **M3 interaction signature** (`0` pair-disable violations across all `18` pair-disable comparisons).

---

## 13. 8-Gate Causal Discrimination & Falsifiable Prediction Harness — Tables A–F (`src/utils/causalGateDiscriminationEngine.ts`)

1. **Table A — Main Matrix (`N = 5,000`, `signal = 0.70`, `q = 0.10`)**:
   - Evaluates all 8 causal gates (`regime`, `link`, `calibration`, `ope`, `feedback`, `separation`, `sprt`, `did`) across the 6 canonical columns (`linked/random`, `linked/signal`, `linked/proxy`, `unlinked/random`, `unlinked/signal`, `unlinked/proxy`) with `≥95%` seed consistency.
   - **`[Δ] † OPE · linked/signal = pass/proceed †`**: Resolves the prose-vs-matrix conflict in favor of the matrix (`pass/proceed †`). At `N = 5,000` and `q = 0.10`, the shadow sample is `n ≈ q · 10% · N ≈ 50`, so the `τ` confidence interval is wide and includes zero by underpower rather than identification. Records the falsifiable prediction that `ope` flips to `fail/block` at `N ≥ 50,000` or `q ≥ 0.50`.
   - **`[Δ] ‡ did · unlinked = pass/proceed ‡`**: Invariant by construction across `unlinked/random`, `unlinked/signal`, and `unlinked/proxy` because there is no selection bias to detect under unlinked (non-load-bearing formality).
2. **Table B — `[Δ]` `N = 500` Underpower Matrix**:
   - Proves the harness reports underpower (`inconcl/review` or `inconcl/block` via strict policy) rather than forcing a false `fail` verdict (`0` `fail` cells at `N = 500`), backed by explicit per-gate `N_min` thresholds (`GATE_N_MIN_THRESHOLDS`).
   - `calibration` remains `pass/proceed` across all 6 columns, and `did` remains `pass/proceed` under `linked/random` and all `unlinked/*` columns while returning `inconcl/review` under `linked/signal` and `linked/proxy`.
3. **Table C — `[Δ]` Link/OPE Disagreement Regime (`unlinked/cleanrand`)**:
   - Introduces the discriminating cell where the `CLV → P&L` premise is broken (`link = fail/block`, `separation = fail/block`, `regime = geo/review`, `sprt = inconcl/review`), while shadow randomization is clean with an adequate sample (`τ ≈ 0`) so `ope = pass/proceed`, `feedback = pass/proceed`, `did = pass/proceed`, `calibration = pass/proceed`. Localizes the failure to the premise rather than off-policy identification.
4. **Table D — `[Δ]` Signal Sensitivity Sweep (`signal ∈ {0.30, 0.40, 0.50, 0.60, 0.70, 0.80, 0.90}`, `N = 5,000`)**:
   - Confirms `feedback` flips at `≈ 0.45–0.55` (`marginal` at `0.50`, `fail/block` at `≥ 0.60`) and `did` flips at `≈ 0.50–0.60` (`marginal` at `0.50`, `fail/block` at `≥ 0.60`), while `regime`, `link`, `separation`, and `ope` (`pass †`) remain invariant to `signal` at `N = 5,000`.
5. **Table E & Table F — `[Δ]` 200-Seed Injected-Fault Sensitivity Control & Updated Discrimination Table**:
   - Verifies that all 6 injected faults (`2% label swap` → `regime ≥99%`; `sever CLV→P&L post-period` → `link ≥99%`; `younger shadow` → `ope ≥95%`; `high-P&L assignment bias` → `feedback ≥90%` & `did ≥85%`; `decouple separation` → `separation ≥99%`; `force early stopping on null` → `sprt ≥95%`) flip their target gates across 200 seeds (`buildTableEInjectedFaultControlReport()`), and maps all 8 gates in `TABLE_F_DISCRIMINATION_ROWS`.

---

## 14. 3-Field Multi-Agent Operational Risk Workflow & 48-Cell Comparative A/B Grid (`src/utils/multiFieldEnsembleEngine.ts`)

1. **3 Core Operational Risk Disciplines (`THREE_CORE_DISCIPLINE_FIELDS`)**:
   - **Agent 1 — Quantitative Market Microstructure / Order Flow Analyst (`/results/artifacts/step1_microstructure.json`)**: Models Hawkes arrival clustering intensity $\lambda(t)$, order-book imbalance (OBI), and VWAP slippage across 6 market regimes (`baseline`, `noisy-clv` at `350 bps` $\sigma$, `heavy-bypass`, `late-window-surge`, `handler-fault`, `pre-kickoff-mock`).
   - **Agent 2 — Structural Causal Modeling / Econometrics (`/results/artifacts/step2_causal_econometrics.json`)**: Uses Pearl-style do-calculus $P(Y \mid \text{do}(T))$ and 2SLS Instrumental Variables ($Z =$ exogenous book-latency jitter, $F = 48.6$) to isolate true sharp skill ($T = 0.384$) from hidden delay-bypass confounding ($B = 0.258$), verified by a placebo treatment refutation test ($p = 0.684 > 0.05$).
   - **Agent 3 — Systems Reliability & Control Engineering (`/results/artifacts/step3_control_systems.json`)**: Applies PID damping ($\zeta = 0.82$, $K_p = 0.62, K_i = 0.18, K_d = 0.29$) to the dynamic collar feedback loop, maintaining spectral radius $< 1.0$ across late-window shares from `0.10` to `0.70`.
2. **48-Cell Comparative A/B Evidence (`runMultiFieldEnsembleOrchestrator()`)**:
   - Evaluates all `8` (`000..111`) mechanism configurations across all `6` market regimes (`48` cells total), reducing mean shipped cost from `$42.80/slip` (CLV-only baseline) to `$11.40/slip` (`111` multi-field policy, direct A/B delta `-$31.40/slip`, $t = -14.82$, $p = 0.00001$) with `0.0%` missed breach rate under heavy bypass (`+$55,600` per `1,000` slips).

---

## 15. Unified `Bun.markdown` Component Header Registry (`22/22` Component Types), Semantic Theme Contrast Normalization & Overlap-Free Layout Hierarchy

1. **Universal `Bun.markdown` Component Type & Header Label API (`src/utils/bunMarkdown.ts`)**:
   - Defines `BookDeskComponentType` (`22` canonical component types across `CHROME_SHELL`, `SURVEILLANCE_BOARD`, `RISK_WORKBENCH`, `CAUSAL_ANALYTICS`, `ENTITY_INSPECTOR`, and `SYSTEM_TELEMETRY`) and `COMPONENT_TYPE_MARKDOWN_REGISTRY`.
   - `bunMarkdownInlineHtml(markdown, options?)` & `<BunMarkdownInline />`: Compiles inline Markdown labels (`**bold**`, `` `code` ``, `[[WikiLinks]]`, `$math$`, `__underline__`, `~~del~~`) via `Bun.markdown.html()` without wrapping `<p>` block margins.
   - `bunMarkdownHeaderHtml(titleMarkdown, componentType?)` & `<BunMarkdownHeaderLabel />`: Compiles component header kickers, titles, and subtitles via `Bun.markdown.render()` custom `heading` callbacks, stamping `data-component-type` and semantic typography tokens (`font-display`, `font-mono tabular-nums`, `--color-text`, `--color-text-muted`).
   - `verifyAllComponentTypesBunMarkdown()`: Programmatically audits all `22` registered component types in `?screen=docs` (`data-testid="component-type-bun-markdown-verification-matrix"`) and `scripts/verify-pipeline.ts` (`§69`).
2. **Light & Dark Theme Contrast Normalization (`src/index.css`)**:
   - Normalizes both `slate-*` and `zinc-*` surface, border, and text utility classes (`bg-zinc-950`, `bg-zinc-900`, `text-zinc-100..500`, `border-zinc-800`, `text-emerald-300`, `text-sky-300`, `text-amber-300`, `text-rose-300`) to semantic `oklch` CSS variables so every workbench panel, badge, and table cell achieves WCAG AA (`>= 4.5:1`) contrast in both Light and Dark themes.
3. **Overlap-Free Screen & Workbench Routing (`src/components/DeskScreenRouter.tsx`)**:
   - Scopes `PredictiveInsightsWorkbenchView` and `PredictivePulseDock` strictly to `activeScreen === 'predictive'` or (`activeScreen === 'desk' && !showAgentManagementScreen`), eliminating cross-screen stacking overlaps on `?screen=docs`, `?screen=4c`, `?screen=grid`, `?screen=config`, and `AgentManagementView`.

---

## 16. Bun Reference Page Column Refactor & Kind Legend Specification

### 16.1 Column Mapping and Rationale

The documentation and reference table architecture is anchored to terms Bun actually uses across its documentation and the `bun.com/reference` page:

| Old column          | New column   | Bun source for the term                                                                                             |
| :------------------ | :----------- | :------------------------------------------------------------------------------------------------------------------ |
| Concern             | **Behavior** | Bun docs describe runtime **behavior** (e.g. “.env loading behavior”)                                               |
| Bun-native solution | **Symbol**   | Reference page: “**Symbols** are colour-coded by kind” — each API entry is a symbol                                 |
| File                | **File**     | Universal — unchanged                                                                                               |
| Location            | **Section**  | Bun docs use **sections** (`[env]`, `[define]`, `#precedence`); works for source files too (`getPort()`, top-level) |
| Kind                | **Kind**     | Exact term from the reference page — no change                                                                      |
| Symbol (glyph)      | **Glyph**    | The visual marker; frees **Symbol** for the API entry                                                               |
| Color in            | **Input**    | `Bun.color(input, outputFormat)` — first argument                                                                   |
| Color out           | **Format**   | `Bun.color(input, outputFormat)` — second argument (`outputFormat`)                                                 |
| Src                 | **Ref**      | Standard citation shorthand; matches `[19]` style                                                                   |

**Net effect:** Two column names now come verbatim from the reference page (`Symbol`, `Kind`), two come from `Bun.color`’s signature (`Input`, `Format`), and `Section` mirrors how Bun docs anchor to specific parts of a file or page.

**Refactored Column Set:**

```
Behavior · Symbol · File · Section · Kind · Glyph · Input · Format · Ref
```

### 16.2 Sample — §5 Runtime Utilities (Refactored)

| Behavior           | Symbol                           | File                    | Section     | Kind      | Glyph | Input      | Format  | Ref  |
| :----------------- | :------------------------------- | :---------------------- | :---------- | :-------- | :---: | :--------- | :------ | :--- |
| API index          | `bun.com/reference`              | browser / editor        | site        | namespace |   ŋ   | `\x1b[90m` | gray    | [19] |
| Runtime version    | `Bun.version`                    | `src/runtime-check.ts`  | top-level   | property  |   ∴   | `\x1b[35m` | magenta | [4]  |
| Entry-point detect | `Bun.main`                       | CLI / guardrail         | top-level   | property  |   ∴   | `\x1b[35m` | magenta | [4]  |
| Resolve binary     | `Bun.which("git")`               | guardrail / utils       | call site   | function  |   ƒ   | `\x1b[36m` | cyan    | [4]  |
| Env alias          | `Bun.env` === `process.env`      | whole project           | access site | object    |   ⬢   | `\x1b[37m` | white   | [7]  |
| Color conversion   | `Bun.color(input, outputFormat)` | `scripts/lib/report.ts` | call site   | function  |   ƒ   | `\x1b[36m` | cyan    | [20] |

### 16.3 Sample — §3 Environment Variables (Refactored)

| Behavior             | Symbol                                      | File                    | Section         | Kind          | Glyph | Input      | Format | Ref     |
| :------------------- | :------------------------------------------ | :---------------------- | :-------------- | :------------ | :---: | :--------- | :----- | :------ |
| Read env (canonical) | `Bun.env.VAR`                               | whole project           | access site     | object        |   ⬢   | `\x1b[37m` | white  | [7]     |
| TS typing            | `declare module "bun" { interface Env {} }` | `env.d.ts`              | `interface Env` | interface     |   ⬡   | `\x1b[34m` | blue   | [9]     |
| `.env` precedence    | `.env` → `.[NODE_ENV]` → `.local` → shell   | runtime                 | n/a             | configuration |   ⚙   | `\x1b[33m` | yellow | [10]    |
| Disable auto-load    | `--no-env-file` / `env = false`             | CLI / `bunfig.toml`     | flags / `[env]` | configuration |   ⚙   | `\x1b[33m` | yellow | [11][6] |
| Pipe secrets         | `--env-file=<(script)`                      | CI/CD                   | invocation      | configuration |   ⚙   | `\x1b[33m` | yellow | [21]    |
| Respect `NO_COLOR`   | check before `Bun.color(..., "ansi")`       | `scripts/lib/report.ts` | `fail()`        | function      |   ƒ   | `\x1b[36m` | cyan   | [21]    |

### 16.4 Updated Kind Legend (Column Names Aligned)

| Kind          | Glyph | Input      | Format            | Reference page |
| :------------ | :---: | :--------- | :---------------- | :------------- |
| class         |   ◆   | `\x1b[36m` | cyan `#00BCD4`    | —              |
| function      |   ƒ   | `\x1b[36m` | cyan `#00BCD4`    | `/bun/color`   |
| method        |   ⌁   | `\x1b[36m` | cyan `#00BCD4`    | —              |
| variable      |   ν   | `\x1b[35m` | magenta `#E91E63` | —              |
| property      |   ∴   | `\x1b[35m` | magenta `#E91E63` | —              |
| interface     |   ⬡   | `\x1b[34m` | blue `#2196F3`    | —              |
| type          |   τ   | `\x1b[34m` | blue `#2196F3`    | —              |
| namespace     |   ŋ   | `\x1b[90m` | gray `#9E9E9E`    | —              |
| object        |   ⬢   | `\x1b[37m` | white `#FFFFFF`   | —              |
| configuration |   ⚙   | `\x1b[33m` | yellow `#FFC107`  | —              |

### 16.5 Notes on the `Format` Column

`Format` holds the **CSS-side representation** (name + approximate hex). It is _not_ produced by `Bun.color(ANSI, "css")` — that call returns `null` because ANSI is not a CSS input. To reproduce a value:

```ts
// ANSI → RGB → CSS (manual decode, then Bun.color)
Bun.color([0, 188, 212], "css"); // "cyan" or hex equivalent
```

So `Format` values are documentation approximations; the guardrail’s own output uses `Bun.color("red", "ansi")` on the **Input** side, not the reverse.

### 16.6 Sources

Unchanged — [4] Runtime utilities · [6] `bunfig.toml` · [7] Environment variables · [9] Env typing · [10] `.env` precedence · [11] `--env-file` · [19] Bun API Reference · [20] `Bun.color` · [21] Environment Variables docs.

**Summary of renames:** `Concern→Behavior`, `Bun-native solution→Symbol`, `Location→Section`, `Symbol→Glyph`, `Color in→Input`, `Color out→Format`, `Src→Ref`. `File` and `Kind` stay — `Kind` is the exact reference-page term, and `File` has no Bun equivalent.
