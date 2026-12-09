/**
 * Names-only registry of every desk key and credential across the active platform repos
 * (`config/desk-credential-registry.json`), and the drift check that keeps it in step with
 * `lib/secret_manifest.ts`.
 *
 * The registry records names, stores, owners and last-updated timestamps. It never holds a value,
 * and nothing here reads the keychain, the environment or any secret store.
 */
import path from "node:path";

import { SECRET_MANIFEST, type SecretDefinition } from "./secret_manifest.ts";

export const CREDENTIAL_REGISTRY_PATH = path.resolve(
  import.meta.dir,
  "..",
  "config",
  "desk-credential-registry.json",
);

/** The SDO Bun.secrets services a manifest keychain entry may live under (lib/secrets.ts). */
export const MANIFEST_KEYCHAIN_STORES: readonly string[] = [
  "keychain:com.bookdeskops.sportsdesk",
  "keychain:sportsdesk-ops",
];

/** The repos the registry is meant to cover; each needs a `coverage.activeRepos` entry. */
export const ACTIVE_REPOS: readonly string[] = [
  "brendadeeznuts1111/4c-odds-integration",
  "brendadeeznuts1111/bookdeskops",
  "brendadeeznuts1111/deepseek-chat",
  "brendadeeznuts1111/dotfiles",
  "brendadeeznuts1111/platform",
  "brendadeeznuts1111/sharp-crossref",
  "brendadeeznuts1111/turbo-cap-valley-lion",
  "bw496915-cmyk/Sports-desk-ops",
  "bw496915-cmyk/document-proxy",
  "bw496915-cmyk/sportsdesk-cloudflare-ops",
];

/** Property names that would mean a value slipped in; the registry must never carry one. */
const FORBIDDEN_KEYS: readonly string[] = [
  "password",
  "secret",
  "token",
  "value",
];

export type CredentialKind = "config" | "credential" | "identifier";
export type CredentialRotation = "not-applicable" | "owner-only";

export interface CredentialStorage {
  readonly store: string;
  /** The name inside that store, when it differs from the registry key. */
  readonly name?: string;
  readonly updatedAt?: string;
}

export interface CredentialEntry {
  readonly kind: CredentialKind;
  readonly repos: readonly string[];
  readonly rotation: CredentialRotation;
  readonly storage: readonly CredentialStorage[];
  readonly aliases?: readonly string[];
  readonly note?: string;
  /** Present exactly when the name is an `envName` in `lib/secret_manifest.ts`. */
  readonly secretManifest?: { readonly keychainName: string | null };
}

export interface RepoCoverage {
  readonly method: string;
  readonly gaps: readonly string[];
}

export interface CredentialRegistry {
  /** `partial` until every active repo has been scanned completely; the runbook repeats it. */
  readonly coverage: {
    readonly status: "complete" | "partial";
    readonly activeRepos: Readonly<Record<string, RepoCoverage>>;
  };
  readonly owner: string;
  readonly policy: string;
  readonly schemaVersion: number;
  readonly browserSignIn: {
    readonly store: string;
    readonly systems: readonly string[];
  };
  readonly stores: Readonly<
    Record<string, { readonly kind: string; readonly description: string }>
  >;
  readonly credentials: Readonly<Record<string, CredentialEntry>>;
}

export class CredentialRegistryDriftError extends Error {
  override readonly name = "CredentialRegistryDriftError";
  constructor(readonly problems: readonly string[]) {
    super(
      `config/desk-credential-registry.json drifted from lib/secret_manifest.ts:\n  - ${problems.join("\n  - ")}`,
    );
  }
}

export const DUPLICATE_STORE_PROBLEM = "CredentialRegistryDuplicateStoreError";

/** Raised when one credential lists the same store twice (any entry name). */
export class CredentialRegistryDuplicateStoreError extends Error {
  override readonly name = DUPLICATE_STORE_PROBLEM;
  constructor(readonly problems: readonly string[]) {
    super(
      `config/desk-credential-registry.json lists the same store twice for one credential:\n  - ${problems.join("\n  - ")}`,
    );
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isSorted(values: readonly string[]): boolean {
  return values.every(
    (v, i) => i === 0 || compareCodeUnits(values[i - 1]!, v) < 0,
  );
}

function storageKey(entry: CredentialStorage): string {
  return `${entry.store}\0${entry.name ?? ""}`;
}

/** Shape errors, unsorted keys and forbidden property names, each as a readable problem. */
function shapeProblems(raw: unknown, at: string, out: string[]): void {
  if (Array.isArray(raw)) {
    raw.forEach((item, i) => shapeProblems(item, `${at}[${i}]`, out));
    return;
  }
  if (!isRecord(raw)) return;
  const keys = Object.keys(raw);
  if (!isSorted(keys)) out.push(`${at}: properties are not sorted`);
  for (const key of keys) {
    if (FORBIDDEN_KEYS.includes(key.toLowerCase())) {
      out.push(
        `${at}.${key}: property name suggests a value; the registry is names-only`,
      );
    }
    shapeProblems(raw[key], `${at}.${key}`, out);
  }
}

function parseStorage(
  raw: unknown,
  at: string,
  out: string[],
): CredentialStorage | null {
  if (!isRecord(raw) || typeof raw.store !== "string") {
    out.push(`${at}: storage needs a string "store"`);
    return null;
  }
  const name = raw.name;
  const updatedAt = raw.updatedAt;
  if (name !== undefined && typeof name !== "string")
    out.push(`${at}.name must be a string`);
  if (updatedAt !== undefined && typeof updatedAt !== "string") {
    out.push(`${at}.updatedAt must be a string`);
  }
  return {
    store: raw.store,
    ...(typeof name === "string" ? { name } : {}),
    ...(typeof updatedAt === "string" ? { updatedAt } : {}),
  };
}

function parseEntry(
  raw: unknown,
  at: string,
  out: string[],
): CredentialEntry | null {
  if (!isRecord(raw)) {
    out.push(`${at}: entry must be an object`);
    return null;
  }
  const { kind, repos, rotation, storage, aliases, note, secretManifest } = raw;
  if (kind !== "config" && kind !== "credential" && kind !== "identifier") {
    out.push(`${at}.kind must be config, credential or identifier`);
    return null;
  }
  if (rotation !== "not-applicable" && rotation !== "owner-only") {
    out.push(`${at}.rotation must be owner-only or not-applicable`);
    return null;
  }
  if (!isStringArray(repos)) {
    out.push(`${at}.repos must be a string array`);
    return null;
  }
  if (!Array.isArray(storage) || storage.length === 0) {
    out.push(`${at}.storage must list at least one store`);
    return null;
  }
  if (aliases !== undefined && !isStringArray(aliases)) {
    out.push(`${at}.aliases must be a string array`);
  }
  if (note !== undefined && typeof note !== "string")
    out.push(`${at}.note must be a string`);
  let manifest: CredentialEntry["secretManifest"];
  if (secretManifest !== undefined) {
    const keychainName = isRecord(secretManifest)
      ? secretManifest.keychainName
      : undefined;
    if (keychainName !== null && typeof keychainName !== "string") {
      out.push(`${at}.secretManifest.keychainName must be a string or null`);
    } else {
      manifest = { keychainName };
    }
  }
  const parsedStorage = storage.flatMap((s, i) => {
    const parsed = parseStorage(s, `${at}.storage[${i}]`, out);
    return parsed === null ? [] : [parsed];
  });
  return {
    kind,
    repos,
    rotation,
    storage: parsedStorage,
    ...(isStringArray(aliases) ? { aliases } : {}),
    ...(typeof note === "string" ? { note } : {}),
    ...(manifest === undefined ? {} : { secretManifest: manifest }),
  };
}

/** Validate an untrusted JSON document into a registry, collecting every problem. */
export function parseCredentialRegistry(
  raw: unknown,
  out: string[],
): CredentialRegistry | null {
  shapeProblems(raw, "$", out);
  if (!isRecord(raw)) {
    out.push("$: registry must be an object");
    return null;
  }
  const {
    owner,
    policy,
    schemaVersion,
    browserSignIn,
    stores,
    credentials,
    coverage,
  } = raw;
  if (
    typeof owner !== "string" ||
    typeof policy !== "string" ||
    schemaVersion !== 1
  ) {
    out.push("$: owner and policy must be strings and schemaVersion must be 1");
    return null;
  }
  if (
    !isRecord(browserSignIn) ||
    typeof browserSignIn.store !== "string" ||
    !isStringArray(browserSignIn.systems)
  ) {
    out.push("$.browserSignIn needs a store and a systems list");
    return null;
  }
  if (!isRecord(stores) || !isRecord(credentials)) {
    out.push("$: stores and credentials must be objects");
    return null;
  }
  if (
    !isRecord(coverage) ||
    (coverage.status !== "complete" && coverage.status !== "partial") ||
    !isRecord(coverage.activeRepos)
  ) {
    out.push("$.coverage needs status (complete or partial) and activeRepos");
    return null;
  }
  const activeRepos: Record<string, RepoCoverage> = {};
  for (const [repo, item] of Object.entries(coverage.activeRepos)) {
    if (
      !isRecord(item) ||
      typeof item.method !== "string" ||
      !isStringArray(item.gaps)
    ) {
      out.push(
        `$.coverage.activeRepos.${repo} needs a method string and a gaps string array`,
      );
      continue;
    }
    activeRepos[repo] = { method: item.method, gaps: item.gaps };
  }
  const parsedStores: Record<string, { kind: string; description: string }> =
    {};
  for (const [id, store] of Object.entries(stores)) {
    if (
      !isRecord(store) ||
      typeof store.kind !== "string" ||
      typeof store.description !== "string"
    ) {
      out.push(`$.stores.${id} needs kind and description strings`);
      continue;
    }
    parsedStores[id] = { kind: store.kind, description: store.description };
  }
  const parsedCredentials: Record<string, CredentialEntry> = {};
  for (const [name, entry] of Object.entries(credentials)) {
    const parsed = parseEntry(entry, `$.credentials.${name}`, out);
    if (parsed !== null) parsedCredentials[name] = parsed;
  }
  return {
    coverage: { status: coverage.status, activeRepos },
    owner,
    policy,
    schemaVersion,
    browserSignIn: {
      store: browserSignIn.store,
      systems: browserSignIn.systems,
    },
    stores: parsedStores,
    credentials: parsedCredentials,
  };
}

/** Every way the registry disagrees with the manifest or with itself; empty means in step. */
export function credentialRegistryDrift(
  registry: CredentialRegistry,
  manifest: readonly SecretDefinition[] = SECRET_MANIFEST,
): string[] {
  const problems: string[] = [];
  for (const repo of ACTIVE_REPOS) {
    if (registry.coverage.activeRepos[repo] === undefined) {
      problems.push(`coverage.activeRepos is missing active repo ${repo}`);
    }
  }
  const anyGaps = Object.values(registry.coverage.activeRepos).some(
    (r) => r.gaps.length > 0,
  );
  if (registry.coverage.status === "complete" && anyGaps) {
    problems.push("coverage.status is complete but a repo still lists gaps");
  }
  const usedRepos = new Set(
    Object.values(registry.credentials).flatMap((entry) => entry.repos),
  );
  for (const repo of [...usedRepos].sort(compareCodeUnits)) {
    if (!ACTIVE_REPOS.includes(repo)) {
      problems.push(`repo ${repo} is not an active repo`);
    }
  }
  const storeIds = new Set(Object.keys(registry.stores));
  if (!storeIds.has(registry.browserSignIn.store)) {
    problems.push(
      `browserSignIn.store ${registry.browserSignIn.store} is not a declared store`,
    );
  }
  if (!isSorted(registry.browserSignIn.systems)) {
    problems.push("browserSignIn.systems is not sorted");
  }

  for (const [name, entry] of Object.entries(registry.credentials)) {
    if (!isSorted(entry.repos)) problems.push(`${name}: repos are not sorted`);
    if (entry.aliases !== undefined && !isSorted(entry.aliases)) {
      problems.push(`${name}: aliases are not sorted`);
    }
    if (!isSorted(entry.storage.map(storageKey))) {
      problems.push(`${name}: storage is not sorted by store then name`);
    }
    const storeIdsListed = entry.storage.map((storage) => storage.store);
    const repeatedStores = [
      ...new Set(
        storeIdsListed.filter((id, i) => storeIdsListed.indexOf(id) !== i),
      ),
    ].sort(compareCodeUnits);
    for (const id of repeatedStores) {
      problems.push(
        `CredentialRegistryDuplicateStoreError: ${name} lists store ${id} more than once`,
      );
    }
    const expectedRotation =
      entry.kind === "config" ? "not-applicable" : "owner-only";
    if (entry.rotation !== expectedRotation) {
      problems.push(
        `${name}: rotation must be ${expectedRotation} for a ${entry.kind}`,
      );
    }
    for (const storage of entry.storage) {
      if (!storeIds.has(storage.store)) {
        problems.push(
          `${name}: store ${storage.store} is not declared in stores`,
        );
      }
    }
  }

  const byEnvName = new Map(
    manifest.map((secret) => [String(secret.envName), secret]),
  );
  for (const secret of manifest) {
    const envName = String(secret.envName);
    const entry = registry.credentials[envName];
    if (entry === undefined) {
      problems.push(
        `envName ${envName} is in lib/secret_manifest.ts but not in the registry`,
      );
      continue;
    }
    if (entry.secretManifest === undefined) {
      problems.push(`${envName}: registry entry is missing secretManifest`);
      continue;
    }
    if (entry.secretManifest.keychainName !== secret.keychainName) {
      problems.push(
        `${envName}: registry keychainName ${String(entry.secretManifest.keychainName)} != manifest ${String(secret.keychainName)}`,
      );
    }
    const manifestAliases = [...(secret.aliases ?? [])].sort(compareCodeUnits);
    const registryAliases = entry.aliases ?? [];
    if (manifestAliases.join(",") !== registryAliases.join(",")) {
      problems.push(
        `${envName}: aliases [${registryAliases.join(", ")}] != manifest [${manifestAliases.join(", ")}]`,
      );
    }
    if (secret.keychainName === null) {
      if (!entry.storage.some((s) => s.store === "env-only")) {
        problems.push(
          `${envName}: manifest says environment-only but registry has no env-only store`,
        );
      }
    } else {
      const keychainName = secret.keychainName;
      const found = entry.storage.some(
        (s) =>
          MANIFEST_KEYCHAIN_STORES.includes(s.store) &&
          (s.name ?? envName) === keychainName,
      );
      if (!found) {
        problems.push(
          `keychainName ${keychainName} (${envName}) is not recorded under ${MANIFEST_KEYCHAIN_STORES.join(" or ")}`,
        );
      }
    }
  }
  for (const [name, entry] of Object.entries(registry.credentials)) {
    if (entry.secretManifest !== undefined && !byEnvName.has(name)) {
      problems.push(
        `${name}: registry claims secretManifest but lib/secret_manifest.ts has no such envName`,
      );
    }
  }
  return problems;
}

export async function loadCredentialRegistry(
  file: string = CREDENTIAL_REGISTRY_PATH,
): Promise<CredentialRegistry> {
  const raw: unknown = await Bun.file(file).json();
  const problems: string[] = [];
  const registry = parseCredentialRegistry(raw, problems);
  if (registry === null || problems.length > 0)
    throw new CredentialRegistryDriftError(problems);
  return registry;
}

/** Throws {@link CredentialRegistryDriftError} naming every problem; returns the registry when clean. */
export async function assertCredentialRegistryInStep(
  file: string = CREDENTIAL_REGISTRY_PATH,
): Promise<CredentialRegistry> {
  const registry = await loadCredentialRegistry(file);
  const problems = credentialRegistryDrift(registry);
  if (problems.some((p) => p.startsWith(DUPLICATE_STORE_PROBLEM))) {
    throw new CredentialRegistryDuplicateStoreError(problems);
  }
  if (problems.length > 0) throw new CredentialRegistryDriftError(problems);
  return registry;
}
