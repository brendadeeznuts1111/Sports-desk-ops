/**
 * @file lib/build_public_config.ts
 * @description Reader for the object-style `__BUILD_PUBLIC_CONFIG__` define registered in
 * `lib/build_constants.ts`.
 *
 * A build passes `defineMap({ __BUILD_PUBLIC_CONFIG__: config })`; the registry serializes it with
 * `JSON.stringify`, emits a dotted define per scalar leaf so a false feature flag's branch is
 * eliminated, and refuses any credential-shaped key or URL userinfo. Only public config (URLs,
 * timeouts, retries, feature flags) can reach this reader; secrets stay in `Bun.secrets`.
 * In an unbundled run the identifier is undeclared and the reader returns `null`.
 */

import type { PublicConfigObject } from "./build_constants.ts";

declare const __BUILD_PUBLIC_CONFIG__: PublicConfigObject;

export class BuildPublicConfig {
  /** The compiled-in public config, or `null` when the build defined none. */
  static get(): PublicConfigObject | null {
    return typeof __BUILD_PUBLIC_CONFIG__ === "undefined"
      ? null
      : __BUILD_PUBLIC_CONFIG__;
  }
}
