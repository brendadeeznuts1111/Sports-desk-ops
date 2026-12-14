/** Declaration for design/linepros.sources.toml.
 *
 * Imported with `with { type: "toml" }`, so the default export is the parsed manifest object.
 * The raw text (for SHA provenance and text-vs-loader parity checks) is read with readFileSync in
 * the ingest module.
 *
 * Named after the arbitrary-extension convention (`<file>.d.<ext>.ts`), like tokens.d.toml.ts.
 */

export interface LineProsBookSourceToml {
  readonly slug: string;
  readonly title: string;
  readonly url: string;
  readonly domain: "GSLIVE" | "OPS";
  readonly required: boolean;
}

export interface LineProsAnchorRuleToml {
  readonly book_slug: string;
  readonly anchor_id: string;
  readonly label: string;
  readonly role: string;
  readonly subsystem: string;
}

export interface LineProsSourcesManifestToml {
  readonly meta: {
    readonly schema_version: number;
    readonly library_root_url: string;
    readonly discover_additional_books: boolean;
    readonly max_discovered_books: number;
  };
  readonly book: readonly LineProsBookSourceToml[];
  readonly anchor: readonly LineProsAnchorRuleToml[];
}

declare const sources: LineProsSourcesManifestToml;
export default sources;
