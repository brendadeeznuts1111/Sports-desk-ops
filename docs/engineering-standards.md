# Engineering standards

Canonical orientation for standards that landed on `main` as of 2026-12-02.
Procedure stays in [runbooks](./runbooks/README.md); this page is the short map.
Nothing on this page is in-flight: every section below names code that is on
`main`. A standard that is still a held draft belongs in its PR, not here.

The runtime pin is stable **Bun 1.4.5** (`1.4.5+a7733435c`): `.bun-version`,
`package.json` `engines.bun`, `packageManager`, and `@types/bun` must agree.
`bun run check:derived-contracts` is the gate. Historical measurements taken on
the earlier `1.4.4+38afee6c8` pin stay dated in place; do not rewrite them as if
they were taken on 1.4.5, and do not leave “the repo pins 1.4.4” as a current claim.

## `Bun.semver` (standing)

Enforced by `no-restricted-imports` (`config/oxlintrc.json`, loaded via `bunfig.toml` `[lint].config`) and
`tests/bun_semver_policy.test.ts` (blocks third-party semver imports, dynamic
`import()` / `require()`, and non-root-dev dependencies; allowlists only
`tests/market_index.test.ts`).

Known shape:

- `Bun.semver.satisfies` takes only `(version, range)`. A third options argument
  such as `{ includePrerelease: true }` is ignored.
- A range is tuple-bound for prereleases:
  `satisfies("1.4.5-canary.1", ">=1.4.4-0")` is `false` even though that build is
  newer than the floor. Gate a floor with `Bun.semver.order(v, "1.4.4-0") >= 0`
  (see `lib/manager_fetch.ts`).

**Allowlisted exception (`tests/market_index.test.ts`):** root `devDependencies.semver`
matches upstream Harness install behaviour (`includePrerelease: true`). Measured on
stable Bun 1.4.5: for `">=0.2.0-0 <0.3.0-0"`, `semver.satisfies("0.2.2-rc.1", range,
{ includePrerelease: true })` is `true` while `Bun.semver.satisfies("0.2.2-rc.1",
range)` is `false`.

**Not comparators (leave alone):** the `^\d+\.\d+\.\d+…` regexes in
`lib/pm_policy.ts` (exact-version check), `lib/build_constants.ts` and
`scripts/build_signed.ts` (build-stamp shape), `scripts/nsh_desk_cli.ts` (extracts
the version string, then compares with `Bun.semver`), and
`packages/contracts/src/bun_release_channel.ts` (canary-token classifier) validate
or extract a version and never order two. Integer format versions
(`lib/schema_binary.ts`, `lib/schema_prod_dump.ts`, `lib/webp_metadata.ts`) and the
`ClvSlab` wire `major.minor` schema header are not package versions and are
compared as integers.

## Gate and audit script map

`./bin/dx scripts [substring]` groups every `package.json` script by prefix and
is the full catalog; `./bin/dx scripts --workspaces` lists the workspace scripts.
The gates below are the ones a change most often has to satisfy beyond
`typecheck`, `format:check`, `lint:check`, `verify:docs` and
`check:derived-contracts` (see [README.md](../README.md)).

| Script                                           | What it enforces                                                                                              |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `check:features`                                 | `gen:features` output (`tests/bundle_types.test-d.ts`, `types/README.md`, the feature-flag demo) is committed |
| `check:design-registry`                          | `design/registry.json` against its schema and the generated token registry                                    |
| `check:fetch-init`                               | `RequestInit` / `fetch` invariants across source (method casing, body typing, `Content-Type`)                 |
| `check:home-paths`                               | No tracked file hardcodes an operator home directory                                                          |
| `check:tracked-ignored`                          | No tracked file matches the repository's own `.gitignore`                                                     |
| `check:signal-honesty`                           | The signal-honesty rules in `docs/architecture/signal-honesty.md`                                             |
| `check:ledger-consistency`                       | `docs/evidence/ledger.json` agrees with itself and with `docs/openapi.json` (part of `verify:docs`)           |
| `check:oracle-frozen`                            | A Code Mode schema or snapshot change is paired with an oracle change                                         |
| `check:profile-snapshot`                         | The committed synthetic profile snapshot is current                                                           |
| `check:staged`                                   | Type-checks only the TypeScript files staged for commit                                                       |
| `check:plugin-boundaries`                        | One `dsh-plugin*` bundle does not import another bundle's tree                                                |
| `ci:code-mode`                                   | The sequential Code Mode gates: snapshot drift, oracle freeze, tests, mutation, guest probe                   |
| `lint:verify-surface`                            | The native linter surface: `bunfig.toml` `[lint]` and `config/oxlintrc*.json` against the linter's own rules  |
| `lint:canary:type-aware`                         | Type-aware native lint (`config/oxlintrc.type-aware.json`, `--deny-warnings`)                                 |
| `typecheck:ui` / `typecheck:ws`                  | Type checks for the UI and dashboard projects, and the workspace project references                           |
| `pack:check`                                     | Pack boundaries, `files` allowlists and `exports` targets of the `@sportsdesk-ops/*` workspaces               |
| `verify:licenses`                                | Fail-closed `bun pm licenses --prod` gate                                                                     |
| `audit:deps`                                     | `bun audit`                                                                                                   |
| `pm:prune:check`                                 | `bun prune --check` (nothing to prune)                                                                        |
| `naming:fitness`                                 | The executable naming-migration guarantees                                                                    |
| `validate:dashboard` / `validate:field-contract` | The dashboard TOML config, and `schema/wagers_field_contract.json`                                            |
| `audit:plugins` / `audit:branches`               | Plugin manifest vs `package.json` at the pinned commit, and worktree and branch hygiene                       |
| `hooks:install`                                  | Points git at the tracked `.githooks` directory (run once per clone)                                          |

## Code style

- Prefer **classes with static methods** over a pile of module-level helpers
  (`SportsdeskMcpDiscovery`, `SportsdeskMcpHttpPolicy`,
  `SportsdeskMcpCoreHelperTools`, `CodesignIdentity`).
- Validation is **fail-closed**: malformed input throws a named error with a
  stable code; do not guess, coerce, or skip a check to keep a path green.
- Do not skip tests or weaken gates to land a change.

## Separation rule (core vs brand)

New core logic uses generic module paths and error codes. Do not introduce new
brand or tenant identifiers into core modules, schemas, or fault codes. Brand
copy belongs in the brand layer only. Existing identifiers are left in place
until a later, explicit rename; this rule is about not adding more coupling.

## `int32` module type (on `main`)

[PR #583](https://github.com/bw496915-cmyk/Sports-desk-ops/pull/583) landed Bun’s
`int32` branded module type (`import type { int32 } from "bun"`) in the WebP,
anchor, and column hot paths, matching upstream `oven-sh/bun`.

- [`types/bun-int32.d.ts`](../types/bun-int32.d.ts) — ambient declaration until
  the pinned `@types/bun@1.4.5` exports `int32` (it does not today). The brand
  property is optional so a plain `number` (including `value | 0`) stays
  assignable.
- [`lib/int32.ts`](../lib/int32.ts) — `Int32` static helper class (`of`, `is`,
  `clamp`, `checked`, `add`, `sub`, `product`). `| 0` wraps silently, so
  untrusted lengths use fail-closed `Int32.checked` rather than `Int32.of`.
  Tests: `tests/bun_int32.test.ts`.

## Contiguous arena slab (on `main`)

[PR #586](https://github.com/bw496915-cmyk/Sports-desk-ops/pull/586) (merge
commit `c3777e7d`) landed `ClvSlab`: one self-describing, 64-byte-aligned
`ArrayBuffer` for CLV rows, wire magic `"SDSB"` / `0x53445342`, schema `1.0`,
little-endian. The slab is a `DataView` header, a `BigInt64Array` of eight
rollups, four packed `Uint32Array` bit-planes (`PLANE_SPIKE`,
`PLANE_BEAT_CLOSE`, `PLANE_STEAM_ALIGN`, `PLANE_KEY_CROSS`), a packed per-row
`u32` attribute mask, and ten `Int32Array` SoA columns. The first 128 bytes
(header plus rollups) are a compact summary that reads from a prefix slice
alone.

- [`lib/clv_bit_planes.ts`](../lib/clv_bit_planes.ts) — plane indices, SWAR
  `popcnt32`, `bitPlaneAndNotCount`, `bitPlaneAnd3NotCount`, and the packed
  row-attribute mask (`packRowAttrMask` / `unpackRowAttrMask`).
- [`lib/clv_slab_view.ts`](../lib/clv_slab_view.ts) — `ClvSlab`,
  `ClvSlabLayoutCalculator`, the header layout, and `SlabWireError`.
  `ClvSlab.fromWireBytes` recomputes the layout from `capacity` and rejects any
  header that disagrees (`capacity <= 0`, integer overflow, `length > capacity`,
  and mismatched `offI64` / `offBits` / `offRowMasks` / `offCols` /
  `colStrideBytes` / `slabBytes`). An input whose `byteOffset % 8 !== 0` (a
  WebSocket frame, a `Bun.zstdDecompress` result) attaches through one aligned
  copy; an aligned input is attached zero-copy.
- [`lib/clv_slab_kernel.ts`](../lib/clv_slab_kernel.ts) — `evaluateClvSlabKernel`,
  one linear pass that derives `COL_CLV_BPS`, rebuilds the four planes and the
  per-row signal nibble, and writes the rollups.
- [`tests/clv_slab.test.ts`](../tests/clv_slab.test.ts) — plane algebra,
  attribute-mask roundtrips, `Bun.mmap` and `Bun.zstdCompress` roundtrips, the
  unaligned-slice and compact 128-byte reads, kernel reference checks, and the
  fault paths.

`SlabWireError` carries a stable `code` and the failing `field`. Five codes are
on `main`: `ERR_SLAB_WIRE_MAGIC`, `ERR_SLAB_WIRE_VERSION`,
`ERR_SLAB_WIRE_TRUNCATED`, `ERR_SLAB_WIRE_LAYOUT` (the header region offsets,
capacity, length and size checks above), and `ERR_SLAB_CAPACITY_FULL` (append
past capacity). #586 did not add a throughput benchmark; the spec's
`fromWireBytes` attach-latency, kernel rows/s, and `bitPlaneAnd3NotCount`
words/s numbers are not recorded in the repository.

## `Bun.WebView` WebP metadata (on `main`)

`lib/webp_metadata.ts` is a strict, fail-closed RIFF/WEBP container and bitstream
header parser (no pixel decode). It walks chunks exactly, rejects reserved bits
the spec requires to be zero, and is the validation path for WebView screenshot
metadata. Faults are `WebpMetadataError` with stable `ERR_WEBP_*` codes. Landed
in [#578](https://github.com/bw496915-cmyk/Sports-desk-ops/pull/578).

## macOS Keychain codesigning and object-style `--define` (on `main`)

- Signed macOS compile: `scripts/build_signed.ts` pins a Developer ID thumbprint
  in the Keychain, signs with the hardened runtime and a minimal entitlement
  allow-list, and fail-closes on an unpinned or ambiguous identity
  (`CodesignIdentity`, `ERR_CODESIGN_*`). Verification of an already-signed
  binary is `lib/macos_codesign.ts` (read-only; never signs). Landed in
  [#579](https://github.com/bw496915-cmyk/Sports-desk-ops/pull/579) on top of
  the shared compile argv in [#576](https://github.com/bw496915-cmyk/Sports-desk-ops/pull/576).
- Compile-time constants are registered in `lib/build_constants.ts` and inlined
  as `--define=NAME:JSON`. Object-style defines are allowed (JSON objects /
  arrays; no functions, `undefined`, NaN, or bigint). Raw ad-hoc `--define`
  flags outside the registry are not.

## 11-tool MCP registry and discovery (on `main`)

`GET /.well-known/mcp.json` is served by `SportsdeskMcpDiscovery` in
`lib/sportsdesk_mcp_server.ts`. `SportsdeskMcpHttpPolicy` applies the shared
`/mcp` hardening headers and redacts JSON-RPC `error.data` strings.
The advertised catalog is read from a live in-memory `tools/list`, so the
manifest cannot drift from `/mcp`.

As of this writing the registry is **11** read-only tools (the discovery
manifest is the SSOT — do not treat the count as a pin):

1. `get_channel_provenance`
2. `get_bridge_channel_catalog`
3. `check_sor_slippage`
4. `decode_nsh_frame`
5. `get_trading_desk_kpis_and_sport_tree`
6. `get_live_line_trading_board`
7. `get_active_bet_blotter`
8. `get_liability_and_polymarket_liquidity`
9. `resolve_ppm_feed_endpoint`
10. `inspect_f402_server_timestamp`
11. `get_r2_manifest_contract`

The last three are the core helper tools (`SportsdeskMcpCoreHelperTools`):
PPM feed endpoint classification (no process env, no network), F402 server
timestamp / VIP inspection, and the R2 manifest / document-proxy contract.
Landed in [#571](https://github.com/bw496915-cmyk/Sports-desk-ops/pull/571)
and [#575](https://github.com/bw496915-cmyk/Sports-desk-ops/pull/575).

This is the desk’s own StreamableHTTP MCP server, not the official Bun docs MCP in
[bun-mcp.md](./bun-mcp.md).

Two local stdio MCP servers complement it and share the typed boundary-validation,
timeout, and secret-redaction handler (`McpToolHandler` in `lib/mcp_tool_handler.ts`):

- **`sportsdesk-desk`** (`scripts/mcp_desk_server.ts`, configured in `.cursor/mcp.json`
  and `mcp.json`): exposes the 11 read-only desk tools (including
  `sportsdesk_search` over `docs/agent-index.json`) documented in
  `skills/sportsdesk-desk-tools/SKILL.md`.
- **`dx`** (`scripts/mcp_dx_server.ts`, `bun run mcp:dx`): exposes the public-URL
  screenshot tool `shot` (`DX_MCP_TOOL_NAMES`), writing under `scratch/shots/` with no
  login, profile, or cookie inputs.

Repo-wide MCP tool schema, doc, config, and test-coverage parity is enforced by
`tests/mcp_handler_policy.test.ts`, and checked-in agent discovery index freshness
(`docs/agent-index.json`, generated by `bun run agent:index` and verified by
`bun run check:agent-index`) is enforced by `tests/agent_search_index_policy.test.ts`
inside `bun run test:repo-policies`.

## F402 and PLIVE unified read-only pipelines (on `main`)

- **F402:** `lib/f402_readonly_pipeline.ts` is one typed path from a
  document-proxy bet-ticker read (`GET /api/f402/bet-ticker` via
  `lib/f402_document_proxy_client.ts`) to enriched wagers: agent-id
  normalization, America/New_York server timestamps, VIP classification, and a
  fail-loud figure-date join (`runF402ReadOnlyPipeline`,
  `F402PipelineRowError` / `ERR_F402_PIPELINE_ROW`). The pipeline never scales
  ticker amount fields; settlement money comes only from the figure-date row.
  Landed in [#573](https://github.com/bw496915-cmyk/Sports-desk-ops/pull/573)
  (document-proxy client in [#559](https://github.com/bw496915-cmyk/Sports-desk-ops/pull/559)).
- **PLIVE / PPM:** `lib/plive_ppm_readonly.ts` is one read-only interface for
  Manager Tools reports and the PPM push feed. It composes
  `resolvePpmFeedUrl` (production `pandora.ganchrow.com` by default; vendor
  staging `spandora.ganchrow.com` only on an explicit override),
  `decodeCoefficientFrame`, explicit-window `getBetReport` / `summary-report`
  builders that require a proven `dateFilterBy` (`calcTime` | `logTime`) and
  pass `assertManagerRequestAllowed`, plus
  `lib/plive_report_semantics.ts` reconciliation. Nothing in this module opens
  a socket, sends a request, or reads a session. Landed in
  [#574](https://github.com/bw496915-cmyk/Sports-desk-ops/pull/574).

## Sleeper `"bun"` module types

Beyond `int32`, the repo imports Bun's `ServerWebSocketSendStatus`, `CompressionFormat`,
`ReadableSubprocess` and `ReadableSyncSubprocess` (inventory and measurements in
[`bun-upstream-reference.md`](./bun-upstream-reference.md#bun-module-types--types-82-measured-2026-12-02)).

- WebSocket sends: read `send()` / `publish()` results with
  [`WsSendStatus`](../lib/ws_send_status.ts) (`> 0` sent, `-1` backpressure, `0` dropped, or a delivered
  empty payload when the caller says so) rather than comparing against `-1` / `0` inline.
- Compression: stream with [`StreamCompression`](../lib/compression_stream.ts) and
  `CompressionFormat`; `CompressionStream("zstd")` is typed on `@types/bun@1.4.5`, so no `as never`
  cast. Keep `Bun.*Sync` and `Bun.Archive` paths buffered and say why where they are used.
- Child processes: declare piped children as `ReadableSubprocess` / `ReadableSyncSubprocess` and read
  them with [`SpawnOutput`](../lib/spawn_output.ts); do not add `stdout?.` guards or `!` assertions.
- Types the pinned `@types/bun` lacks (`int32`, `AotReport`) are tracked in `BunModuleBindings`;
  do not import an upstream-only alias without a shim and a test.
