/**
 * Compare static env-name references (`lib/env_refs.ts`) with the names-only desk credential
 * registry. Names only: nothing here reads a value.
 */
import { HARD_SECRET_SUFFIXES, SOFT_SECRET_SUFFIXES } from "./secret_audit.ts";
import { compareCodeUnits, type EnvRef, type EnvRefForm } from "./env_refs.ts";
import type { CredentialRegistry } from "./credential_registry.ts";

export const EXTRA_CREDENTIAL_SUFFIXES: readonly string[] = [
  "_JWT",
  "_PASS",
  "_PASSPHRASE",
  "_PRIVATE_KEY",
];

export interface NameLocation {
  readonly file: string;
  readonly line: number;
  readonly form: EnvRefForm;
}

export interface UnregisteredCredential {
  readonly name: string;
  readonly locations: readonly NameLocation[];
}

export interface UnreferencedRegistryName {
  readonly name: string;
  /** Registry names that would count as a reference: the name, its aliases, store entry names. */
  readonly knownAs: readonly string[];
}

export interface UndeclaredSecretsService {
  readonly service: string;
  readonly locations: readonly NameLocation[];
}

export interface EnvRefReport {
  readonly root: string;
  readonly repo: string;
  readonly filesScanned: number;
  readonly refsFound: number;
  readonly unregisteredCredentialLike: readonly UnregisteredCredential[];
  /** Same as group (a) but only in tests or fixtures; reported, never fails the exit code. */
  readonly testOnlyUnregisteredCredentialLike: readonly UnregisteredCredential[];
  readonly unreferencedRegistryNames: readonly UnreferencedRegistryName[];
  readonly undeclaredSecretsServices: readonly UndeclaredSecretsService[];
  /** 1Password `op://vault/item/field` references, sorted. */
  readonly opRefs: readonly string[];
  readonly allNames?: readonly {
    readonly name: string;
    readonly forms: readonly EnvRefForm[];
    readonly inRegistry: boolean;
  }[];
}

export class EnvRefUnregisteredError extends Error {
  override readonly name = "EnvRefUnregisteredError";
  constructor(readonly names: readonly string[]) {
    super(
      `${names.length} credential-like env name(s) are not in config/desk-credential-registry.json:\n  - ${names.join("\n  - ")}`,
    );
  }
}

export function isCredentialLike(name: string): boolean {
  return [
    ...HARD_SECRET_SUFFIXES,
    ...SOFT_SECRET_SUFFIXES.filter((suffix) => suffix !== "_ID"),
    ...EXTRA_CREDENTIAL_SUFFIXES,
  ].some((suffix) => name.endsWith(suffix));
}

export function isTestPath(file: string): boolean {
  return (
    /(?:^|\/)(?:tests?|__tests__|fixtures|__fixtures__)\//.test(file) ||
    /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file)
  );
}

function location(ref: EnvRef): NameLocation {
  return { file: ref.file, line: ref.line, form: ref.form };
}

function sortLocations(items: NameLocation[]): NameLocation[] {
  return items.sort(
    (a, b) =>
      compareCodeUnits(a.file, b.file) ||
      a.line - b.line ||
      compareCodeUnits(a.form, b.form),
  );
}

/** Every name a registry entry answers to. */
function knownNames(registry: CredentialRegistry, name: string): string[] {
  const entry = registry.credentials[name];
  const names = new Set<string>([name]);
  for (const alias of entry?.aliases ?? []) names.add(alias);
  for (const storage of entry?.storage ?? []) {
    if (storage.name !== undefined) names.add(storage.name);
  }
  return [...names].sort(compareCodeUnits);
}

export function buildEnvRefReport(input: {
  readonly root: string;
  readonly repo: string;
  readonly refs: readonly EnvRef[];
  readonly filesScanned: number;
  readonly registry: CredentialRegistry;
  readonly all: boolean;
  readonly nonSecretAllowlist?: Readonly<Record<string, string>>;
}): EnvRefReport {
  const registryNames = new Set<string>();
  for (const name of Object.keys(input.registry.credentials)) {
    for (const known of knownNames(input.registry, name))
      registryNames.add(known);
  }

  const byName = new Map<string, NameLocation[]>();
  const opRefs = new Set<string>();
  for (const ref of input.refs) {
    if (ref.form === "op-ref") {
      opRefs.add(ref.name);
      continue;
    }
    const list = byName.get(ref.name) ?? [];
    list.push(location(ref));
    byName.set(ref.name, list);
  }

  const allowed = new Set(Object.keys(input.nonSecretAllowlist ?? {}));
  const candidates: UnregisteredCredential[] = [...byName]
    .filter(
      ([name]) =>
        isCredentialLike(name) &&
        !registryNames.has(name) &&
        !allowed.has(name),
    )
    .map(([name, locations]) => ({ name, locations: sortLocations(locations) }))
    .sort((a, b) => compareCodeUnits(a.name, b.name));
  const unregisteredCredentialLike = candidates.filter((item) =>
    item.locations.some((l) => !isTestPath(l.file)),
  );
  const testOnlyUnregisteredCredentialLike = candidates.filter((item) =>
    item.locations.every((l) => isTestPath(l.file)),
  );

  const referenced = new Set(byName.keys());
  const unreferencedRegistryNames: UnreferencedRegistryName[] = Object.entries(
    input.registry.credentials,
  )
    .filter(([, entry]) => entry.repos.includes(input.repo))
    .map(([name]) => ({ name, knownAs: knownNames(input.registry, name) }))
    .filter((item) => !item.knownAs.some((known) => referenced.has(known)))
    .sort((a, b) => compareCodeUnits(a.name, b.name));

  const declaredStores = new Set(Object.keys(input.registry.stores));
  const byService = new Map<string, NameLocation[]>();
  for (const ref of input.refs) {
    if (ref.form !== "bun-secrets" || ref.service === undefined) continue;
    const list = byService.get(ref.service) ?? [];
    list.push(location(ref));
    byService.set(ref.service, list);
  }
  const undeclaredSecretsServices: UndeclaredSecretsService[] = [...byService]
    .filter(([service]) => !declaredStores.has(`keychain:${service}`))
    .map(([service, locations]) => ({
      service,
      locations: sortLocations(locations),
    }))
    .sort((a, b) => compareCodeUnits(a.service, b.service));

  const allNames = input.all
    ? [...byName]
        .map(([name, locations]) => ({
          name,
          forms: [...new Set(locations.map((l) => l.form))].sort(
            compareCodeUnits,
          ),
          inRegistry: registryNames.has(name),
        }))
        .sort((a, b) => compareCodeUnits(a.name, b.name))
    : undefined;

  return {
    root: input.root,
    repo: input.repo,
    filesScanned: input.filesScanned,
    refsFound: input.refs.length,
    unregisteredCredentialLike,
    testOnlyUnregisteredCredentialLike,
    unreferencedRegistryNames,
    undeclaredSecretsServices,
    opRefs: [...opRefs].sort(compareCodeUnits),
    ...(allNames === undefined ? {} : { allNames }),
  };
}
