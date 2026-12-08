/**
 * Preloaded into every child Bun process a test spawns (via `BUN_OPTIONS`), so a spawned CLI that
 * falls through to the keychain is refused and logged for the parent test. See lib/keychain_guard.ts.
 */
import { KeychainGuard } from "../../lib/keychain_guard.ts";

KeychainGuard.install(import.meta.path);
