import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { BUILD_FEATURES, DESCRIPTIONS, FEATURES } from "../types/features.ts";
import {
  FEATURE_FLAGS_END,
  FEATURE_FLAGS_START,
  FEATURE_TARGETS_END,
  FEATURE_TARGETS_START,
  renderFeatureFlagTable,
  renderFeatureTargetsBlock,
} from "../lib/feature_flag_docs.ts";

for (const f of FEATURES) {
  if (!(f in DESCRIPTIONS)) throw new Error(`Missing description for ${f}`);
}

const scriptDir = dirname(Bun.fileURLToPath(import.meta.url));
const readmePath = join(scriptDir, "../types/README.md");
const readme = readFileSync(readmePath, "utf8");

const table = renderFeatureFlagTable();

const s = readme.indexOf(FEATURE_FLAGS_START);
const e = readme.indexOf(FEATURE_FLAGS_END);
if (s === -1 || e === -1 || e < s) {
  throw new Error(
    `Missing or misordered ${FEATURE_FLAGS_START} / ${FEATURE_FLAGS_END} in types/README.md`,
  );
}

writeFileSync(
  readmePath,
  readme.slice(0, s + FEATURE_FLAGS_START.length) +
    "\n" +
    table +
    "\n" +
    readme.slice(e),
);

// Synchronize the generated BUILD_FEATURES target matrix in the example README
const examplesReadmePath = join(
  scriptDir,
  "../examples/feature_flags/README.md",
);
const examplesReadme = readFileSync(examplesReadmePath, "utf8");
const targetStart = examplesReadme.indexOf(FEATURE_TARGETS_START);
const targetEnd = examplesReadme.indexOf(FEATURE_TARGETS_END);
if (targetStart === -1 || targetEnd === -1 || targetEnd < targetStart) {
  throw new Error(
    `Missing or misordered ${FEATURE_TARGETS_START} / ${FEATURE_TARGETS_END} in examples/feature_flags/README.md`,
  );
}
writeFileSync(
  examplesReadmePath,
  examplesReadme.slice(0, targetStart + FEATURE_TARGETS_START.length) +
    "\n" +
    renderFeatureTargetsBlock() +
    "\n" +
    examplesReadme.slice(targetEnd),
);

// Synchronize dashboard SSOT config directly from types/features.ts

const dashboardPath = join(
  scriptDir,
  "../examples/feature_flags/dashboard.html",
);
if (existsSync(dashboardPath)) {
  let html = readFileSync(dashboardPath, "utf8");
  const ssotConfig = `<script id="sportsdesk-ssot-config">
      window.CANONICAL_FEATURES = ${JSON.stringify(FEATURES)};
      window.CANONICAL_BUILD_FEATURES = ${JSON.stringify(BUILD_FEATURES)};
      window.CANONICAL_DESCRIPTIONS = ${JSON.stringify(DESCRIPTIONS)};
    </script>`;
  html = html.replace(
    /<script id="sportsdesk-ssot-config">[\s\S]*?<\/script>/,
    ssotConfig,
  );
  writeFileSync(dashboardPath, html);
}
