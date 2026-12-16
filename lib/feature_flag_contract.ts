/**
 * @file lib/feature_flag_contract.ts
 * @description Runtime validation for the compile-time feature SSOT (FEATURES, DESCRIPTIONS, BUILD_FEATURES).
 * `check:features` runs this before reporting the documentation blocks OK.
 */
import { BUILD_FEATURES, DESCRIPTIONS, FEATURES } from "../types/features.ts";

/** Return human-readable SSOT errors; an empty list means the feature definitions are coherent. */
export function checkFeatureFlagContract(
  features: readonly string[] = FEATURES,
  descriptions: Readonly<Record<string, string>> = DESCRIPTIONS,
  buildFeatures: Readonly<Record<string, readonly string[]>> = BUILD_FEATURES,
): string[] {
  const errors: string[] = [];
  if (features.length === 0) errors.push("FEATURES is empty");
  const seen = new Set<string>();
  for (const feature of features) {
    if (feature.trim() === "")
      errors.push("FEATURES contains an empty flag name");
    if (seen.has(feature)) errors.push(`duplicate FEATURES entry ${feature}`);
    seen.add(feature);
    if ((descriptions[feature] ?? "").trim() === "") {
      errors.push(`missing DESCRIPTIONS purpose for ${feature}`);
    }
  }
  for (const described of Object.keys(descriptions)) {
    if (!seen.has(described))
      errors.push(`DESCRIPTIONS has unknown flag ${described}`);
  }
  if (Object.keys(buildFeatures).length === 0)
    errors.push("BUILD_FEATURES has no targets");
  for (const [target, flags] of Object.entries(buildFeatures)) {
    if (flags.length === 0) errors.push(`BUILD_FEATURES.${target} is empty`);
    const targetSeen = new Set<string>();
    for (const flag of flags) {
      if (!seen.has(flag))
        errors.push(`BUILD_FEATURES.${target} has unknown flag ${flag}`);
      if (targetSeen.has(flag))
        errors.push(`BUILD_FEATURES.${target} has duplicate flag ${flag}`);
      targetSeen.add(flag);
    }
  }
  return errors;
}
