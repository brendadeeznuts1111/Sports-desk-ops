#!/usr/bin/env bun
/**
 * @file scripts/check_credential_registry.ts
 * @description Fail when `config/desk-credential-registry.json` drifts from `lib/secret_manifest.ts`.
 *
 *   bun run check:credential-registry
 *
 * Prints names and counts only. Reads no keychain, environment value or secret store.
 */
import {
  CredentialRegistryDriftError,
  CredentialRegistryDuplicateStoreError,
  assertCredentialRegistryInStep,
} from "../lib/credential_registry.ts";

try {
  const registry = await assertCredentialRegistryInStep();
  const names = Object.keys(registry.credentials);
  const inManifest = names.filter(
    (name) => registry.credentials[name]?.secretManifest !== undefined,
  ).length;
  console.log(
    `check:credential-registry ok: ${names.length} names (${inManifest} from lib/secret_manifest.ts), ${Object.keys(registry.stores).length} stores`,
  );
} catch (error) {
  if (
    error instanceof CredentialRegistryDuplicateStoreError ||
    error instanceof CredentialRegistryDriftError
  ) {
    console.error(`${error.name}: ${error.message}`);
    process.exit(1);
  }
  throw error;
}
