/**
 * `bun test` preload (bunfig `[test] preload`): no test reaches the real keychain. Any attempt in
 * this process or in a spawned child fails the test that made it, even when the code under test
 * swallows the error. See lib/keychain_guard.ts; proof in tests/keychain_guard.test.ts.
 */
import { afterEach } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  KEYCHAIN_GUARD_LOG_ENV,
  KeychainGuard,
} from "../../lib/keychain_guard.ts";

const log = join(
  tmpdir(),
  `sportsdesk-keychain-guard-${process.pid}-${Bun.randomUUIDv7()}.jsonl`,
);
process.env[KEYCHAIN_GUARD_LOG_ENV] = log;
KeychainGuard.install(
  fileURLToPath(import.meta.resolve("./keychain_guard_child.ts")),
);
process.once("exit", () => rmSync(log, { force: true }));

afterEach(() => {
  const violations = KeychainGuard.drain();
  if (violations.length > 0) {
    throw new Error(
      `ERR_TEST_REAL_KEYCHAIN: this test reached the real keychain:\n  ${violations.join("\n  ")}`,
    );
  }
});
