/**
 * @file packages/contracts/src/tokens.loader.js
 * @description Runtime-only TOML loader. Kept as JavaScript with a sibling `.d.ts` so the package's
 * `types` graph never contains a `.toml` import (that would force `allowArbitraryExtensions` on
 * every consumer). Bun loads/inlines the TOML; `ingestion_channels.ts` validates the shape.
 */
import tokens from "./tokens.toml" with { type: "toml" };

export default tokens;
