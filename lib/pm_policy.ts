/**
 * Package-manager & monorepo workspace policy shared by tests/bun_config_policy.test.ts,
 * tests/pm_policy_workspaces.test.ts, scripts/pm_doctor.ts, and scripts/dx_workspaces.ts.
 *
 * Install keys are machine-owned (`~/dotfiles/bun/bunfig.toml`), so every project shares one
 * install policy and a project copy can only diverge from it.
 */
import { Transpiler } from "bun";
import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";

const NODE_BUILTINS = new Set<string>(
  builtinModules.map((m) => (m.startsWith("node:") ? m.slice(5) : m)),
);
const NSH_GUEST_BUILTINS = new Set<string>([
  "nsh",
  "fs",
  "net",
  "os",
  "process",
  "standard",
  "websocket",
]);

export const MACHINE_OWNED_INSTALL_KEYS = [
  "linker",
  "globalStore",
  "cache",
  "frozenLockfile",
  "minimumReleaseAge",
  // The exemption list is the other half of the age gate: a project copy would override the
  // machine's vetted exemptions, so it stays machine-owned for the same reason.
  "minimumReleaseAgeExcludes",
] as const;

export const FOREIGN_LOCKFILES = [
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lockb",
] as const;

/**
 * `minimumReleaseAgeExcludes` entries Bun would ignore.
 *
 * The age gate accepts a bare package name (exempts every version, including future ones)
 * or `name@<exact version>`, with `||` between several exact versions. Anything else —
 * `typescript@^5`, `typescript@latest`, `typescript@` — is dropped **with a warning only**,
 * so the package stays gated while the config looks like it exempts it. Dotfiles owns the
 * list; this is what `pm:doctor` reads to keep that silent-drop out of the machine policy.
 * @param raw - the parsed `minimumReleaseAgeExcludes` value, if any.
 * @returns the offending entries; empty when every entry is a bare name or exact version.
 * @see https://bun.com/docs/pm/cli/install#minimum-release-age
 */
export function invalidReleaseAgeExcludes(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const exactVersion =
    /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
  const invalid: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") {
      invalid.push(String(entry));
      continue;
    }
    // lastIndexOf: a scoped name starts with `@`, and only a trailing `@` introduces versions.
    const at = entry.lastIndexOf("@");
    if (at <= 0) continue;
    const versions = entry
      .slice(at + 1)
      .split("||")
      .map((part) => part.trim());
    if (versions.some((part) => !exactVersion.test(part))) invalid.push(entry);
  }
  return invalid;
}

/**
 * Lifecycle trust policy: root `trustedDependencies` must be exactly `[]`, matching `bun.lock`.
 * Defining the field *replaces* Bun's default allow list; the lock is what frozen installs read.
 * @see https://bun.com/docs/pm/lifecycle#trusteddependencies
 */
export const TRUSTED_DEPENDENCIES_POLICY: readonly string[] = [];

export type TrustedDependenciesSources = {
  readonly manifest: readonly string[];
  readonly lock: readonly string[];
};

export type TrustedDependenciesPolicyResult = {
  readonly ok: boolean;
  readonly detail: string;
  readonly issues: readonly string[];
  readonly sources: TrustedDependenciesSources;
};

function trustedListEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const sortedA = [...a].sort();
  const sortedB = [...b].sort();
  return sortedA.every((v, i) => v === sortedB[i]);
}

/** Parse `trustedDependencies`; `undefined` / non-array → `null` (policy requires an explicit array). */
export function normalizeTrustedDependencies(raw: unknown): string[] | null {
  if (raw === undefined) return null;
  if (!Array.isArray(raw)) return null;
  if (!raw.every((entry) => typeof entry === "string")) return null;
  return [...raw];
}

export function evaluateTrustedDependenciesPolicy(input: {
  manifestRaw: unknown;
  lockRaw: unknown;
}): TrustedDependenciesPolicyResult {
  const manifestNorm = normalizeTrustedDependencies(input.manifestRaw);
  const lockNorm = normalizeTrustedDependencies(input.lockRaw);
  const manifest = manifestNorm ?? [];
  const lock = lockNorm ?? [];
  const sources: TrustedDependenciesSources = { manifest, lock };
  const issues: string[] = [];

  if (manifestNorm === null) {
    issues.push("manifest must declare trustedDependencies as a string array");
  } else if (!trustedListEqual(manifest, [...TRUSTED_DEPENDENCIES_POLICY])) {
    issues.push(
      `manifest must opt out with [] (got ${JSON.stringify(manifest)})`,
    );
  }

  if (lockNorm === null) {
    issues.push("lock must record trustedDependencies as a string array");
  } else if (!trustedListEqual(lock, [...TRUSTED_DEPENDENCIES_POLICY])) {
    issues.push(
      `lock must match policy [] (got ${JSON.stringify(lock)}); frozen install reads the lock`,
    );
  }

  if (
    manifestNorm !== null &&
    lockNorm !== null &&
    !trustedListEqual(manifest, lock)
  ) {
    issues.push(
      `manifest/lock drift: ${JSON.stringify(manifest)} vs ${JSON.stringify(lock)}`,
    );
  }

  const ok = issues.length === 0;
  const detail = ok
    ? `trustedDependencies ${JSON.stringify(manifest)} (manifest + lock)`
    : issues.join("; ");
  return { ok, detail, issues, sources };
}

export async function auditTrustedDependencies(
  root: string,
): Promise<TrustedDependenciesPolicyResult> {
  const pkg = (await Bun.file(path.join(root, "package.json")).json()) as {
    trustedDependencies?: unknown;
  };
  const lock = await readLock(root);
  return evaluateTrustedDependenciesPolicy({
    manifestRaw: pkg.trustedDependencies,
    lockRaw: lock.trustedDependencies,
  });
}

export const WORKSPACE_DEP_GROUPS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
] as const;

export type WorkspaceDependencyGroup = (typeof WORKSPACE_DEP_GROUPS)[number];

export interface OverrideCatalogRef {
  /** JSON path inside `overrides`, e.g. `overrides.webpack`. */
  readonly path: string;
  /** Package the entry overrides — the nearest ancestor key that is not `.`. */
  readonly depName: string;
  readonly spec: string;
}

/** A `link:` target is either a directory or a package registered with `bun link`. */
export type LinkSpecifier =
  | { readonly kind: "path"; readonly path: string }
  | { readonly kind: "name"; readonly name: string };

/**
 * Classify a `link:` specifier per bun.sh/docs/pm/cli/link. A bare `link:dir` and a scoped
 * `link:@scope/dir` name a package registered with `bun link`; every other form — `./dir`,
 * `../dir`, `vendor/dir`, an absolute path — is a directory relative to the declaring
 * package.json. Getting this backwards is the common mistake: `link:vendor/dir` is a path.
 */
export function classifyLinkSpecifier(specifier: string): LinkSpecifier | null {
  if (!specifier.startsWith("link:")) return null;
  const target = specifier.slice("link:".length).trim();
  if (target === "") return null;
  const scopedName = /^@[^/]+\/[^/]+$/.test(target);
  const bareName = !target.includes("/");
  if (scopedName || bareName) return { kind: "name", name: target };
  return { kind: "path", path: target };
}

/**
 * `catalog:` references inside root `overrides`. Bun lists `overrides` as a valid catalog
 * location (bun.sh/docs/pm/catalogs) and a missing entry fails `bun install` with exit 1, so a
 * reference here needs the same validation as one in a dependency group.
 */
export function collectOverrideCatalogRefs(
  overrides: Readonly<Record<string, unknown>>,
  prefix = "overrides",
  inheritedName: string | null = null,
  out: OverrideCatalogRef[] = [],
): OverrideCatalogRef[] {
  for (const [key, value] of Object.entries(overrides)) {
    const label = `${prefix}.${key}`;
    const depName = key === "." ? inheritedName : key;
    if (typeof value === "string") {
      if (depName !== null && value.startsWith("catalog:")) {
        out.push({ path: label, depName, spec: value });
      }
      continue;
    }
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      collectOverrideCatalogRefs(
        value as Record<string, unknown>,
        label,
        depName,
        out,
      );
    }
  }
  return out;
}

/**
 * Bun reads exactly one global bunfig: `$XDG_CONFIG_HOME/.bunfig.toml` when XDG_CONFIG_HOME is an
 * absolute path, otherwise `$HOME/.bunfig.toml`. There is no fallback between them.
 */
export function globalBunfigPath(
  env: Readonly<Record<string, string | undefined>>,
): string {
  const xdg = env.XDG_CONFIG_HOME;
  if (xdg !== undefined && path.isAbsolute(xdg)) {
    return path.join(xdg, ".bunfig.toml");
  }
  return path.join(env.HOME ?? "", ".bunfig.toml");
}

export type WorkspaceNames = Record<string, string | undefined>;

type RawManifest = {
  name?: unknown;
  version?: unknown;
  private?: unknown;
  description?: unknown;
  type?: unknown;
  engines?: { bun?: unknown };
  workspaces?:
    | string[]
    | {
        packages?: string[];
        catalog?: Record<string, string>;
        catalogs?: Record<string, Record<string, string>>;
      };
  catalog?: Record<string, string>;
  catalogs?: Record<string, Record<string, string>>;
  patchedDependencies?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  overrides?: Record<string, unknown>;
  scripts?: Record<string, string>;
  bin?: string | Record<string, string>;
};

type LockWorkspaceEntry = {
  name?: string;
  version?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
};

type LockFile = {
  workspaces?: Record<string, LockWorkspaceEntry>;
  patchedDependencies?: Record<string, string>;
  trustedDependencies?: unknown;
  catalog?: Record<string, string>;
  catalogs?: Record<string, Record<string, string>>;
};

export interface WorkspacePackageInfo {
  readonly dir: string;
  readonly name: string;
  readonly version: string | undefined;
  readonly private: boolean;
  readonly description: string | undefined;
  readonly type: string | undefined;
  readonly enginesBun: string | undefined;
  readonly dependencies: Readonly<Record<string, string>>;
  readonly devDependencies: Readonly<Record<string, string>>;
  readonly peerDependencies: Readonly<Record<string, string>>;
  readonly optionalDependencies: Readonly<Record<string, string>>;
  readonly scripts: Readonly<Record<string, string>>;
  readonly bin: Readonly<Record<string, string>>;
}

export interface WorkspaceInspection {
  /** Absolute checkout root; `link:` paths resolve against it. */
  readonly root: string;
  readonly rootPrivate: boolean;
  readonly patterns: readonly string[];
  readonly packages: readonly WorkspacePackageInfo[];
  readonly nameless: readonly string[];
  readonly unregisteredDirs: readonly string[];
  readonly catalog: Readonly<Record<string, string>>;
  readonly catalogs: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** Root `overrides`, where Bun also accepts `catalog:` references. */
  readonly rootOverrides: Readonly<Record<string, unknown>>;
}

export interface WorkspaceEdge {
  readonly fromDir: string;
  readonly fromName: string;
  readonly toDir: string;
  readonly toName: string;
  readonly depName: string;
  readonly specifier: string;
  readonly group: WorkspaceDependencyGroup;
}

export type WorkspaceGraphIssueKind =
  | "missing-target"
  | "unlinked-workspace-dep"
  | "duplicate-workspace-name"
  | "ambiguous-root-name"
  | "missing-catalog-entry"
  | "missing-link-target"
  | "cycle";

export interface WorkspaceGraphIssue {
  readonly kind: WorkspaceGraphIssueKind;
  readonly dir: string;
  readonly detail: string;
}

export interface WorkspaceGraphAnalysis {
  readonly edges: readonly WorkspaceEdge[];
  readonly issues: readonly WorkspaceGraphIssue[];
  /** Kahn topological waves across child (`packages/*`) workspaces. */
  readonly waves: readonly (readonly string[])[];
  /** Kahn topological waves across all workspaces including root `""`. */
  readonly allWaves: readonly (readonly string[])[];
  readonly cycles: readonly (readonly string[])[];
}

export interface UndeclaredWorkspaceImport {
  readonly dir: string;
  readonly file: string;
  readonly specifier: string;
  readonly packageName: string;
}

export interface WorkspaceSelfContainmentReport {
  readonly scannedFiles: number;
  readonly scannedImports: number;
  readonly undeclaredImports: readonly UndeclaredWorkspaceImport[];
}

export interface WorkspaceNodeModulesStatus {
  readonly dir: string;
  readonly name: string;
  readonly expectedLinks: readonly string[];
  readonly presentLinks: readonly string[];
  readonly missingLinks: readonly string[];
  readonly brokenLinks: readonly string[];
}

export interface WorkspaceInstallLayoutReport {
  readonly storeMode: "isolated" | "hoisted" | "missing";
  readonly workspaceLinks: readonly WorkspaceNodeModulesStatus[];
  readonly nshVersionDrift: readonly string[];
}

export interface RootWorkspaceHygieneReport {
  readonly rootPrivate: boolean;
  readonly externalDeps: readonly string[];
  readonly externalDevDeps: readonly string[];
  readonly workspaceLinks: readonly string[];
  readonly strictZeroRootDeps: boolean;
  readonly ok: boolean;
  readonly detail: string;
}

async function readLock(root: string): Promise<LockFile> {
  return Bun.JSONC.parse(
    await Bun.file(path.join(root, "bun.lock")).text(),
  ) as LockFile;
}

/** `catalogs` maps a named catalog to its `name -> version` pins. */
function normalizeNamedCatalogs(
  raw: unknown,
): Record<string, Record<string, string>> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const out: Record<string, Record<string, string>> = {};
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    out[name] = normalizeStringMap(value);
  }
  return out;
}

function diffCatalogMap(
  label: string,
  manifest: Readonly<Record<string, string>>,
  lock: Readonly<Record<string, string>>,
  drift: string[],
): void {
  for (const [name, pin] of Object.entries(manifest)) {
    const locked = lock[name];
    if (locked === undefined) {
      drift.push(
        `${label}.${name} is in package.json but missing from bun.lock`,
      );
    } else if (locked !== pin) {
      drift.push(`${label}.${name} "${pin}" != bun.lock "${locked}"`);
    }
  }
  for (const name of Object.keys(lock)) {
    if (manifest[name] === undefined) {
      drift.push(
        `${label}.${name} is in bun.lock but missing from package.json`,
      );
    }
  }
}

export interface WorkspaceCatalogSyncReport {
  readonly rootEntries: number;
  readonly namedCatalogs: number;
  /** False when the repo has no bun.lock; the "single bun.lock" gate owns that failure. */
  readonly lockPresent: boolean;
  readonly drift: readonly string[];
}

/**
 * Root `catalog` / `catalogs` pins must match the copies Bun writes into `bun.lock`.
 *
 * Editing a pin without running `bun install` leaves the two disagreeing, and
 * every `catalog:` consumer then resolves against a version the lockfile does
 * not describe. This is a lock-consistency check, not a resolution check; the
 * `missing-catalog-entry` issue in `analyzeWorkspaceGraph` owns resolution.
 */
export async function lockCatalogSync(
  root: string,
): Promise<WorkspaceCatalogSyncReport> {
  const manifest = (await Bun.file(
    path.join(root, "package.json"),
  ).json()) as RawManifest;
  const manifestCatalog = normalizeStringMap(manifest.catalog);
  const manifestNamed = normalizeNamedCatalogs(manifest.catalogs);
  const lockPath = path.join(root, "bun.lock");
  if (!(await Bun.file(lockPath).exists())) {
    return {
      rootEntries: Object.keys(manifestCatalog).length,
      namedCatalogs: Object.keys(manifestNamed).length,
      lockPresent: false,
      drift: [],
    };
  }

  const lock = (Bun.JSONC.parse(await Bun.file(lockPath).text()) ??
    {}) as LockFile;
  const drift: string[] = [];
  diffCatalogMap(
    "catalog",
    manifestCatalog,
    normalizeStringMap(lock.catalog),
    drift,
  );
  const lockNamed = normalizeNamedCatalogs(lock.catalogs);
  const names = [
    ...new Set([...Object.keys(manifestNamed), ...Object.keys(lockNamed)]),
  ].sort();
  for (const name of names) {
    diffCatalogMap(
      `catalogs.${name}`,
      manifestNamed[name] ?? {},
      lockNamed[name] ?? {},
      drift,
    );
  }
  return {
    rootEntries: Object.keys(manifestCatalog).length,
    namedCatalogs: Object.keys(manifestNamed).length,
    lockPresent: true,
    drift,
  };
}

function normalizeStringMap(raw: unknown): Record<string, string> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

function normalizeBinMap(
  pkgName: string,
  raw: unknown,
): Record<string, string> {
  if (typeof raw === "string" && raw.trim() !== "") {
    const fallbackName = pkgName.includes("/")
      ? (pkgName.split("/").at(-1) ?? pkgName)
      : pkgName;
    return fallbackName ? { [fallbackName]: raw } : {};
  }
  return normalizeStringMap(raw);
}

function toPackageInfo(dir: string, raw: RawManifest): WorkspacePackageInfo {
  const name = typeof raw.name === "string" ? raw.name : "";
  return {
    dir,
    name,
    version: typeof raw.version === "string" ? raw.version : undefined,
    private: raw.private === true,
    description:
      typeof raw.description === "string" ? raw.description : undefined,
    type: typeof raw.type === "string" ? raw.type : undefined,
    enginesBun:
      typeof raw.engines?.bun === "string" ? raw.engines.bun : undefined,
    dependencies: normalizeStringMap(raw.dependencies),
    devDependencies: normalizeStringMap(raw.devDependencies),
    peerDependencies: normalizeStringMap(raw.peerDependencies),
    optionalDependencies: normalizeStringMap(raw.optionalDependencies),
    scripts: normalizeStringMap(raw.scripts),
    bin: normalizeBinMap(name, raw.bin),
  };
}

function normalizePosixDir(raw: string): string {
  return raw.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

/** A leading `!` is a workspace negation; a leading `!(` is an extglob include. */
function isWorkspaceNegation(pattern: string): boolean {
  return pattern.startsWith("!") && !pattern.startsWith("!(");
}

const GLOB_META_OR_EXTGLOB_RE = /[*?[\]{}]|[?*+@!]\(/;

/**
 * True when `pattern` contains a glob metacharacter (`*`, `?`, `[`, `]`, `{`, `}`)
 * or an extglob opener (`?(`, `*(`, `+(`, `@(`, `!(`). Bare parentheses such as
 * Next.js route groups (`app/(marketing)/page.tsx`) and npm scopes (`@scope/pkg`)
 * remain literal. Strips a leading `!` negation only when not starting an `!(...)` extglob.
 */
export function hasGlobMeta(pattern: string): boolean {
  const body = isWorkspaceNegation(pattern) ? pattern.slice(1) : pattern;
  return GLOB_META_OR_EXTGLOB_RE.test(body);
}

/**
 * The static parent directory of a workspace glob, e.g. `packages` for `packages/!(internal)`
 * or `app/(marketing)` for `app/(marketing)/*`.
 * Returns null when the glob has no static parent segment (e.g. `**` or a leading `!(`).
 */
export function staticWorkspaceParent(pattern: string): string | null {
  const trimmed = pattern.replace(/\/+$/, "");
  const firstMeta = trimmed.search(GLOB_META_OR_EXTGLOB_RE);
  if (firstMeta === -1) return null;
  const prefix = trimmed.slice(0, firstMeta);
  const slash = prefix.lastIndexOf("/");
  if (slash <= 0) return null;
  return normalizePosixDir(prefix.slice(0, slash));
}

/**
 * Finds non-empty child directories matched by a workspace glob with a static parent
 * (`packages/*` or `packages/!(internal)`) that do not declare a `package.json` and are not
 * excluded by a leading `!` pattern. The workspace pattern is matched with `Bun.Glob`, so
 * extglob is honored instead of being treated as a literal or a negation.
 */
function findUnregisteredWorkspaceDirs(
  root: string,
  patterns: readonly string[],
  negated: readonly Bun.Glob[],
): string[] {
  const unregistered = new Set<string>();
  for (const pattern of patterns) {
    if (isWorkspaceNegation(pattern)) continue;
    const parentRel = staticWorkspaceParent(pattern);
    if (parentRel === null) continue;
    const parentAbs = path.join(root, parentRel);
    if (!existsSync(parentAbs)) continue;

    let entries: string[] = [];
    try {
      entries = readdirSync(parentAbs);
    } catch {
      // ignore: skip missing or unreadable workspace parent directory
      continue;
    }
    const glob = new Bun.Glob(pattern.replace(/\/+$/, ""));

    for (const entry of entries) {
      if (entry.startsWith(".") || entry === "node_modules") continue;
      const childAbs = path.join(parentAbs, entry);
      try {
        if (!lstatSync(childAbs).isDirectory()) continue;
      } catch {
        // ignore: skip broken symlink or vanished workspace entry
        continue;
      }
      const childRel = normalizePosixDir(path.posix.join(parentRel, entry));
      if (!glob.match(childRel)) continue;
      const pkgRel = `${childRel}/package.json`;
      if (negated.some((g) => g.match(childRel) || g.match(pkgRel))) continue;
      if (existsSync(path.join(childAbs, "package.json"))) continue;

      let childFiles: string[] = [];
      try {
        childFiles = readdirSync(childAbs).filter(
          (f) => !f.startsWith(".") && f !== "node_modules",
        );
      } catch {
        // ignore: skip unreadable workspace child directory
        continue;
      }
      if (childFiles.length > 0) {
        unregistered.add(childRel);
      }
    }
  }
  return [...unregistered].sort();
}

/**
 * Full workspace manifest and directory inspection across the monorepo.
 */
export async function inspectWorkspaces(
  root: string,
): Promise<WorkspaceInspection> {
  const rootRaw = (await Bun.file(
    path.join(root, "package.json"),
  ).json()) as RawManifest;
  const patterns = Array.isArray(rootRaw.workspaces)
    ? rootRaw.workspaces
    : (rootRaw.workspaces?.packages ?? []);
  const negated = patterns
    .filter(isWorkspaceNegation)
    .map((p) => new Bun.Glob(p.slice(1)));

  const wsObj =
    typeof rootRaw.workspaces === "object" &&
    rootRaw.workspaces !== null &&
    !Array.isArray(rootRaw.workspaces)
      ? rootRaw.workspaces
      : undefined;
  const catalog = normalizeStringMap(wsObj?.catalog ?? rootRaw.catalog);
  const rawCatalogs = wsObj?.catalogs ?? rootRaw.catalogs ?? {};
  const catalogs: Record<string, Record<string, string>> = {};
  for (const [groupName, entries] of Object.entries(rawCatalogs)) {
    catalogs[groupName] = normalizeStringMap(entries);
  }

  const rawOverrides: unknown = rootRaw.overrides;
  const rootOverrides =
    typeof rawOverrides === "object" &&
    rawOverrides !== null &&
    !Array.isArray(rawOverrides)
      ? (rawOverrides as Record<string, unknown>)
      : {};

  const byDir = new Map<string, WorkspacePackageInfo>();
  byDir.set("", toPackageInfo("", rootRaw));
  const namelessSet = new Set<string>();

  for (const pattern of patterns.filter((p) => !isWorkspaceNegation(p))) {
    const literal = !hasGlobMeta(pattern);
    for await (const file of new Bun.Glob(`${pattern}/package.json`).scan(
      root,
    )) {
      const dir = normalizePosixDir(path.dirname(file));
      if (dir.split("/").includes("node_modules")) continue;
      if (!literal && negated.some((g) => g.match(dir) || g.match(file))) {
        continue;
      }
      const pkgRaw = (await Bun.file(
        path.join(root, file),
      ).json()) as RawManifest;
      if (typeof pkgRaw.name === "string" && pkgRaw.name !== "") {
        byDir.set(dir, toPackageInfo(dir, pkgRaw));
      } else {
        namelessSet.add(dir);
      }
    }
  }

  const packages = [...byDir.values()].sort((a, b) =>
    a.dir === "" ? -1 : b.dir === "" ? 1 : a.dir.localeCompare(b.dir),
  );
  const unregisteredDirs = findUnregisteredWorkspaceDirs(
    root,
    patterns,
    negated,
  );

  return {
    root,
    rootPrivate: rootRaw.private === true,
    patterns,
    packages,
    nameless: [...namelessSet].sort(),
    unregisteredDirs,
    catalog,
    catalogs,
    rootOverrides,
  };
}

/**
 * The workspaces Bun installs, keyed by directory, plus the matched package.json files it skips
 * for having no "name". A leading `!` pattern removes what the globs match wherever it sits in
 * the list, but not a directory listed by its literal path; a leading `!(` is an extglob include,
 * not a negation (bun.com/docs/pm/workspaces).
 */
export async function resolveWorkspaces(root: string): Promise<{
  workspaces: WorkspaceNames;
  versions: WorkspaceNames;
  nameless: string[];
}> {
  const inspection = await inspectWorkspaces(root);
  const workspaces: WorkspaceNames = {};
  const versions: WorkspaceNames = {};
  for (const pkg of inspection.packages) {
    workspaces[pkg.dir] = pkg.name || undefined;
    if (pkg.dir !== "") {
      versions[pkg.dir] = pkg.version;
    }
  }
  return {
    workspaces,
    versions,
    nameless: [...inspection.nameless],
  };
}

/**
 * Workspace path → package name, from the package.json files and from bun.lock. Bun 1.4.4 never
 * rewrites a renamed package in an existing bun.lock and a frozen install does not compare names,
 * so the two drift silently until the lock is regenerated.
 */
export async function lockWorkspaceNames(root: string): Promise<{
  expected: WorkspaceNames;
  locked: WorkspaceNames;
}> {
  const { workspaces: expected } = await resolveWorkspaces(root);
  const lock = await readLock(root);
  const locked: WorkspaceNames = Object.fromEntries(
    Object.entries(lock.workspaces ?? {}).map(([dir, ws]) => [dir, ws.name]),
  );
  return { expected, locked };
}

/**
 * Workspace path → version, from the package.json files and from bun.lock. A frozen install
 * passes after `bun pm version` bumps a workspace and leaves the lock on the old version; an
 * unfrozen `bun install` (`bun-deps install`) rewrites it. Bun never records the root's version.
 */
export async function lockWorkspaceVersions(root: string): Promise<{
  expected: WorkspaceNames;
  locked: WorkspaceNames;
}> {
  const { versions: expected } = await resolveWorkspaces(root);
  const lock = await readLock(root);
  const locked: WorkspaceNames = Object.fromEntries(
    Object.entries(lock.workspaces ?? {})
      .filter(([dir]) => dir !== "")
      .map(([dir, ws]) => [dir, ws.version]),
  );
  return { expected, locked };
}

/**
 * Compares per-workspace dependency maps (`dependencies`, `devDependencies`,
 * `peerDependencies`, `optionalDependencies`) between `package.json` and `bun.lock`.
 */
export async function lockWorkspaceDependencies(root: string): Promise<{
  drift: string[];
}> {
  const inspection = await inspectWorkspaces(root);
  const lock = await readLock(root);
  const drift: string[] = [];

  for (const pkg of inspection.packages) {
    const lockedWs = lock.workspaces?.[pkg.dir];
    if (!lockedWs) {
      drift.push(`${pkg.dir || "<root>"}: missing workspace entry in bun.lock`);
      continue;
    }
    for (const group of WORKSPACE_DEP_GROUPS) {
      const expectedMap = pkg[group];
      const lockedMap = normalizeStringMap(lockedWs[group]);
      const allKeys = [
        ...new Set([...Object.keys(expectedMap), ...Object.keys(lockedMap)]),
      ].sort();
      for (const dep of allKeys) {
        if (expectedMap[dep] !== lockedMap[dep]) {
          drift.push(
            `${pkg.dir || "<root>"} ${group}.${dep}: lock ${JSON.stringify(lockedMap[dep])} vs manifest ${JSON.stringify(expectedMap[dep])}`,
          );
        }
      }
    }
  }
  return { drift };
}

/**
 * Patches declared in package.json and in bun.lock, and declared patch files that are missing.
 * Under a frozen lockfile `bun patch --commit` writes the patch and package.json but not bun.lock,
 * and a frozen install still applies the patch, so nothing else notices the lock is behind.
 */
export async function patchState(root: string): Promise<{
  declared: Record<string, string>;
  locked: Record<string, string>;
  missing: string[];
}> {
  const manifest = (await Bun.file(
    path.join(root, "package.json"),
  ).json()) as RawManifest;
  const declared = manifest.patchedDependencies ?? {};
  const locked = (await readLock(root)).patchedDependencies ?? {};
  const missing: string[] = [];
  for (const file of Object.values(declared)) {
    if (!(await Bun.file(path.join(root, file)).exists())) missing.push(file);
  }
  return { declared, locked, missing };
}

function computeTopologicalWaves(
  nodes: readonly string[],
  edges: readonly { from: string; to: string }[],
): {
  waves: string[][];
  cycles: string[][];
} {
  const nodeSet = new Set(nodes);
  const depsOf = new Map<string, Set<string>>();
  const dependentsOf = new Map<string, Set<string>>();
  for (const n of nodes) {
    depsOf.set(n, new Set());
    dependentsOf.set(n, new Set());
  }
  for (const { from, to } of edges) {
    if (!nodeSet.has(from) || !nodeSet.has(to) || from === to) continue;
    depsOf.get(from)!.add(to);
    dependentsOf.get(to)!.add(from);
  }

  const inDegree = new Map<string, number>();
  for (const [n, deps] of depsOf) {
    inDegree.set(n, deps.size);
  }

  const remaining = new Set(nodes);
  const waves: string[][] = [];
  while (remaining.size > 0) {
    const ready = [...remaining]
      .filter((n) => (inDegree.get(n) ?? 0) === 0)
      .sort();
    if (ready.length === 0) break;
    waves.push(ready);
    for (const done of ready) {
      remaining.delete(done);
      for (const dependent of dependentsOf.get(done) ?? []) {
        if (remaining.has(dependent)) {
          inDegree.set(dependent, (inDegree.get(dependent) ?? 1) - 1);
        }
      }
    }
  }

  const cycles: string[][] = [];
  if (remaining.size > 0) {
    cycles.push([...remaining].sort());
  }
  return { waves, cycles };
}

/**
 * Validates `workspace:*` / `workspace:^` / `workspace:~` / `workspace:<dir>` edges,
 * `catalog:` references, duplicate sibling workspace names, unlinked local workspace deps,
 * and computes topological execution waves.
 */
export function analyzeWorkspaceGraph(
  inspection: WorkspaceInspection,
): WorkspaceGraphAnalysis {
  const issues: WorkspaceGraphIssue[] = [];
  const edges: WorkspaceEdge[] = [];

  const rootPkg = inspection.packages.find((p) => p.dir === "");
  const childPackages = inspection.packages.filter((p) => p.dir !== "");
  const byDir = new Map(inspection.packages.map((p) => [p.dir, p]));
  const childByName = new Map<string, WorkspacePackageInfo[]>();

  for (const child of childPackages) {
    const list = childByName.get(child.name) ?? [];
    list.push(child);
    childByName.set(child.name, list);
  }

  for (const [name, list] of childByName) {
    if (name !== "" && list.length > 1) {
      issues.push({
        kind: "duplicate-workspace-name",
        dir: list.map((p) => p.dir).join(", "),
        detail: `duplicate workspace name "${name}" across ${list.map((p) => p.dir).join(", ")}`,
      });
    }
  }

  for (const pkg of inspection.packages) {
    const label = pkg.dir || "<root>";
    for (const group of WORKSPACE_DEP_GROUPS) {
      for (const [depName, spec] of Object.entries(pkg[group])) {
        if (spec.startsWith("catalog:")) {
          const catalogKey = spec.slice("catalog:".length).trim();
          if (catalogKey === "" || catalogKey === "default") {
            if (inspection.catalog[depName] === undefined) {
              issues.push({
                kind: "missing-catalog-entry",
                dir: pkg.dir,
                detail: `${label} ${group}.${depName} uses "${spec}" but root catalog has no "${depName}" entry`,
              });
            }
          } else if (inspection.catalogs[catalogKey]?.[depName] === undefined) {
            issues.push({
              kind: "missing-catalog-entry",
              dir: pkg.dir,
              detail: `${label} ${group}.${depName} uses "${spec}" but root catalogs["${catalogKey}"] has no "${depName}" entry`,
            });
          }
          continue;
        }

        const link = classifyLinkSpecifier(spec);
        if (link !== null) {
          if (link.kind === "path") {
            const base =
              pkg.dir === ""
                ? inspection.root
                : path.join(inspection.root, pkg.dir);
            if (!existsSync(path.resolve(base, link.path))) {
              issues.push({
                kind: "missing-link-target",
                dir: pkg.dir,
                detail: `${label} ${group}.${depName} -> "${spec}" names a directory that does not exist (a link: path is relative to the declaring package.json; write link:<name> only for a registered package)`,
              });
            }
          }
          continue;
        }

        if (spec.startsWith("workspace:")) {
          const rawTarget = spec.slice("workspace:".length).trim();
          const normalizedTarget = normalizePosixDir(rawTarget);
          const explicitDirMatch =
            rawTarget !== "" &&
            rawTarget !== "*" &&
            rawTarget !== "^" &&
            rawTarget !== "~" &&
            byDir.get(normalizedTarget);

          if (explicitDirMatch) {
            edges.push({
              fromDir: pkg.dir,
              fromName: pkg.name,
              toDir: explicitDirMatch.dir,
              toName: explicitDirMatch.name,
              depName,
              specifier: spec,
              group,
            });
            continue;
          }

          // Check if rawTarget looked like a directory path that doesn't exist
          if (rawTarget.includes("/")) {
            issues.push({
              kind: "missing-target",
              dir: pkg.dir,
              detail: `${label} ${group}.${depName} -> "${spec}" points to non-existent workspace directory "${normalizedTarget}"`,
            });
            continue;
          }

          // Resolve by workspace package name (preferring child workspaces)
          const matchingChildren = childByName.get(depName) ?? [];
          if (
            rootPkg !== undefined &&
            rootPkg.name === depName &&
            matchingChildren.length > 0
          ) {
            issues.push({
              kind: "ambiguous-root-name",
              dir: pkg.dir,
              detail: `${label} ${group}.${depName} -> "${spec}" collides with root name "${rootPkg.name}"; use "workspace:${matchingChildren[0]!.dir}" or give the child workspace a distinct name`,
            });
            continue;
          }

          const target =
            matchingChildren[0] ??
            (rootPkg?.name === depName ? rootPkg : undefined);
          if (!target) {
            issues.push({
              kind: "missing-target",
              dir: pkg.dir,
              detail: `${label} ${group}.${depName} -> "${spec}" matches no workspace package in this monorepo`,
            });
            continue;
          }

          edges.push({
            fromDir: pkg.dir,
            fromName: pkg.name,
            toDir: target.dir,
            toName: target.name,
            depName,
            specifier: spec,
            group,
          });
          continue;
        }

        // Non-workspace specifier whose depName matches a child workspace in this monorepo
        if (pkg.dir !== "" && childByName.has(depName)) {
          const sibling = childByName.get(depName)?.[0];
          if (sibling && sibling.dir !== pkg.dir) {
            issues.push({
              kind: "unlinked-workspace-dep",
              dir: pkg.dir,
              detail: `${label} ${group}.${depName} declares "${spec}" instead of "workspace:*" for local workspace ${sibling.dir}`,
            });
          }
        }
      }
    }
  }

  const childNodes = childPackages.map((p) => p.dir);
  const childTopo = computeTopologicalWaves(
    childNodes,
    edges.map((e) => ({ from: e.fromDir, to: e.toDir })),
  );
  const allNodes = inspection.packages.map((p) => p.dir);
  const allTopo = computeTopologicalWaves(
    allNodes,
    edges.map((e) => ({ from: e.fromDir, to: e.toDir })),
  );

  for (const cycle of allTopo.cycles) {
    issues.push({
      kind: "cycle",
      dir: cycle[0] ?? "",
      detail: `workspace dependency cycle across [${cycle.map((d) => d || "<root>").join(" <-> ")}]`,
    });
  }

  for (const ref of collectOverrideCatalogRefs(inspection.rootOverrides)) {
    const catalogKey = ref.spec.slice("catalog:".length).trim();
    const usesDefault = catalogKey === "" || catalogKey === "default";
    const missing = usesDefault
      ? inspection.catalog[ref.depName] === undefined
      : inspection.catalogs[catalogKey]?.[ref.depName] === undefined;
    if (missing) {
      issues.push({
        kind: "missing-catalog-entry",
        dir: "",
        detail: `<root> ${ref.path} uses "${ref.spec}" but ${
          usesDefault ? "root catalog" : `root catalogs["${catalogKey}"]`
        } has no "${ref.depName}" entry`,
      });
    }
  }

  return {
    edges,
    issues,
    waves: childTopo.waves,
    allWaves: allTopo.waves,
    cycles: allTopo.cycles,
  };
}

function extractBarePackageName(specifier: string): string | null {
  if (
    specifier === "" ||
    specifier.startsWith(".") ||
    specifier.startsWith("/") ||
    specifier.startsWith("#") ||
    specifier.startsWith("node:") ||
    specifier.startsWith("bun:") ||
    specifier.startsWith("http:") ||
    specifier.startsWith("https:") ||
    specifier.startsWith("data:") ||
    specifier === "bun"
  ) {
    return null;
  }
  if (specifier.startsWith("@")) {
    const parts = specifier.split("/");
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  const slash = specifier.indexOf("/");
  return slash === -1 ? specifier : specifier.slice(0, slash);
}

function loaderForExtension(
  filePath: string,
): "ts" | "tsx" | "js" | "jsx" | null {
  if (filePath.endsWith(".d.ts")) return null;
  if (filePath.endsWith(".tsx")) return "tsx";
  if (
    filePath.endsWith(".ts") ||
    filePath.endsWith(".mts") ||
    filePath.endsWith(".cts")
  ) {
    return "ts";
  }
  if (filePath.endsWith(".jsx")) return "jsx";
  if (
    filePath.endsWith(".js") ||
    filePath.endsWith(".mjs") ||
    filePath.endsWith(".cjs")
  ) {
    return "js";
  }
  return null;
}

/**
 * Scans every non-root workspace (`packages/*`) with `Bun.Transpiler.scanImports` to verify
 * that each workspace is self-contained and declares every bare npm/workspace package it imports
 * in its own `package.json` (preventing phantom reliance on hoisted root `node_modules`).
 */
export async function auditWorkspaceSelfContainment(
  root: string,
): Promise<WorkspaceSelfContainmentReport> {
  const inspection = await inspectWorkspaces(root);
  const transpilers = {
    ts: new Transpiler({ loader: "ts" }),
    tsx: new Transpiler({ loader: "tsx" }),
    js: new Transpiler({ loader: "js" }),
    jsx: new Transpiler({ loader: "jsx" }),
  } as const;

  let scannedFiles = 0;
  let scannedImports = 0;
  const undeclaredImports: UndeclaredWorkspaceImport[] = [];

  for (const pkg of inspection.packages) {
    if (pkg.dir === "") continue;
    const wsAbs = path.join(root, pkg.dir);
    if (!existsSync(wsAbs)) continue;
    const wsReal = realpathSync(wsAbs);
    const isNshGuest = existsSync(path.join(wsAbs, "nsh.json"));

    const declared = new Set<string>([
      pkg.name,
      ...Object.keys(pkg.dependencies),
      ...Object.keys(pkg.devDependencies),
      ...Object.keys(pkg.peerDependencies),
      ...Object.keys(pkg.optionalDependencies),
    ]);

    const glob = new Bun.Glob("**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}");
    const relFiles: string[] = [];
    for await (const rel of glob.scan({ cwd: wsAbs, dot: false })) {
      const segments = rel.split("/");
      if (
        segments.includes("node_modules") ||
        segments.includes("dist") ||
        segments.includes("coverage") ||
        segments.includes(".nsh")
      ) {
        continue;
      }
      relFiles.push(rel);
    }
    relFiles.sort();

    for (const rel of relFiles) {
      const loader = loaderForExtension(rel);
      if (loader === null) continue;
      const fullPath = path.join(wsAbs, rel);
      try {
        // Direct symlinks pointing outside the workspace (e.g. zero-spawn root CLI bin links)
        // belong to the target root entrypoint rather than this workspace's source tree.
        const resolved = realpathSync(fullPath);
        if (
          resolved !== wsReal &&
          !resolved.startsWith(`${wsReal}${path.sep}`)
        ) {
          continue;
        }
      } catch {
        // ignore: skip broken symlink during workspace self-containment scan
        continue;
      }

      const source = await Bun.file(fullPath).text();
      scannedFiles += 1;
      let imports: { path: string; kind: string }[] = [];
      try {
        imports = transpilers[loader].scanImports(source);
      } catch {
        // ignore: skip unparseable non-standard source file during import scan
        continue;
      }

      for (const imp of imports) {
        scannedImports += 1;
        if (
          isNshGuest &&
          imp.kind === "require-call" &&
          (imp.path === "react" || imp.path.startsWith("react/"))
        ) {
          continue;
        }
        const pkgName = extractBarePackageName(imp.path);
        if (pkgName === null) continue;
        if (NODE_BUILTINS.has(pkgName)) continue;
        if (isNshGuest && NSH_GUEST_BUILTINS.has(pkgName)) continue;
        if (!declared.has(pkgName)) {
          undeclaredImports.push({
            dir: pkg.dir,
            file: `${pkg.dir}/${rel}`,
            specifier: imp.path,
            packageName: pkgName,
          });
        }
      }
    }
  }

  return { scannedFiles, scannedImports, undeclaredImports };
}

/**
 * Inspects isolated store (`node_modules/.bun`) + per-workspace `node_modules/<dep>` symlinks,
 * plus `nsh.json` version alignment where applicable.
 */
export async function inspectWorkspaceInstallLayout(
  root: string,
): Promise<WorkspaceInstallLayoutReport> {
  const inspection = await inspectWorkspaces(root);
  const rootModules = path.join(root, "node_modules");
  const storeMode: "isolated" | "hoisted" | "missing" = !existsSync(rootModules)
    ? "missing"
    : existsSync(path.join(rootModules, ".bun"))
      ? "isolated"
      : "hoisted";

  const workspaceLinks: WorkspaceNodeModulesStatus[] = [];
  const nshVersionDrift: string[] = [];

  for (const pkg of inspection.packages) {
    if (pkg.dir === "") continue;
    const wsAbs = path.join(root, pkg.dir);
    const expectedLinks = [
      ...new Set([
        ...Object.keys(pkg.dependencies),
        ...Object.keys(pkg.devDependencies),
        ...Object.keys(pkg.optionalDependencies),
      ]),
    ].sort();

    const presentLinks: string[] = [];
    const missingLinks: string[] = [];
    const brokenLinks: string[] = [];

    if (storeMode !== "missing") {
      for (const depName of expectedLinks) {
        const linkPath = path.join(
          wsAbs,
          "node_modules",
          ...depName.split("/"),
        );
        const rootFallback = path.join(rootModules, ...depName.split("/"));
        let lstatOk = false;
        try {
          lstatSync(linkPath);
          lstatOk = true;
        } catch {
          lstatOk = false;
        }

        if (lstatOk) {
          if (existsSync(linkPath)) {
            presentLinks.push(depName);
          } else {
            brokenLinks.push(depName);
          }
        } else if (storeMode === "hoisted" && existsSync(rootFallback)) {
          presentLinks.push(depName);
        } else {
          missingLinks.push(depName);
        }
      }
    }

    workspaceLinks.push({
      dir: pkg.dir,
      name: pkg.name,
      expectedLinks,
      presentLinks,
      missingLinks,
      brokenLinks,
    });

    const nshPath = path.join(wsAbs, "nsh.json");
    if (existsSync(nshPath)) {
      const nshRaw = (await Bun.file(nshPath).json()) as { version?: unknown };
      if (
        typeof nshRaw.version === "string" &&
        pkg.version !== undefined &&
        nshRaw.version !== pkg.version
      ) {
        nshVersionDrift.push(
          `${pkg.dir}: package.json version ${pkg.version} != nsh.json version ${nshRaw.version}`,
        );
      }
    }
  }

  return { storeMode, workspaceLinks, nshVersionDrift };
}

/**
 * Evaluates root `package.json` monorepo hygiene:
 * - `"private": true` is always required so the root manifest is never published to npm.
 * - Separates external root npm dependencies from `"workspace:*"` links.
 * - When `strictZeroRootDeps` is true (pure greenfield monorepo mode), fails if root declares
 *   any `dependencies` or `devDependencies`.
 */
export async function auditRootWorkspaceHygiene(
  root: string,
  options: { readonly strictZeroRootDeps?: boolean } = {},
): Promise<RootWorkspaceHygieneReport> {
  const strictZeroRootDeps = options.strictZeroRootDeps ?? false;
  const inspection = await inspectWorkspaces(root);
  const rootPkg = inspection.packages.find((p) => p.dir === "");
  const deps = rootPkg?.dependencies ?? {};
  const devDeps = rootPkg?.devDependencies ?? {};

  const externalDeps = Object.entries(deps)
    .filter(([, v]) => !v.startsWith("workspace:"))
    .map(([k]) => k)
    .sort();
  const externalDevDeps = Object.entries(devDeps)
    .filter(([, v]) => !v.startsWith("workspace:"))
    .map(([k]) => k)
    .sort();
  const workspaceLinks = [...Object.entries(deps), ...Object.entries(devDeps)]
    .filter(([, v]) => v.startsWith("workspace:"))
    .map(([k, v]) => `${k}@${v}`)
    .sort();

  const totalRootDeps =
    externalDeps.length + externalDevDeps.length + workspaceLinks.length;
  const privateOk = inspection.rootPrivate;
  const strictOk = !strictZeroRootDeps || totalRootDeps === 0;
  const ok = privateOk && strictOk;

  let detail: string;
  if (!privateOk) {
    detail = 'root package.json missing "private": true';
  } else if (!strictOk) {
    detail = `strict zero-root-deps failed: ${externalDeps.length} deps, ${externalDevDeps.length} devDeps, ${workspaceLinks.length} workspace link(s) on root`;
  } else if (totalRootDeps === 0) {
    detail = "private=true; pure zero-dependency monorepo root";
  } else {
    detail = `private=true; hybrid root (${externalDeps.length} deps, ${externalDevDeps.length} devDeps, ${workspaceLinks.length} workspace link)`;
  }

  return {
    rootPrivate: inspection.rootPrivate,
    externalDeps,
    externalDevDeps,
    workspaceLinks,
    strictZeroRootDeps,
    ok,
    detail,
  };
}

/**
 * Resolves a user-supplied workspace selector (`packages/ba-example`, `ba-example`,
 * `@sportsdesk-ops/nsh-desk`, `root`, `.`) to a canonical `WorkspacePackageInfo`.
 */
export function resolveWorkspaceSelector(
  inspection: WorkspaceInspection,
  selector: string,
): WorkspacePackageInfo | null {
  const trimmed = selector.trim();
  if (trimmed === "" || trimmed === "." || trimmed === "root") {
    return inspection.packages.find((p) => p.dir === "") ?? null;
  }
  const norm = normalizePosixDir(trimmed);
  const byExactDir = inspection.packages.find((p) => p.dir === norm);
  if (byExactDir) return byExactDir;

  const byPackagesSlug = inspection.packages.find(
    (p) => p.dir === `packages/${norm}`,
  );
  if (byPackagesSlug) return byPackagesSlug;

  // Prefer child workspaces when matching by package name (since root and a child may share a name)
  const childByName = inspection.packages.find(
    (p) => p.dir !== "" && p.name === trimmed,
  );
  if (childByName) return childByName;

  return inspection.packages.find((p) => p.name === trimmed) ?? null;
}

/**
 * Computes the canonical `"workspace:*"` (or `"workspace:<dir>"` when disambiguating root's name)
 * dependency key & specifier for linking `target` into `from`.
 */
export function formatWorkspaceLinkSpecifier(
  inspection: WorkspaceInspection,
  target: WorkspacePackageInfo,
): { readonly depName: string; readonly specifier: string } {
  const rootPkg = inspection.packages.find((p) => p.dir === "");
  if (
    target.dir !== "" &&
    rootPkg !== undefined &&
    target.name === rootPkg.name
  ) {
    return {
      depName: target.name,
      specifier: `workspace:${target.dir}`,
    };
  }
  return {
    depName: target.name,
    specifier: "workspace:*",
  };
}

/**
 * Default package-manager env-file policy: `.env` in this repository is a 1Password FIFO pipe
 * and `.env.local` may exist locally, so package-manager commands (`install`, `add`, `remove`,
 * `pm`, `publish`, `outdated`, `audit`) pass `--no-env-file` by default unless `--env-file` is
 * explicitly requested.
 */
export const DEFAULT_PM_ENV_FILE_FLAG = "--no-env-file" as const;

/**
 * Default `bunx --minimum-release-age` in seconds (72 hours = 259,200s), matching the machine
 * `minimumReleaseAge = 259200` supply-chain cooldown in `~/.config/.bunfig.toml`.
 */
export const DEFAULT_BUNX_MINIMUM_RELEASE_AGE_SECONDS = 259_200 as const;

/**
 * Bun 1.4.4 package-manager flag translations from npm, Yarn, and pnpm to canonical Bun flags.
 * Unknown flags outside Bun's flag set and this table are rejected by Bun rather than ignored.
 */
export const PM_FLAG_TRANSLATIONS: Readonly<Record<string, string>> = {
  "--immutable": "--frozen-lockfile",
  "--package-lock-only": "--lockfile-only",
  "--save-dev": "--dev",
  "--save-exact": "--exact",
  "--save-optional": "--optional",
  "--save-peer": "--peer",
  "--save-catalog": "--catalog",
  "--no-optional": "--omit=optional",
  "--ignore-optional": "--omit=optional",
  "--only=production": "--omit=dev",
  "--location=global": "--global",
  "--shamefully-hoist": "--linker=hoisted",
  "--node-linker=hoisted": "--linker=hoisted",
  "--install-strategy=hoisted": "--linker=hoisted",
  "--node-linker=isolated": "--linker=isolated",
  "--install-strategy=linked": "--linker=isolated",
} as const;

/**
 * Translates an npm, Yarn, or pnpm CLI flag into its canonical Bun 1.4.4 equivalent when mapped;
 * returns the input flag unchanged otherwise.
 */
export function translatePackageManagerFlag(flag: string): string {
  const trimmed = flag.trim();
  return PM_FLAG_TRANSLATIONS[trimmed] ?? trimmed;
}

/**
 * Normalizes a list of package-manager CLI flags/arguments by translating foreign npm/Yarn/pnpm
 * flags and injecting `--no-env-file` by default unless `--no-env-file` or `--env-file` is already
 * present.
 */
export function normalizePackageManagerArgs(
  args: readonly string[],
  options: { readonly defaultNoEnvFile?: boolean } = {},
): string[] {
  const defaultNoEnvFile = options.defaultNoEnvFile ?? true;
  const translated = args.map((token) =>
    token.startsWith("-") ? translatePackageManagerFlag(token) : token,
  );
  const hasEnvFlag = translated.some(
    (token) =>
      token === "--no-env-file" ||
      token === "--env-file" ||
      token.startsWith("--env-file="),
  );
  if (defaultNoEnvFile && !hasEnvFlag) {
    return [DEFAULT_PM_ENV_FILE_FLAG, ...translated];
  }
  return translated;
}
