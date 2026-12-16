/**
 * @file scripts/check_feature_flags.ts
 * @description Validate generated feature-flag artifacts against the SSOT without rewriting them.
 *
 * `check:features` runs this checker directly (no generator first): stale committed artifacts
 * fail instead of being silently rewritten. It validates the README FLAGS block, the example
 * target matrix, the dashboard SSOT config, the Registry type test and the SSOT contract.
 */
import { fileURLToPath } from "node:url";
import { checkFeatureTypeTest } from "../lib/feature_flag_type_tests.ts";
import { checkFeatureFlagContract } from "../lib/feature_flag_contract.ts";
import { FEATURES } from "../types/features.ts";
import {
  checkFeatureFlagDashboard,
  checkFeatureFlagsBlock,
  checkFeatureTargetsBlock,
} from "../lib/feature_flag_docs.ts";

const README_PATH = fileURLToPath(
  new URL("../types/README.md", import.meta.url),
);
const DASHBOARD_PATH = fileURLToPath(
  new URL("../examples/feature_flags/dashboard.html", import.meta.url),
);
const EXAMPLES_README_PATH = fileURLToPath(
  new URL("../examples/feature_flags/README.md", import.meta.url),
);
const TYPE_TEST_PATH = fileURLToPath(
  new URL("../tests/bundle_types.test-d.ts", import.meta.url),
);

const readme = await Bun.file(README_PATH).text();
const errors = [
  ...checkFeatureFlagContract(),
  ...checkFeatureFlagsBlock(readme),
  ...checkFeatureFlagDashboard(await Bun.file(DASHBOARD_PATH).text()),
  ...checkFeatureTargetsBlock(await Bun.file(EXAMPLES_README_PATH).text()),
  ...checkFeatureTypeTest(await Bun.file(TYPE_TEST_PATH).text()),
];
if (errors.length > 0) {
  for (const error of errors) console.error(`check:features: ${error}`);
  process.exit(1);
}
console.log(
  `check:features: SSOT OK; FLAGS block OK (${FEATURES.length} flags); dashboard SSOT config OK; target matrix OK; type test OK`,
);
