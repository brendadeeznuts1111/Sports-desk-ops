/**
 * @file lib/bun_catalog_url.ts
 * @description Canonical `bun.com/reference` URL mapping for AST-shaped Bun symbols.
 *
 * The catalog taxonomy has two axes:
 *
 * - **pillar**: `bun-apis` for the `Bun` global and the `bun:*` modules, `globals` for the
 *   `namespace bun` globals surface.
 * - **lane**: `runtime` for every documented surface except `bun:test`, which is isolated on
 *   `test` so runtime and test docs cannot be cross-wired.
 *
 * The mapping is structural, not inventory-driven: any documented descriptor resolves, including
 * nested member pages (`Bun.ArchiveOptions.format`, `bun:test`'s `test.for`) that the hand-maintained
 * registries in `lib/bun_urls.ts` only learned one at a time. It fails closed on the shapes a URL
 * builder can corrupt — uppercase `globals/Bun`, runtime/test lane mismatch, traversal, empty
 * segments, query/fragment suffixes and trailing slashes.
 *
 * Canonical path shapes are the ones bun.com serves (measured 2026-12-08):
 *
 * - `Bun.*` and `namespace bun` globals: `/reference/bun/<tail…>` — the legacy
 *   `/reference/globals/bun/*` spelling returns HTTP 404, so it is accepted as *input* only and is
 *   never emitted.
 * - `bun:<module>`: `/reference/bun/<module>[/<tail…>]`.
 * - `bun:test`: `/reference/bun/test[/<tail…>]`.
 *
 * Pin note: this is pure URL logic and works on the pinned Bun 1.4.5. The `bun:test` page for
 * `test.for` is documented upstream but absent from the pin (see `docs/bun-upstream-reference.md`);
 * resolving its URL does not make it callable.
 */

const BUN_REFERENCE_ORIGIN = "https://bun.com" as const;

export type CatalogPillar = "bun-apis" | "globals";
export type CatalogLane = "runtime" | "test";
/** Minimal AST symbol kinds the doc generator distinguishes (`N` namespace, `I` interface, …). */
type AstSymbolKind = "N" | "I" | "P" | "Co" | "M" | "C" | "V" | "F" | "T" | "E";

export const CATALOG_URL_ERROR_CODES = {
  UPPERCASE_GLOBALS_BUN: "ERR_CATALOG_URL_UPPERCASE_GLOBALS_BUN",
  LANE_MISMATCH: "ERR_CATALOG_URL_LANE_MISMATCH",
  UNSAFE_SEGMENT: "ERR_CATALOG_URL_UNSAFE_SEGMENT",
  UNSUPPORTED_MODULE: "ERR_CATALOG_URL_UNSUPPORTED_MODULE",
  INVALID_PATHNAME: "ERR_CATALOG_URL_INVALID_PATHNAME",
} as const;

export type CatalogUrlErrorCode =
  (typeof CATALOG_URL_ERROR_CODES)[keyof typeof CATALOG_URL_ERROR_CODES];

export class CatalogUrlError extends Error {
  readonly code: CatalogUrlErrorCode;

  constructor(code: CatalogUrlErrorCode, detail: string) {
    super(`${code}: ${detail}`);
    this.name = "CatalogUrlError";
    this.code = code;
  }
}

export interface AstSymbolDescriptor {
  readonly sourceModule: string;
  readonly symbolPath: string;
  readonly kind: AstSymbolKind;
  readonly expectedLane?: CatalogLane | undefined;
}

export interface ResolvedCatalogReference {
  readonly url: string;
  readonly pathname: string;
  readonly pillar: CatalogPillar;
  readonly lane: CatalogLane;
  readonly sourceModule: string;
  readonly symbolPath: string;
  readonly kind: AstSymbolKind;
}

const SAFE_SEGMENT_RE = /^[A-Za-z_$][A-Za-z0-9_$-]*$/u;
const BUN_BUILTIN_MODULE_RE = /^bun:([a-z][a-z0-9_-]*)$/u;
const UPPERCASE_GLOBALS_BUN_PATH_RE = /^\/reference\/globals\/Bun(?:\/|$)/u;

function assertSafeSegment(segment: string, context: string): void {
  if (
    segment.length === 0 ||
    segment === "." ||
    segment === ".." ||
    segment.includes("..") ||
    !SAFE_SEGMENT_RE.test(segment)
  ) {
    throw new CatalogUrlError(
      CATALOG_URL_ERROR_CODES.UNSAFE_SEGMENT,
      `Unsafe segment ${JSON.stringify(segment)} in ${context}`,
    );
  }
}

function parseSymbolSegments(
  symbolPath: string,
  sourceModule: string,
): readonly string[] {
  const trimmed = symbolPath.trim();
  if (
    trimmed.length === 0 ||
    trimmed.includes("..") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("?") ||
    trimmed.includes("#") ||
    /\s/u.test(trimmed)
  ) {
    throw new CatalogUrlError(
      CATALOG_URL_ERROR_CODES.UNSAFE_SEGMENT,
      `Unsafe symbolPath ${JSON.stringify(symbolPath)} for ${sourceModule}`,
    );
  }
  const parts = trimmed.split(".");
  for (const part of parts)
    assertSafeSegment(part, `symbolPath "${symbolPath}"`);
  return parts;
}

/**
 * Validate a canonical `/reference/...` pathname fail-closed. Rejects uppercase
 * `/reference/globals/Bun*`, traversal sequences, duplicate slashes, query/fragment suffixes,
 * trailing slashes, and non-identifier path segments.
 */
export function assertCanonicalReferencePathname(pathname: string): string {
  if (!pathname.startsWith("/reference/")) {
    throw new CatalogUrlError(
      CATALOG_URL_ERROR_CODES.INVALID_PATHNAME,
      `Reference pathname must start with "/reference/", got ${JSON.stringify(pathname)}`,
    );
  }
  if (UPPERCASE_GLOBALS_BUN_PATH_RE.test(pathname)) {
    throw new CatalogUrlError(
      CATALOG_URL_ERROR_CODES.UPPERCASE_GLOBALS_BUN,
      `Canonical globals pathname is lowercase, got ${JSON.stringify(pathname)}`,
    );
  }
  if (
    pathname.includes("..") ||
    pathname.includes("//") ||
    pathname.includes("\\") ||
    pathname.includes("?") ||
    pathname.includes("#") ||
    /\s/u.test(pathname) ||
    pathname.endsWith("/")
  ) {
    throw new CatalogUrlError(
      CATALOG_URL_ERROR_CODES.UNSAFE_SEGMENT,
      `Unsafe characters or empty segment in pathname ${JSON.stringify(pathname)}`,
    );
  }
  for (const segment of pathname.slice(1).split("/"))
    assertSafeSegment(segment, `pathname "${pathname}"`);
  return pathname;
}

/** Resolve an `AstSymbolDescriptor` to its canonical reference pathname, URL, pillar and lane. */
export function resolveCatalogReference(
  descriptor: AstSymbolDescriptor,
  origin: string = BUN_REFERENCE_ORIGIN,
): ResolvedCatalogReference {
  const sourceModule = descriptor.sourceModule.trim();
  const symbolPath = descriptor.symbolPath.trim();

  if (/^globals\/Bun(?:\/|$)/u.test(sourceModule)) {
    throw new CatalogUrlError(
      CATALOG_URL_ERROR_CODES.UPPERCASE_GLOBALS_BUN,
      `sourceModule ${JSON.stringify(sourceModule)} must be lowercase "namespace bun" or "globals/bun"`,
    );
  }

  let pillar: CatalogPillar;
  let lane: CatalogLane;
  let pathname: string;

  if (sourceModule === "Bun") {
    pillar = "bun-apis";
    lane = "runtime";
    const parts = parseSymbolSegments(symbolPath, sourceModule);
    const tail = parts[0] === "Bun" ? parts.slice(1) : parts;
    pathname =
      tail.length > 0 ? `/reference/bun/${tail.join("/")}` : "/reference/bun";
  } else if (sourceModule === "bun:test") {
    pillar = "bun-apis";
    lane = "test";
    if (symbolPath === "bun:test") {
      pathname = "/reference/bun/test";
    } else {
      const parts = parseSymbolSegments(symbolPath, sourceModule);
      pathname = `/reference/bun/test/${parts.join("/")}`;
    }
  } else if (BUN_BUILTIN_MODULE_RE.test(sourceModule)) {
    const moduleName = BUN_BUILTIN_MODULE_RE.exec(sourceModule)![1]!;
    pillar = "bun-apis";
    lane = "runtime";
    if (symbolPath === sourceModule) {
      pathname = `/reference/bun/${moduleName}`;
    } else {
      const parts = parseSymbolSegments(symbolPath, sourceModule);
      pathname = `/reference/bun/${moduleName}/${parts.join("/")}`;
    }
  } else if (
    sourceModule === "namespace bun" ||
    sourceModule === "globals/bun"
  ) {
    pillar = "globals";
    lane = "runtime";
    const parts = parseSymbolSegments(symbolPath, sourceModule);
    // The globals surface is served under `/reference/bun`, not the 404ing
    // `/reference/globals/bun` spelling (measured 2026-12-08).
    const tail =
      parts[0] === "bun" || parts[0] === "Bun" ? parts.slice(1) : parts;
    pathname =
      tail.length > 0 ? `/reference/bun/${tail.join("/")}` : "/reference/bun";
  } else {
    throw new CatalogUrlError(
      CATALOG_URL_ERROR_CODES.UNSUPPORTED_MODULE,
      `Unsupported catalog sourceModule ${JSON.stringify(sourceModule)}`,
    );
  }

  if (
    descriptor.expectedLane !== undefined &&
    descriptor.expectedLane !== lane
  ) {
    throw new CatalogUrlError(
      CATALOG_URL_ERROR_CODES.LANE_MISMATCH,
      `Descriptor ${sourceModule}::${symbolPath} belongs to lane "${lane}", expected "${descriptor.expectedLane}"`,
    );
  }

  assertCanonicalReferencePathname(pathname);
  const cleanOrigin = origin.replace(/\/+$/u, "");

  return {
    url: `${cleanOrigin}${pathname}`,
    pathname,
    pillar,
    lane,
    sourceModule,
    symbolPath,
    kind: descriptor.kind,
  };
}

/**
 * Descriptor for a module-qualified symbol name (`Bun.<member…>` or `bun:<module>[.<member…>]`);
 * `null` for a bare identifier, which carries no module context and must not be guessed.
 */
export function catalogDescriptorForSymbol(
  symbol: string,
): AstSymbolDescriptor | null {
  const trimmed = symbol.trim().replace(/^`|`$/gu, "");
  if (trimmed === "Bun" || trimmed.startsWith("Bun.")) {
    return { sourceModule: "Bun", symbolPath: trimmed, kind: "N" };
  }
  const [moduleName, ...members] = trimmed.split(".");
  if (moduleName === undefined || !BUN_BUILTIN_MODULE_RE.test(moduleName))
    return null;
  return {
    sourceModule: moduleName,
    symbolPath: members.length === 0 ? moduleName : members.join("."),
    kind: "N",
  };
}
