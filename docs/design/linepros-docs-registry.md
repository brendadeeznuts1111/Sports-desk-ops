# LinePros documentation registry (docs.linepros.com)

Status: implemented and verified against the live documentation library on 2026-12-13; live R2 manifest published 2026-12-14.

| File                                                             | Role                                                                                           |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `design/linepros.sources.toml`                                   | Declarative manifest: 3 required books, discovery settings, 11 Manager Tools anchors           |
| `design/linepros.sources.d.toml.ts`                              | Types for the TOML module (arbitrary-extension declaration, like `tokens.d.toml.ts`)           |
| `packages/sportsdesk-ops/src/catalog/linepros_docs_r2_ingest.ts` | Bounded fetch, discovery, single-page HTML→markdown parse, 64 KiB chunking, R2 CAS publication |
| `packages/sportsdesk-ops/tests/linepros_docs_r2_ingest.test.ts`  | 27 contract/resilience/parsing tests (all mocked fetch; no network in tests)                   |

## Required anchors (contract)

`REQUIRED_MANAGER_ANCHORS` is enforced in code, not just in the TOML: removing one anchor from the
manifest fails ingestion before any network call with `ERR_LP_MISSING_REQUIRED_ANCHOR`.

| Anchor       | Role                               | Subsystem                     |
| ------------ | ---------------------------------- | ----------------------------- |
| `chapter-33` | `player_profiles_and_limits`       | `gslive_profile_edit`         |
| `page-146`   | `global_blocking`                  | `gslive_profile_edit`         |
| `page-147`   | `detailed_market_and_event_limits` | `gslive_profile_edit`         |
| `page-156`   | `vigorish_and_pricing`             | `gslive_profile_edit`         |
| `page-157`   | `sub_agent_configuration`          | `sportsdesk_hierarchy_ingest` |
| `page-161`   | `bulk_profile_changes`             | `gslive_profile_edit`         |
| `page-311`   | `last_bets_dashboard`              | `fantasy402_ticker_watch`     |
| `page-453`   | `player_reports`                   | `wagers_by_state`             |
| `page-454`   | `bot_detection_reports`            | `syndicate_rings`             |
| `page-455`   | `bettor_reports`                   | `customer_drilldown`          |
| `page-456`   | `weekly_player_reports`            | `gslive_tally`                |

## Provenance and typing decision

The original proposal imported the same TOML twice (`with { type: "toml" }` and
`with { type: "text" }`). Bun 1.4.5 does not make that safe: the two loaders share a cache entry, so
whichever import evaluates first decides the value type; with the TOML loader first, the text import
returns a parsed object and `Bun.TOML.parse` fails on `[object Object]`. A declaration named
`linepros.sources.toml.d.ts` also types the text import as the manifest object (three `TS2345`s).

Implemented instead:

- one value import with `with { type: "toml" }`, typed by `design/linepros.sources.d.toml.ts`;
- raw text read once via `readFileSync` for `sourcesTomlSha256`;
- provenance parity: `Bun.deepEquals(tomlLoaderObject, Bun.TOML.parse(rawText))` → `ERR_LP_TOML_DRIFT`;
- `validateManifestToml` validates schema, `https://docs.linepros.com` URLs, unique slugs, the three
  required books, anchor→book references, duplicate anchors, and the 11 required anchors before any
  fetch/upload.

## Ingestion flow

1. Validate the manifest (fail closed); provenance parity and required anchors are checked before any fetch.
2. Fetch the library root with a 20 s deadline covering headers and body, a 16 MiB cap enforced while
   streaming (`ERR_LP_OVERSIZE`), `text/html` required, and a login-form heuristic. A transient root
   failure is retried once; discovery is retried once when the index lists fewer than
   `MIN_DISCOVERED_BOOKS` (8) links, then fails with `ERR_LP_DISCOVERY_DEGRADED` unless
   `--allow-discovery-failure` was passed (explicit books only, `libraryRootSha256: null`).
3. Discover `/books/<slug>.html` exports (external origins filtered, deduped, capped at 32).
4. Fetch every explicit + discovered book and parse `page-N`/`chapter-N` anchors into markdown with YAML
   frontmatter. Transient book failures (network/timeout/408/429/5xx/empty challenge pages) are retried
   once for required and optional books; deterministic failures are not retried.
5. Assert all 11 required anchors were seen.
6. Compute each section/chunk over the canonicalized HTML (Cloudflare e-mail tokens normalized) and
   content-addressed 64 KiB chunk keys. No chunk is uploaded when an existing manifest has the same
   payload; only its missing chunks are written.
7. CAS-promote `manifests/linepros-docs/latest` with generation bump, full-jitter retry (3 attempts), and
   schema v2. Only precondition/412 errors are treated as CAS conflicts; other transport errors
   propagate unchanged and are not relabeled.

Resilience: required books fail the run; discovered books that remain unavailable are skipped and
recorded in `manifest.unavailableBooks`. Caps: 20 s deadline (headers + body) / 16 MiB streamed cap
(live Manager Tools export ~7.53 MiB). Cleanup never awaits an unbounded stream `cancel()`.

### Skip-if-unchanged

When the CLI runs without `--force` it reads the existing manifest (when the transport supports
`readManifest`) and compares the full manifest identity: every recorded field except `generationU32`,
`publishedAtMs`, and the version tuple's run date. A TOML label change, code commit, lockfile, Bun
build, library root page, book list, or payload therefore forces a new generation; a run-date-only
change or repeat run is a no-op that returns `unchanged: true`. If only manifest metadata changed
(same payload), existing `chunkKeys` are reused and no chunk is uploaded. `--force` always publishes.

## Live verification (2026-12-13)

Real `docs.linepros.com` + mock R2 transport:

- **16 books / 113 sections** (manager 27, PAM 10, `pams-manual` 23, `pam-cash-bonus-and-freebets` 9, + 12 more)
- **11/11 required anchors** present; loader/text parity passed; `unavailableBooks: []`
- **4** 64 KiB chunks; manifest 51,783 bytes; `sourcesTomlSha256` recorded; elapsed ~2.9 s
- Required anchor timings from the guide: 27 sections, ~7.5 MiB, ~2.3 s for that book alone

## Wiring: R2 transport, CLI, schedule

| File                                                                | Role                                                                                                                                                       |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/sportsdesk-ops/src/catalog/linepros_docs_r2_transport.ts` | `createLineProsDocsR2Transport(s3)` adapter over the signed `R2S3Client` + CAS-equivalent `createMemoryR2CasTransport()`                                   |
| `scripts/linepros_docs_ingest_cli.ts`                               | `ingest` (default) and `status`; `--dry-run`, `--json`, `--actor`, `--version`, `--force`, `--min-discovered-books`, `--allow-discovery-failure`, `--help` |
| `infra/launchd/com.sportsdesk.linepros-docs-publish.plist`          | LaunchAgent template: daily (StartInterval 86400), RunAtLoad, 0600 env file, logs under state dir                                                          |

Transport behavior: `headManifest` reads ETag via `headEtag` and `generationU32` from the existing manifest
body; first publish sends `If-None-Match: *`, updates send `If-Match: <etag>` through
`writeWithMetadata`; `R2PreconditionFailedError` becomes a `412 PreconditionFailed` error that the
ingest retry loop recognizes; chunks are written with `application/octet-stream`. If an existing
manifest's ETag is present but its body cannot be read, `headManifest` throws rather than reporting
generation 0, so a transient GET failure cannot reset publication history.

```sh
bun run linepros:docs:ingest                # publish to R2 (needs R2 creds: R2_ACCESS_KEY_ID,
                                            # R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME, CLOUDFLARE_ACCOUNT_ID|R2_ENDPOINT)
bun run linepros:docs:ingest --dry-run      # fetch + validate + chunk in memory; no R2 credentials
bun run linepros:docs:status [--json]       # read the published manifest (generation, sha, actor, …)
```

Install the daily job (replace the placeholders documented in the plist, validate with `plutil -lint`):

```sh
cp infra/launchd/com.sportsdesk.linepros-docs-publish.plist ~/Library/LaunchAgents/
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.sportsdesk.linepros-docs-publish.plist
```

The 0600 env file only needs the R2 credential variables (same materialized-env pattern as the
customer-patterns / book-ledger publishers); the runtime never invokes `op` or the Keychain.

### Determinism fix for scheduled runs

Cloudflare re-encodes e-mail obfuscation on every response (`data-cfemail="…"` and
`/cdn-cgi/l/email-protection#…`). Two fetches of the same guide previously produced different source
SHA-256s, different payload hashes and new content-addressed chunks on every run. `canonicalizeDocsHtml`
(called inside `fetchBookStackHtmlBounded` before hashing/markdown) clears those tokens: two
consecutive live dry runs now yield identical `payloadSha256` and chunk keys (observed `2be55626…`); a later session produced a different hash because the site HTML itself had changed between runs (the docs site is an editable source, not a constant).

### Verification

- `packages/sportsdesk-ops/tests/linepros_docs_r2_ingest.test.ts` — 27 pass (anchor contract, drift,
  canonicalization, transient-challenge retry, reduced-index retry/fail-closed, allow-discovery opt-in,
  root retry, transient-only policy, streaming cap + body deadline, CAS classification, chunking)
- `packages/sportsdesk-ops/tests/linepros_docs_r2_transport.test.ts` — 14 pass (R2 adapter CAS/If-Match/
  If-None-Match, readManifest, memory transport, end-to-end memory ingest, skip identity / provenance /
  corrupt-manifest republish, CLI help/status/flags)
- Live CLI dry run after the review fixes: 16 books / 113 sections / 4 chunks / 11 anchors / 0 unavailable
- **Live publish (2026-12-14T16:01:15Z)**: `manifests/linepros-docs/latest` ↔ generation 1, etag
  `2d322a65e1ae819cc8516fac53e90038`, payload `b4aef9a13e29…`, 4 chunks, actor `linepros-docs-ingest`;
  `linepros:docs:status` verified via signed S3 read
- Repeat ingest with the CLI → “unchanged (no writes)”, generation stayed 1
- LaunchAgent installed & loaded: `~/Library/LaunchAgents/com.sportsdesk.linepros-docs-publish.plist`,
  env file `~/.local/state/sportsdesk/linepros-docs.env` (R2 vars only, 0600); RunAtLoad run exited 0
  and logged unchanged
- `plutil -lint` OK; repo `bun run typecheck` clean; repo hostname audit passes

## Remaining notes

- Fail-closed remains the default: a root fetch failure or a reduced index aborts unless the operator
  passes `--allow-discovery-failure` / lowers `--min-discovered-books`.
- Public r2.dev URL for the manifest returns 401 (bucket is private): read it via `linepros:docs:status`
  (signed S3) or credentials — expected.
- `manifest.unavailableBooks` is additive on schema v2; consumers may ignore it.
- Ops: `~/.local/state/sportsdesk/linepros-docs.env` is a filtered copy of the R2 credential variables.
  Rotating the R2 key requires regenerating it alongside `customer-patterns.env` and `book-ledger.env`; a
  failed daily run is visible in `launchctl print` and `~/.local/state/sportsdesk/linepros-docs.stderr.log`
  (no alert wired yet).
- The LaunchAgent runs against the working tree at `~/code/sportsdesk-ops`; after this PR lands, switch
  that checkout to the merged main branch so the schedule runs the reviewed code.
