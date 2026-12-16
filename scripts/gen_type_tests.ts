import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { renderFeatureTypeTest } from "../lib/feature_flag_type_tests.ts";

const out = join(
  dirname(Bun.fileURLToPath(import.meta.url)),
  "../tests/bundle_types.test-d.ts",
);

writeFileSync(out, renderFeatureTypeTest());
