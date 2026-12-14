# LinePros documentation registry (docs.linepros.com)

Status: implemented and verified against the live documentation library on 2026-12-13.

| File                                                             | Role                                                                                           |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `design/linepros.sources.toml`                                   | Declarative manifest: 3 required books, discovery settings, 11 Manager Tools anchors           |
| `design/linepros.sources.d.toml.ts`                              | Types for the TOML module (arbitrary-extension declaration, like `tokens.d.toml.ts`)           |
| `packages/sportsdesk-ops/src/catalog/linepros_docs_r2_ingest.ts` | Bounded fetch, discovery, single-page HTML→markdown parse, 64 KiB chunking, R2 CAS publication |
| `packages/sportsdesk-ops/tests/linepros_docs_r2_ingest.test.ts`  | 12 contract/resilience/parsing tests (all mocked fetch; no network in tests)                   |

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

1. Validate the manifest (fail closed).
2. Fetch the library root (20 s deadline, 16 MiB cap, `text/html` required, login-form redirect heuristic).
3. Discover `/books/<slug>.html` exports (external origins filtered, deduped, capped at 32).
4. Fetch every explicit + discovered book and parse `page-N`/`chapter-N` anchors into markdown with YAML
   frontmatter (book, anchor, role, subsystem, title, source URL, source sha).
5. Assert all 11 required anchors were seen.
6. Chunk the JSON payload into content-addressed 64 KiB chunks.
7. CAS-promote `manifests/linepros-docs/latest` with generation bump, full-jitter retry (3 attempts), and
   schema v2 (version tuple, Bun version/revision, lock sha, sources sha, library-root sha, actor,
   chunk keys, payload sha, section metadata).

Resilience: the three `required = true` books fail the run; discovered books that 404/fail/parse empty
are skipped and recorded in `manifest.unavailableBooks`. Caps were raised from the proposal's 10 s/8 MiB
because the live Manager Tools export is ~7.53 MiB (90% of the old cap): now 20 s/16 MiB.

## Live verification (2026-12-13)

Real `docs.linepros.com` + mock R2 transport:

- **16 books / 113 sections** (manager 27, PAM 10, `pams-manual` 23, `pam-cash-bonus-and-freebets` 9, + 12 more)
- **11/11 required anchors** present; loader/text parity passed; `unavailableBooks: []`
- **4** 64 KiB chunks; manifest 51,783 bytes; `sourcesTomlSha256` recorded; elapsed ~2.9 s
- Required anchor timings from the guide: 27 sections, ~7.5 MiB, ~2.3 s for that book alone

## Wiring: R2 transport, CLI, schedule

| File                                                                | Role                                                                                                                     |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `packages/sportsdesk-ops/src/catalog/linepros_docs_r2_transport.ts` | `createLineProsDocsR2Transport(s3)` adapter over the signed `R2S3Client` + CAS-equivalent `createMemoryR2CasTransport()` |
| `scripts/linepros_docs_ingest_cli.ts`                               | `ingest` (default) and `status` subcommands; `--dry-run`, `--json`, `--actor`, `--version`, `--help`                     |
| `infra/launchd/com.sportsdesk.linepros-docs-publish.plist`          | LaunchAgent template: daily (StartInterval 86400), RunAtLoad, 0600 env file, logs under state dir                        |

Transport behavior: `headManifest` reads ETag via `headEtag` and `generationU32` from the existing manifest
body; first publish sends `If-None-Match: *`, updates send `If-Match: <etag>` through
`writeWithMetadata`; `R2PreconditionFailedError` becomes a `412 PreconditionFailed` error that the
ingest retry loop recognizes; chunks are written with `application/octet-stream`.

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

- `packages/sportsdesk-ops/tests/linepros_docs_r2_ingest.test.ts` — 16 pass (anchor contract, drift, canonicalization, transient-challenge retry, reduced-index retry/fail-closed, chunking, CAS retry)
- `packages/sportsdesk-ops/tests/linepros_docs_r2_transport.test.ts` — 9 pass (R2 adapter CAS/If-Match/If-None-Match, readManifest, memory transport, end-to-end memory ingest, skip-if-unchanged, CLI help/status)
- Live CLI dry run: 16 books / 113 sections / 4 chunks / 11 anchors / 0 unavailable / ~4.7 s; identical payload sha across reruns
- **Live publish (2026-12-14T16:01:15Z)**: `manifests/linepros-docs/latest` ↔ generation 1, etag `2d322a65e1ae819cc8516fac53e90038`, payload `b4aef9a13e29…`, 4 chunks, actor `linepros-docs-ingest`; `linepros:docs:status` verified via signed S3 read
- Repeat ingest with the CLI → “unchanged (no writes)”, generation stayed 1
- LaunchAgent installed & loaded: `~/Library/LaunchAgents/com.sportsdesk.linepros-docs-publish.plist`, env file `~/.local/state/sportsdesk/linepros-docs.env` (R2 vars only, 0600); RunAtLoad run exited 0 and logged unchanged
- `plutil -lint` OK; repo `bun run typecheck` clean; repo hostname audit passes

## Remaining notes

- Public r2.dev URL for the manifest returns 401 (bucket is private): read it via `linepros:docs:status` (signed S3) or credentials — expected, not a gap.
- Root-library fetch failure is still fatal (deliberate fail-closed); if discovery should degrade to the 3 explicit books, that needs an explicit policy flag.
- `manifest.unavailableBooks` is additive on schema v2; consumers may ignore it.
- Skip-if-unchanged compares `payloadSha256` only. Forcing a re-publish of identical bytes would need a `--force` flag (not added; delete the manifest or bypass readManifest if ever needed).
