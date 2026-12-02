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

export type BuildConstantKind = "string" | "boolean" | "object";

/** A JSON value an object-style define may carry (no functions, `undefined`, NaN or bigint). */
export type PublicConfigValue =
  | string
  | number
  | boolean
  | null
  | readonly PublicConfigValue[]
  | PublicConfigObject;
export interface PublicConfigObject {
  readonly [key: string]: PublicConfigValue;
}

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
  __BUILD_PUBLIC_CONFIG__: {
    kind: "object",
    scope: "build-metadata",
    description:
      "public, non-sensitive build-time config object (URLs, timeouts, retries, feature flags); secret-shaped keys and URL userinfo are refused",
  },
} as const satisfies Record<string, BuildConstantSpec>;

export type BuildConstantName = keyof typeof BUILD_CONSTANTS;

type KindValue<K extends BuildConstantKind> = K extends "string"
  ? string
  : K extends "boolean"
    ? boolean
    : PublicConfigObject;

/** Registered constants whose value is an object (they also accept dotted leaf defines). */
export type ObjectBuildConstantName = {
  [N in BuildConstantName]: (typeof BUILD_CONSTANTS)[N]["kind"] extends "object"
    ? N
    : never;
}[BuildConstantName];

/** A define identifier: a registered constant, or a dotted leaf path under an object constant. */
export type DefineKey =
  BuildConstantName | `${ObjectBuildConstantName}.${string}`;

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
  | "ERR_BUILD_CONSTANT_SECRET"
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
  const spec: BuildConstantSpec = BUILD_CONSTANTS[name];
  if (spec.kind === "object") {
    PublicDefineGuard.assertPublicObject(name, value);
    return;
  }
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
 * Object-style defines (`NAME: JSON.stringify(config)`) and their fail-closed secret guard.
 *
 * Bun inlines an object define as an object literal, but it does not fold a property read on
 * it (measured on Bun 1.4.5: `CFG.features.beta` stays `{...}.features.beta` after minify), so
 * a false flag would not drop its branch. {@link PublicDefineGuard.leafDefines} therefore also
 * emits one dotted define per scalar leaf (`NAME.features.beta: false`); Bun prefers the
 * longer dotted match and the minifier then eliminates the dead branch.
 *
 * Only public config may be baked into a binary: any key that looks like a credential (at any
 * depth, inside arrays too) and any string carrying URL userinfo (`scheme://user:pass@host`) is
 * refused with `ERR_BUILD_CONSTANT_SECRET`. Real secrets stay in `Bun.secrets` at runtime.
 */
export class PublicDefineGuard {
  /** Matched against the key lower-cased with every non-alphanumeric removed (so camel, snake, kebab all hit). */
  static readonly SECRET_KEY_FRAGMENTS = [
    "secret",
    "token",
    "password",
    "passwd",
    "apikey",
    "privatekey",
    "auth",
    "cookie",
    "credential",
  ] as const;
  static readonly URL_USERINFO = /[a-z][a-z0-9+.-]*:\/\/[^\s/?#@]*@/i;
  static readonly IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
  static readonly MAX_DEPTH = 16;

  static isSecretKey(key: string): boolean {
    const flat = key.toLowerCase().replace(/[^a-z0-9]/g, "");
    return PublicDefineGuard.SECRET_KEY_FRAGMENTS.some((f) => flat.includes(f));
  }

  static hasUrlUserinfo(value: string): boolean {
    return PublicDefineGuard.URL_USERINFO.test(value);
  }

  /** Recursively require a JSON-safe, secret-free value; errors name the path, never the value. */
  static assertPublicValue(path: string, value: unknown, depth = 0): void {
    if (depth > PublicDefineGuard.MAX_DEPTH) {
      throw new BuildConstantsError(
        "ERR_BUILD_CONSTANT_KIND",
        `${path} nests deeper than ${PublicDefineGuard.MAX_DEPTH}`,
      );
    }
    if (value === null || typeof value === "boolean") return;
    if (typeof value === "string") {
      if (PublicDefineGuard.hasUrlUserinfo(value)) {
        throw new BuildConstantsError(
          "ERR_BUILD_CONSTANT_SECRET",
          `${path} is a URL with userinfo (credentials); keep it in Bun.secrets`,
        );
      }
      return;
    }
    if (typeof value === "number") {
      if (!Number.isFinite(value)) {
        throw new BuildConstantsError(
          "ERR_BUILD_CONSTANT_KIND",
          `${path} is not a finite number`,
        );
      }
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((v, i) =>
        PublicDefineGuard.assertPublicValue(`${path}[${i}]`, v, depth + 1),
      );
      return;
    }
    if (typeof value === "object" && PublicDefineGuard.isPlainObject(value)) {
      for (const [key, v] of Object.entries(value)) {
        const child = `${path}.${key}`;
        if (PublicDefineGuard.isSecretKey(key)) {
          throw new BuildConstantsError(
            "ERR_BUILD_CONSTANT_SECRET",
            `${child} looks like a credential; only public config can be compiled in (use Bun.secrets at runtime)`,
          );
        }
        PublicDefineGuard.assertPublicValue(child, v, depth + 1);
      }
      return;
    }
    throw new BuildConstantsError(
      "ERR_BUILD_CONSTANT_KIND",
      `${path} is not JSON-serializable (${value === undefined ? "undefined" : typeof value})`,
    );
  }

  static isPlainObject(value: object): boolean {
    const proto: unknown = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  }

  static assertPublicObject(name: string, value: unknown): void {
    if (
      value === null ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      !PublicDefineGuard.isPlainObject(value)
    ) {
      throw new BuildConstantsError(
        "ERR_BUILD_CONSTANT_KIND",
        `${name} expects a plain object, got ${value === null ? "null" : Array.isArray(value) ? "array" : typeof value}`,
      );
    }
    PublicDefineGuard.assertPublicValue(name, value);
  }

  /** `JSON.stringify` with object keys sorted at every depth, so the same config gives the same argv. */
  static canonicalJson(value: PublicConfigValue): string {
    const sortDeep = (v: PublicConfigValue): PublicConfigValue => {
      if (Array.isArray(v)) return v.map(sortDeep);
      if (v !== null && typeof v === "object") {
        const obj = v as PublicConfigObject;
        return Object.fromEntries(
          Object.keys(obj)
            .sort()
            .map((k) => [k, sortDeep(obj[k]!)]),
        );
      }
      return v;
    };
    return JSON.stringify(sortDeep(value));
  }

  /** One `NAME.a.b: JSON` define per scalar leaf reachable through identifier-safe object keys. */
  static leafDefines(
    name: ObjectBuildConstantName,
    value: PublicConfigObject,
  ): Record<string, string> {
    const out: Record<string, string> = {};
    const walk = (prefix: string, obj: PublicConfigObject) => {
      for (const [key, v] of Object.entries(obj)) {
        if (!PublicDefineGuard.IDENTIFIER.test(key)) continue;
        const path = `${prefix}.${key}`;
        if (v !== null && typeof v === "object") {
          if (!Array.isArray(v)) walk(path, v as PublicConfigObject);
        } else {
          out[path] = JSON.stringify(v);
        }
      }
    };
    walk(name, value);
    return out;
  }

  /** Root of a dotted leaf key (`NAME.a.b` -> `NAME`) when NAME is a registered object constant. */
  static objectRootOf(key: string): ObjectBuildConstantName | null {
    const dot = key.indexOf(".");
    if (dot <= 0) return null;
    const root = key.slice(0, dot);
    if (!isBuildConstantName(root)) return null;
    const spec: BuildConstantSpec = BUILD_CONSTANTS[root];
    if (spec.kind !== "object") return null;
    const segments = key.slice(dot + 1).split(".");
    if (!segments.every((seg) => PublicDefineGuard.IDENTIFIER.test(seg)))
      return null;
    return root as ObjectBuildConstantName;
  }

  /**
   * Re-check an object root or dotted leaf in a hand-built define map before it reaches argv
   * (maps from {@link defineMap} already passed); other constants are left untouched.
   */
  static assertObjectDefine(key: string, literal: string): void {
    const objectRoot = isBuildConstantName(key)
      ? (BUILD_CONSTANTS[key] as BuildConstantSpec).kind === "object"
      : false;
    const leaf = !isBuildConstantName(key);
    if (!objectRoot && !leaf) return;
    let value: unknown;
    try {
      value = JSON.parse(literal);
    } catch {
      throw new BuildConstantsError(
        "ERR_BUILD_DEFINE_FLAG_MALFORMED",
        `${key} value is not a JSON literal`,
      );
    }
    if (objectRoot) PublicDefineGuard.assertPublicObject(key, value);
    else PublicDefineGuard.assertLeaf(key, value);
  }

  /** Validate a dotted leaf define (`NAME.a.b`) and its scalar value. */
  static assertLeaf(key: string, value: unknown): void {
    for (const seg of key.split(".").slice(1)) {
      if (PublicDefineGuard.isSecretKey(seg)) {
        throw new BuildConstantsError(
          "ERR_BUILD_CONSTANT_SECRET",
          `${key} looks like a credential; only public config can be compiled in (use Bun.secrets at runtime)`,
        );
      }
    }
    if (value !== null && typeof value === "object") {
      throw new BuildConstantsError(
        "ERR_BUILD_CONSTANT_KIND",
        `${key} is a leaf define and must be a JSON scalar`,
      );
    }
    PublicDefineGuard.assertPublicValue(key, value);
  }
}

/** True for a registered constant or a valid dotted leaf under an object constant. */
export function isDefineKey(raw: string): raw is DefineKey {
  return (
    isBuildConstantName(raw) || PublicDefineGuard.objectRootOf(raw) !== null
  );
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
    const spec: BuildConstantSpec = BUILD_CONSTANTS[name];
    if (spec.kind === "object") {
      const obj = value as PublicConfigObject;
      out[name] = PublicDefineGuard.canonicalJson(obj);
      Object.assign(
        out,
        PublicDefineGuard.leafDefines(name as ObjectBuildConstantName, obj),
      );
    } else {
      out[name] = JSON.stringify(value);
    }
  }
  return Object.freeze(
    Object.fromEntries(
      Object.entries(out).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    ),
  );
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
      if (!isDefineKey(name)) {
        throw new BuildConstantsError(
          "ERR_BUILD_CONSTANT_UNKNOWN",
          `${name} is not registered in lib/build_constants.ts`,
        );
      }
      PublicDefineGuard.assertObjectDefine(name, map[name]!);
      return `--define=${name}:${map[name]}`;
    });
}

export interface ParsedDefineFlag {
  readonly name: DefineKey;
  readonly literal: string;
  readonly value: PublicConfigValue;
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
    if (!isDefineKey(name)) {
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
    if (isBuildConstantName(name)) checkValue(name, value);
    else PublicDefineGuard.assertLeaf(name, value);
    out.push({ name, literal, value: value as PublicConfigValue });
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
