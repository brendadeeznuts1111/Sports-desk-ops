#!/usr/bin/env bash
# Sequential Code Mode gates: snapshot drift -> oracle freeze -> property/unit/guest tests ->
# mutation -> guest probe. The host import allowlist runs once, in verify-changed.
# Each gate must pass before the next runs; a survived mutant below the break threshold fails the run.
set -euo pipefail

echo "== [1/5] snapshot drift (skipped when the operator book is absent) =="
if [ -f data/customer-profiles.json ]; then
  bun run check:profile-snapshot
else
  echo "skip: data/customer-profiles.json is absent (CI checkout)"
fi

echo "== [2/5] oracle freeze gate =="
bun run check:oracle-frozen

echo "== [3/5] bun test tests/code_mode/*.test.ts =="
bun test --only-failures tests/code_mode/*.test.ts

echo "== [4/5] stryker run (thresholds: high 80 / low 60 / break 60) =="
# Node/bunx cannot load @hughescr/stryker-bun-runner under the ws@5.2.8 override (ESM named
# imports); Bun's CJS interop can. Same entrypoint as `bun run mutation:code-mode`.
bun run mutation:code-mode

echo "== [5/5] QuickJS guest probe =="
bun run tests/code_mode/guest_probe.ts

echo "code-mode gates: PASS"
