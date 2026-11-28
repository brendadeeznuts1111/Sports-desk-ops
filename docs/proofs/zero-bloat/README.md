# Zero-Bloat SoA Proof — Bun-native port

Proof artifacts for the 32-bit wager handle and the lean SoA evaluator.

## Files

- `bit-packer.ts` — pure pack/unpack for the 32-bit wager handle
  (bridge 2b | channel 4b | flags 6b | cust 20b).
- `evaluate-lean-soa.ts` — Bun script that generates deterministic columns
  and runs the lean evaluator.
- `zero-bloat-efficiency-proof.html` — the interactive browser proof
  (already polished; includes a dynamic size badge).
- `bit-packer.test.ts` — pack/unpack round trip, field bounds, and max values.

## Run the Bun proof

From the repo root, with the pinned Bun 1.4.4:

```bash
~/.bun144/bin/bun docs/proofs/zero-bloat/evaluate-lean-soa.ts
~/.bun144/bin/bun docs/proofs/zero-bloat/evaluate-lean-soa.ts --size 100000 --runs 5
~/.bun144/bin/bun test docs/proofs/zero-bloat/bit-packer.test.ts
```

Or from this directory:

```bash
bun evaluate-lean-soa.ts
bun evaluate-lean-soa.ts --size 100000 --runs 5
```

## Embed the HTML proof

This file already lives under `docs/proofs/zero-bloat/`, so it can be
served or linked as a static page:

1. Link `docs/proofs/zero-bloat/zero-bloat-efficiency-proof.html` from the
   docs portal, a docs sidebar, or a `/proofs` route.
2. Optional: copy or symlink it into `static/` and serve it with `Bun.serve`
   or the existing webview server if you want it on the daemon static surface.

## Notes

- The bit layout here is the proof's wager handle. It is **not** the
  OPEN_TRADES slotmap word (`BridgeChannelPackedWord32`). Keep them separate.
- `evaluateLeanSoa` is allocation-light after the columns exist. The one-time
  `flagMask` / `sharpIdx` buffers are intentional and tiny compared with
  per-row objects.
- To feed real data: replace `generateColumns` with a single pass over a
  `Bun.sql` result set or an R2 stream into the four TypedArrays.
