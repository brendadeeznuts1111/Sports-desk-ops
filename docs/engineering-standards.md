# Engineering standards

Canonical orientation for standards that landed on `main` (or are in-flight as held
drafts) as of 2026-12-02. Procedure stays in [runbooks](./runbooks/README.md);
this page is the short map. Re-check in-flight items against `main` before treating
a path as present.

The runtime pin is stable **Bun 1.4.5** (`1.4.5+a7733435c`): `.bun-version`,
`package.json` `engines.bun`, `packageManager`, and `@types/bun` must agree.
`bun run check:derived-contracts` is the gate. Historical measurements taken on
the earlier `1.4.4+38afee6c8` pin stay dated in place; do not rewrite them as if
they were taken on 1.4.5, and do not leave “the repo pins 1.4.4” as a current claim.

## `Bun.semver` (standing)

All versioning, semver comparisons, and range checks in first-party code must use
native `Bun.semver` (`Bun.semver.satisfies`, `Bun.semver.order`). Do not hand-roll
version parsing for comparisons, and do not add a third-party semver dependency for
desk code.

Known shape (also in [AGENTS.md](../AGENTS.md)):

- `Bun.semver.satisfies` takes only `(version, range)`. A third options argument
  such as `{ includePrerelease: true }` is ignored.
- A range is tuple-bound for prereleases:
  `satisfies("1.4.5-canary.1", ">=1.4.4-0")` is `false` even though that build is
  newer than the floor. Gate a floor with `Bun.semver.order(v, "1.4.4-0") >= 0`
  (see `lib/manager_fetch.ts`).

**Documented exception (do not swap out):** the npm `semver` package in
`devDependencies` is required by `tests/market_index.test.ts` so the Discover
catalog’s `engines.dsh` check matches upstream Harness install behaviour
(`includePrerelease: true`). That is a test-only compatibility shim, not a
precedent for application code.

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

## Contiguous arena slab (in-flight spec)

A self-describing contiguous arena slab (`ClvSlab`, wire magic `"SDSB"` /
`0x53445342`, schema `1.0`) is specified and expected to land as a separate held
draft after the `int32` work. It is **not on `main` and has no open PR in the
tracker yet**. Do not add relative links to the proposed files until they exist.

Planned shape (names only): `DataView` plus 64-byte-aligned `BigInt64Array`
rollups, four packed `Uint32Array` bit-planes (`PLANE_SPIKE`, `PLANE_BEAT_CLOSE`,
`PLANE_STEAM_ALIGN`, `PLANE_KEY_CROSS`), a packed per-row `u32` attribute mask,
ten `Int32Array` SoA columns, SWAR `popcnt32` / `bitPlaneAndNotCount` /
`bitPlaneAnd3NotCount`, `evaluateClvSlabKernel`, and hardened
`ClvSlab.fromWireBytes` (`SlabWireError` codes `ERR_SLAB_WIRE_MAGIC`,
`ERR_SLAB_WIRE_VERSION`, `ERR_SLAB_WIRE_TRUNCATED`, `ERR_SLAB_CAPACITY_FULL`).
Proposed modules: `lib/clv_bit_planes.ts`, `lib/clv_slab_view.ts`,
`lib/clv_slab_kernel.ts`, `tests/clv_slab.test.ts`.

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

This is the desk’s own MCP server, not the official Bun docs MCP in
[bun-mcp.md](./bun-mcp.md).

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
