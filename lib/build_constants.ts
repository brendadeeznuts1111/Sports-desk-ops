/**
 * @file lib/build_constants.ts
 * @description The one registry of compile-time constants (`Bun.build({ define })`, `bun build
 * --define`, `bun --define`) every build and compile entrypoint inlines.
 *
 * JavaScript has no preprocessor, so `#define` here means bundler identifier replacement: the
 * bundler swaps each registered identifier for a JSON literal and the minifier then drops the
 * branches a target never runs. Every constant is declared once below with its value kind;
 * {@link defineMap} and {@link defineFlags} refuse an unregistered name, a value of the wrong kind
 * or an invalid build target, so a typo cannot silently compile in as an undeclared global.
 *
 * Consumers:
 *   - `scripts/build.ts` (`buildTarget`) and `scripts/build_dashboard.ts` - `Bun.build` define maps
 *   - `lib/bun_compile.ts` - `bun build --compile` argv (`--define=NAME:JSON`)
 *   - `packages/ui/src/build_info.ts` - reads the dashboard stamp identifiers
 *   - `lib/schema_runtime_flags.ts` - reads `SCHEMA_*` flags set by `bun --define` scripts
 *   - `lib/build_metadata.ts` - reads the `__BUILD_*__` release metadata `scripts/build_signed.ts`
 *     compiles into a signed executable (`--version` / `--version --json`)
 */

import {
  BUILD_FEATURES,
  type BuildTarget,
  type Feature,
} from "../types/features.ts";

export type { BuildTarget };

/** Every build target, in the order builds and matrices report them. */
export const BUILD_TARGETS = [
  "prod",
  "dev",
  "test",
] as const satisfies readonly BuildTarget[];

/** `process.env.NODE_ENV` value each build target compiles in. */
export const NODE_ENV_BY_TARGET = {
  prod: "production",
  dev: "development",
  test: "test",
} as const satisfies Record<BuildTarget, string>;

export type BuildConstantKind = "string" | "boolean";

/** Who reads a constant: decides which entrypoints are allowed to set it. */
export type BuildConstantScope =
  "target" | "dashboard-stamp" | "runtime-flag" | "build-metadata";

interface BuildConstantSpec {
  readonly kind: BuildConstantKind;
  readonly scope: BuildConstantScope;
  readonly description: string;
}

/**
 * The registry. Adding a constant here is the only way any build can inline it; the readers
 * declare the same identifiers with `declare const`, and `tests/build_constants_registry.test.ts`
 * keeps both sides in sync.
 */
export const BUILD_CONSTANTS = {
  "process.env.NODE_ENV": {
    kind: "string",
    scope: "target",
    description:
      "NODE_ENV for the build target (lets the minifier drop dev-only branches)",
  },
  __DASHBOARD_BUILD_TARGET__: {
    kind: "string",
    scope: "dashboard-stamp",
    description: "dashboard build target (prod | dev | test)",
  },
  __DASHBOARD_BUILD_TIME__: {
    kind: "string",
    scope: "dashboard-stamp",
    description: "ISO-8601 build timestamp",
  },
  __DASHBOARD_BUILD_COMMIT__: {
    kind: "string",
    scope: "dashboard-stamp",
    description: "short git commit, or 'unknown' outside a checkout",
  },
  __DASHBOARD_BUILD_BUN_VERSION__: {
    kind: "string",
    scope: "dashboard-stamp",
    description: "Bun.version of the building runtime",
  },
  __DASHBOARD_BUILD_BUN_REVISION__: {
    kind: "string",
    scope: "dashboard-stamp",
    description: "Bun.revision of the building runtime",
  },
  __DASHBOARD_BUILD_PLATFORM__: {
    kind: "string",
    scope: "dashboard-stamp",
    description: "<platform>/<arch> of the building host",
  },
  SCHEMA_STRICT: {
    kind: "boolean",
    scope: "runtime-flag",
    description: "fail schema runs on registry integrity issues",
  },
  SCHEMA_BINARY_MANIFEST: {
    kind: "boolean",
    scope: "runtime-flag",
    description:
      "include manifestBase64 in schema --json output (default true)",
  },
  __BUILD_VERSION__: {
    kind: "string",
    scope: "build-metadata",
    description:
      "release version (package.json version) of a compiled executable",
  },
  __BUILD_GIT_SHA__: {
    kind: "string",
    scope: "build-metadata",
    description: "full 40-hex git commit the executable was compiled from",
  },
  __BUILD_TIME_ISO__: {
    kind: "string",
    scope: "build-metadata",
    description: "ISO-8601 UTC instant the executable was compiled",
  },
  __BUILD_SIGNED_ID__: {
    kind: "string",
    scope: "build-metadata",
    description:
      "first 8 hex chars of the signing identity's SHA-1 thumbprint, or 'unsigned'",
  },
} as const satisfies Record<string, BuildConstantSpec>;

export type BuildConstantName = keyof typeof BUILD_CONSTANTS;

type KindValue<K extends BuildConstantKind> = K extends "string"
  ? string
  : boolean;

/** Strongly-typed constant values: each name only accepts its registered kind. */
export type BuildConstantValues = {
  readonly [N in BuildConstantName]?: KindValue<
    (typeof BUILD_CONSTANTS)[N]["kind"]
  >;
};

/** A `Bun.build` define map: identifier -> JSON source literal. */
export type DefineMap = Readonly<Record<string, string>>;

export type BuildConstantsErrorCode =
  | "ERR_BUILD_TARGET_INVALID"
  | "ERR_BUILD_CONSTANT_UNKNOWN"
  | "ERR_BUILD_CONSTANT_KIND"
  | "ERR_BUILD_CONSTANT_EMPTY"
  | "ERR_BUILD_CONSTANT_DUPLICATE"
  | "ERR_BUILD_DEFINE_FLAG_MALFORMED"
  | "ERR_BUILD_STAMP_INVALID";

/** A build constant or target that would compile in wrong; never thrown for a valid build. */
export class BuildConstantsError extends Error {
  override readonly name = "BuildConstantsError";
  constructor(
    readonly code: BuildConstantsErrorCode,
    message: string,
  ) {
    super(`${code}: ${message}`);
  }
}

export function isBuildTarget(raw: unknown): raw is BuildTarget {
  return (
    typeof raw === "string" &&
    (BUILD_TARGETS as readonly string[]).includes(raw)
  );
}

/** Narrow `raw` to a build target or throw `ERR_BUILD_TARGET_INVALID` (no default, no cast). */
export function assertBuildTarget(
  raw: unknown,
  source = "target",
): BuildTarget {
  if (isBuildTarget(raw)) return raw;
  throw new BuildConstantsError(
    "ERR_BUILD_TARGET_INVALID",
    `${source}=${JSON.stringify(raw)} (expected ${BUILD_TARGETS.join(" | ")})`,
  );
}

export function isBuildConstantName(raw: string): raw is BuildConstantName {
  return Object.hasOwn(BUILD_CONSTANTS, raw);
}

function checkValue(name: BuildConstantName, value: unknown): void {
  const spec = BUILD_CONSTANTS[name];
  if (typeof value !== spec.kind) {
    throw new BuildConstantsError(
      "ERR_BUILD_CONSTANT_KIND",
      `${name} expects a ${spec.kind}, got ${value === null ? "null" : typeof value}`,
    );
  }
  if (spec.kind === "string" && (value as string).trim() === "") {
    throw new BuildConstantsError(
      "ERR_BUILD_CONSTANT_EMPTY",
      `${name} must not be empty`,
    );
  }
}

/**
 * Validate `values` against the registry and return a define map with keys in sorted order, so
 * the same inputs always produce the same map (and the same `--define` argv).
 */
export function defineMap(values: BuildConstantValues): DefineMap {
  const out: Record<string, string> = {};
  for (const name of Object.keys(values).sort()) {
    if (!isBuildConstantName(name)) {
      throw new BuildConstantsError(
        "ERR_BUILD_CONSTANT_UNKNOWN",
        `${name} is not registered in lib/build_constants.ts`,
      );
    }
    const value = values[name];
    if (value === undefined) continue;
    checkValue(name, value);
    out[name] = JSON.stringify(value);
  }
  return Object.freeze(out);
}

/** Merge define maps; the same identifier from two sources is a conflict, not an override. */
export function mergeDefineMaps(...maps: readonly DefineMap[]): DefineMap {
  const out: Record<string, string> = {};
  for (const map of maps) {
    for (const [name, literal] of Object.entries(map)) {
      if (Object.hasOwn(out, name)) {
        throw new BuildConstantsError(
          "ERR_BUILD_CONSTANT_DUPLICATE",
          `${name} is defined more than once`,
        );
      }
      out[name] = literal;
    }
  }
  return Object.freeze(
    Object.fromEntries(
      Object.entries(out).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    ),
  );
}

/**
 * Compile-time constants every target build inlines.
 *
 * Bun's browser bundler otherwise inlines `process.env.NODE_ENV` as `"development"` even when
 * minifying, so a `prod` bundle kept React's development build and every
 * `NODE_ENV !== "production"` branch.
 */
export function buildConstantDefines(target: BuildTarget): DefineMap {
  return defineMap({
    "process.env.NODE_ENV": NODE_ENV_BY_TARGET[assertBuildTarget(target)],
  });
}

/** `bun:bundle` features a target enables (copy, so callers cannot mutate the registry). */
export function buildTargetFeatures(target: BuildTarget): Feature[] {
  return [...BUILD_FEATURES[assertBuildTarget(target)]];
}

/** Metadata the dashboard footer shows (see `packages/ui/src/build_info.ts`). */
export interface DashboardBuildStamp {
  readonly target: BuildTarget;
  readonly builtAt: string;
  readonly commit: string;
  readonly bunVersion: string;
  readonly bunRevision: string;
  readonly platform: string;
}

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const SHORT_COMMIT = /^(?:[0-9a-f]{7,40}|unknown)$/;
const PLATFORM = /^[a-z0-9]+\/[a-z0-9_]+$/;

/** Validate a dashboard stamp; a malformed field throws `ERR_BUILD_STAMP_INVALID`. */
export function assertDashboardBuildStamp(
  stamp: DashboardBuildStamp,
): DashboardBuildStamp {
  assertBuildTarget(stamp.target, "stamp.target");
  const bad = (field: string, value: string) =>
    new BuildConstantsError(
      "ERR_BUILD_STAMP_INVALID",
      `${field}=${JSON.stringify(value)}`,
    );
  if (!ISO_INSTANT.test(stamp.builtAt)) throw bad("builtAt", stamp.builtAt);
  if (!SHORT_COMMIT.test(stamp.commit)) throw bad("commit", stamp.commit);
  if (stamp.bunVersion.trim() === "") throw bad("bunVersion", stamp.bunVersion);
  if (stamp.bunRevision.trim() === "")
    throw bad("bunRevision", stamp.bunRevision);
  if (!PLATFORM.test(stamp.platform)) throw bad("platform", stamp.platform);
  return stamp;
}

/** The stamp for the running Bun on this host; `builtAt`/`commit` come from the caller. */
export function currentDashboardBuildStamp(input: {
  readonly target: BuildTarget;
  readonly builtAt: string;
  readonly commit: string;
}): DashboardBuildStamp {
  return assertDashboardBuildStamp({
    target: input.target,
    builtAt: input.builtAt,
    commit: input.commit,
    bunVersion: Bun.version,
    bunRevision: Bun.revision,
    platform: `${process.platform}/${process.arch}`,
  });
}

/** Target constants plus the dashboard stamp identifiers, as one validated define map. */
export function dashboardBuildDefines(stamp: DashboardBuildStamp): DefineMap {
  assertDashboardBuildStamp(stamp);
  return mergeDefineMaps(
    buildConstantDefines(stamp.target),
    defineMap({
      __DASHBOARD_BUILD_TARGET__: stamp.target,
      __DASHBOARD_BUILD_TIME__: stamp.builtAt,
      __DASHBOARD_BUILD_COMMIT__: stamp.commit,
      __DASHBOARD_BUILD_BUN_VERSION__: stamp.bunVersion,
      __DASHBOARD_BUILD_BUN_REVISION__: stamp.bunRevision,
      __DASHBOARD_BUILD_PLATFORM__: stamp.platform,
    }),
  );
}

/**
 * The same define map as `bun build` / `bun` CLI flags: one `--define=NAME:JSON` token per
 * constant (the single-token form needs no shell quoting when passed as an argv array).
 */
export function defineFlags(map: DefineMap): string[] {
  return Object.keys(map)
    .sort()
    .map((name) => {
      if (!isBuildConstantName(name)) {
        throw new BuildConstantsError(
          "ERR_BUILD_CONSTANT_UNKNOWN",
          `${name} is not registered in lib/build_constants.ts`,
        );
      }
      return `--define=${name}:${map[name]}`;
    });
}

export interface ParsedDefineFlag {
  readonly name: BuildConstantName;
  readonly literal: string;
  readonly value: string | boolean;
}

/**
 * Read every `--define` in an argv (`--define=N:V`, `--define N:V`, `N=V` too) and check it
 * against the registry: used to audit `package.json` scripts and compiled argv.
 */
export function parseDefineFlags(argv: readonly string[]): ParsedDefineFlag[] {
  const out: ParsedDefineFlag[] = [];
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!;
    let spec: string | undefined;
    if (tok.startsWith("--define=")) spec = tok.slice("--define=".length);
    else if (tok === "--define") {
      spec = argv[i + 1];
      i += 1;
      if (spec === undefined) {
        throw new BuildConstantsError(
          "ERR_BUILD_DEFINE_FLAG_MALFORMED",
          "--define without a NAME:VALUE",
        );
      }
    } else continue;
    const sep = spec.search(/[:=]/);
    if (sep <= 0 || sep === spec.length - 1) {
      throw new BuildConstantsError(
        "ERR_BUILD_DEFINE_FLAG_MALFORMED",
        `--define ${JSON.stringify(spec)} (expected NAME:VALUE)`,
      );
    }
    const name = spec.slice(0, sep);
    const literal = spec.slice(sep + 1);
    if (!isBuildConstantName(name)) {
      throw new BuildConstantsError(
        "ERR_BUILD_CONSTANT_UNKNOWN",
        `${name} is not registered in lib/build_constants.ts`,
      );
    }
    let value: unknown;
    try {
      value = JSON.parse(literal);
    } catch {
      throw new BuildConstantsError(
        "ERR_BUILD_DEFINE_FLAG_MALFORMED",
        `${name} value ${literal} is not a JSON literal`,
      );
    }
    checkValue(name, value);
    out.push({ name, literal, value: value as string | boolean });
  }
  return out;
}

/** Release metadata a compiled executable reports from `--version` (see `lib/build_metadata.ts`). */
export interface BuildMetadataStamp {
  readonly version: string;
  readonly gitSha: string;
  readonly builtAt: string;
  /** 8 uppercase hex chars of the signing thumbprint, or `unsigned`. */
  readonly signedId: string;
}

/**
 * Validation and `--define` mapping for the `__BUILD_*__` release metadata. A malformed field
 * throws `ERR_BUILD_STAMP_INVALID`, so a build can never inline a half-filled stamp.
 */
export class BuildMetadataDefines {
  static readonly VERSION =
    /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
  static readonly GIT_SHA = /^[0-9a-f]{40}$/;
  static readonly SIGNED_ID = /^(?:[0-9A-F]{8}|unsigned)$/;
  static readonly UNSIGNED = "unsigned";

  static assert(stamp: BuildMetadataStamp): BuildMetadataStamp {
    const bad = (field: string, value: unknown) =>
      new BuildConstantsError(
        "ERR_BUILD_STAMP_INVALID",
        `${field}=${JSON.stringify(value)}`,
      );
    if (
      typeof stamp.version !== "string" ||
      !BuildMetadataDefines.VERSION.test(stamp.version)
    )
      throw bad("version", stamp.version);
    if (
      typeof stamp.gitSha !== "string" ||
      !BuildMetadataDefines.GIT_SHA.test(stamp.gitSha)
    )
      throw bad("gitSha", stamp.gitSha);
    if (typeof stamp.builtAt !== "string" || !ISO_INSTANT.test(stamp.builtAt))
      throw bad("builtAt", stamp.builtAt);
    if (
      typeof stamp.signedId !== "string" ||
      !BuildMetadataDefines.SIGNED_ID.test(stamp.signedId)
    )
      throw bad("signedId", stamp.signedId);
    return stamp;
  }

  /** The validated `__BUILD_*__` define map (merge it over a target's constants). */
  static defines(stamp: BuildMetadataStamp): DefineMap {
    BuildMetadataDefines.assert(stamp);
    return defineMap({
      __BUILD_VERSION__: stamp.version,
      __BUILD_GIT_SHA__: stamp.gitSha,
      __BUILD_TIME_ISO__: stamp.builtAt,
      __BUILD_SIGNED_ID__: stamp.signedId,
    });
  }
}
