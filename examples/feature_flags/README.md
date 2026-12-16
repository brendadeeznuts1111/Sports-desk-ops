# SportsDesk Feature Flags & IPC Showcase

Demonstrates compile-time dead-code elimination, TypeScript `Registry` augmentation, and cross-process IPC in `sportsdesk-ops`.

## Architecture

1. **`types/features.ts` (SSOT)**:
   - Declares known flags (`FEATURES`): `"DEBUG" | "PROD" | "TEST" | "ANALYTICS" | "EXPERIMENTAL"`.
   - Defines target selections (`BUILD_FEATURES`); the generated matrix is in Build Targets below.
2. **`types/bundle.d.ts`**:
   - Augments Bun's `Registry` interface using `Feature` so `feature()` rejects unknown flags at compile time.
3. **`scripts/gen_feature_flags.ts` & `scripts/gen_type_tests.ts`**:
   - Generates the `types/README.md` FLAGS table, this file's Build Targets block, and `tests/bundle_types.test-d.ts`.
   - `DESCRIPTIONS` map ensures adding a flag to `FEATURES` fails to compile until a description is provided.
4. **`examples/feature_flags/risk_engine.ts`**:
   - SportsDesk wager risk assessment logic using compile-time gated features (`EXPERIMENTAL`, `DEBUG`, `ANALYTICS`).
   - `activeBuildTarget()` reports `prod`, `test`, `dev`, or `unbundled` from the substituted flags and is echoed as `buildTarget` in each `RiskAssessment`.
5. **`examples/feature_flags/ipc_worker.ts`**:
   - Background risk scoring worker receiving wagers and returning assessments over Bun IPC (`serialization: "json"`).

## Build Targets

<!-- TARGETS:START -->

- `dev`: `["DEBUG", "TEST", "ANALYTICS", "EXPERIMENTAL"]`
- `prod`: `["PROD", "ANALYTICS"]`
- `test`: `["DEBUG", "TEST", "ANALYTICS"]`

<!-- TARGETS:END -->

`prod` excludes DEBUG, TEST, EXPERIMENTAL and retains ANALYTICS. There is no literal `DEV` flag: `DEBUG` is the dev-build marker; `dev` also enables `TEST`, `ANALYTICS`, and `EXPERIMENTAL`.

## Running the Showcase

```bash
bun run examples/feature_flags/demo.ts
```

The demo:

- prints the real `BUILD_FEATURES` target matrix,
- runs the IPC worker with the dev flags,
- builds `risk_engine.ts` for dev, test, and prod and verifies DCE,
- imports each transformed bundle in memory to assert its `buildTarget` and risk assessment,
- exits non-zero when any baseline check fails.

`tests/feature_flag_examples.test.ts` pins the target matrix, the unbundled baseline, and the dev/test flag subprocess behavior.

## Running Generators & Drift Verification

```bash
bun run gen:features
bun run check:features
```

`check:features` validates the feature SSOT contract, the generated FLAGS block against `FEATURES`/`DESCRIPTIONS`, the BUILD_FEATURES target matrix, the dashboard `sportsdesk-ssot-config` block, and the generated `tests/bundle_types.test-d.ts` type-test content. It no longer depends on a clean git diff, so unrelated README or dashboard content outside those generated blocks does not fail the gate. It reads the existing artifacts without running `gen:features` first, so stale generated output fails rather than being silently rewritten.
