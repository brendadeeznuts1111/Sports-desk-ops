/**
 * @file lib/design_registry.ts
 * @description Validation for design/registry.json: the cross-repo contract for tokens,
 * component IDs, CSS custom-property prefixes, hydration boundaries and reuse rules.
 * Pure functions over parsed data; scripts/check_design_registry.ts supplies the files.
 */
import { posix } from "node:path";

type Json = unknown;
type Schema = {
  type?: string | string[];
  const?: Json;
  enum?: Json[];
  pattern?: string;
  required?: string[];
  properties?: Record<string, Schema>;
  additionalProperties?: boolean | Schema;
  items?: Schema;
  minItems?: number;
  minimum?: number;
  uniqueItems?: boolean;
};

const typeOf = (v: Json): string =>
  v === null ? "null" : Array.isArray(v) ? "array" : typeof v;

/** Validates `value` against the JSON-Schema subset used by design/registry.schema.json. */
export function validateAgainstSchema(
  value: Json,
  schema: Schema,
  path = "$",
): string[] {
  const errors: string[] = [];
  if (schema.const !== undefined && value !== schema.const) {
    errors.push(`${path}: expected ${JSON.stringify(schema.const)}`);
    return errors;
  }
  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(
      `${path}: ${JSON.stringify(value)} not in ${JSON.stringify(schema.enum)}`,
    );
    return errors;
  }
  if (schema.type) {
    const want = Array.isArray(schema.type) ? schema.type : [schema.type];
    const integer = want.includes("integer") && Number.isInteger(value);
    if (!want.includes(typeOf(value)) && !integer) {
      errors.push(`${path}: expected ${want.join("|")}, got ${typeOf(value)}`);
      return errors;
    }
  }
  if (
    typeof value === "string" &&
    schema.pattern &&
    !new RegExp(schema.pattern, "u").test(value)
  ) {
    errors.push(`${path}: "${value}" does not match /${schema.pattern}/`);
  }
  if (
    typeof value === "number" &&
    schema.minimum !== undefined &&
    value < schema.minimum
  ) {
    errors.push(`${path}: ${value} is below minimum ${schema.minimum}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push(`${path}: needs at least ${schema.minItems} items`);
    }
    if (
      schema.uniqueItems &&
      new Set(value.map((v) => JSON.stringify(v))).size !== value.length
    ) {
      errors.push(`${path}: items must be unique`);
    }
    if (schema.items) {
      value.forEach((item, i) =>
        errors.push(
          ...validateAgainstSchema(item, schema.items!, `${path}[${i}]`),
        ),
      );
    }
  } else if (value !== null && typeof value === "object") {
    const rec = value as Record<string, Json>;
    for (const key of schema.required ?? []) {
      if (!(key in rec)) errors.push(`${path}: missing required "${key}"`);
    }
    for (const [key, v] of Object.entries(rec)) {
      const sub = schema.properties?.[key];
      const extra = schema.additionalProperties;
      if (sub) errors.push(...validateAgainstSchema(v, sub, `${path}.${key}`));
      else if (extra === false) errors.push(`${path}: unknown key "${key}"`);
      else if (extra && typeof extra === "object")
        errors.push(...validateAgainstSchema(v, extra, `${path}.${key}`));
    }
  }
  return errors;
}

export interface RegistryManifest {
  readonly owners: readonly {
    id: string;
    css_prefix: string;
    repo: string;
    state: "enforced" | "reserved";
  }[];
  readonly consumers: readonly {
    repo: string;
    mode: "owner" | "consume";
    owns_tokens: boolean;
    owner_id?: string;
  }[];
  readonly tokens: {
    readonly themes: {
      readonly dark: "shipped";
      readonly light: "planned" | "opt-in" | "shipped";
    };
    /** Selector that activates the generated light overrides. */
    readonly light_selector: string;
    /** Prefixes nothing may use (spec 8.2: `--sdo-`/`--bdo-`). */
    readonly forbidden_prefixes: readonly string[];
    readonly roles: readonly { role: string; token: string }[];
    readonly legacy_unprefixed_aliases: readonly string[];
  };
  readonly components: readonly {
    id: string;
    repo: string;
    source: string;
    disposition: "reuse" | "regenerate";
    scope: "shared" | "domain";
  }[];
}

export interface RegistryFacts {
  /** Canonical token names from the generated registry module. */
  readonly canonicalTokens: readonly string[];
  /** Alias names from the generated registry module. */
  readonly aliases: readonly string[];
  /** Scale custom properties (fonts, z-index, layout) from the generated :root declarations. */
  readonly scaleTokens: readonly string[];
  /** Repo being validated (components in other repos are not file-checked). */
  readonly localRepo: string;
  /** Reads a repo-relative file, or undefined when it does not exist. */
  readonly readLocal: (path: string) => string | undefined;
  /** Imports a `reuse` component may have, as module specifiers. */
  readonly reuseAllowedImports: readonly string[];
  /** Tokens overridden by the generated light theme (`LIGHT_THEME_OVERRIDES`). */
  readonly lightOverrides: readonly string[];
  /** Alias name → the token it points at (aliases follow their target's override). */
  readonly aliasTargets: Readonly<Record<string, string>>;
  /** Generated light-theme selector (`LIGHT_THEME_SELECTOR`), if any. */
  readonly lightSelector: string | undefined;
}

const RAW_HEX = /#[0-9a-f]{6}(?:[0-9a-f]{2})?(?![\w-])/giu;
const NETWORK_OR_EFFECT = /\b(?:fetch\(|useEffect\(|EventSource|WebSocket)/u;

const stripComments = (src: string): string =>
  src
    .replace(/\/\*[\s\S]*?\*\//gu, "")
    .replace(/(^|[^:"'`\\])\/\/.*$/gmu, "$1");

/** Semantic checks beyond the schema. Returns human-readable violations (empty = valid). */
export function validateRegistrySemantics(
  m: RegistryManifest,
  facts: RegistryFacts,
): string[] {
  const errors: string[] = [];

  // Prefixes: unique, none nested inside another.
  const prefixes = m.owners.map((o) => o.css_prefix);
  if (new Set(prefixes).size !== prefixes.length)
    errors.push("owners: duplicate css_prefix");
  if (new Set(m.owners.map((o) => o.id)).size !== m.owners.length)
    errors.push("owners: duplicate id");
  for (const a of prefixes) {
    for (const b of prefixes) {
      if (a !== b && a.startsWith(b))
        errors.push(`owners: prefix ${a} is nested inside ${b}`);
    }
  }
  const ownerIds = new Set(m.owners.map((o) => o.id));

  // Consumers: token owners must be declared, consumers must not own tokens.
  const repos = new Set<string>();
  for (const c of m.consumers) {
    if (repos.has(c.repo)) errors.push(`consumers: duplicate repo ${c.repo}`);
    repos.add(c.repo);
    if (c.mode === "consume" && c.owns_tokens)
      errors.push(`consumers: ${c.repo} consumes but owns tokens`);
    if (c.owns_tokens && !(c.owner_id && ownerIds.has(c.owner_id)))
      errors.push(
        `consumers: ${c.repo} owns tokens without a declared owner_id`,
      );
  }
  if (
    m.consumers.filter((c) => c.owns_tokens).length !==
    m.owners.filter((o) => o.state === "enforced").length
  ) {
    errors.push(
      "consumers: enforced owners and token-owning consumers must match one-to-one",
    );
  }

  // Generated tokens: every one uses an enforced owner prefix, except the declared legacy aliases.
  const enforced = m.owners
    .filter((o) => o.state === "enforced")
    .map((o) => o.css_prefix);
  for (const name of [...facts.canonicalTokens, ...facts.scaleTokens]) {
    if (!enforced.some((p) => name.startsWith(p)))
      errors.push(`token ${name} lacks an enforced owner prefix`);
  }
  const unprefixedAliases = facts.aliases.filter(
    (a) => !enforced.some((p) => a.startsWith(p)),
  );
  const declaredLegacy = new Set(m.tokens.legacy_unprefixed_aliases);
  for (const a of new Set(unprefixedAliases)) {
    if (!declaredLegacy.has(a)) errors.push(`undeclared unprefixed alias ${a}`);
  }
  for (const a of declaredLegacy) {
    if (!unprefixedAliases.includes(a))
      errors.push(
        `declared legacy alias ${a} no longer exists (remove it from the manifest)`,
      );
  }
  for (const a of unprefixedAliases) {
    if (facts.canonicalTokens.includes(a))
      errors.push(`alias ${a} shadows a canonical token`);
  }

  // Forbidden prefixes: no owner, generated token or alias may use them.
  const forbidden = m.tokens.forbidden_prefixes;
  for (const o of m.owners) {
    if (forbidden.includes(o.css_prefix))
      errors.push(`owners: ${o.id} uses forbidden prefix ${o.css_prefix}`);
  }
  for (const name of new Set([
    ...facts.canonicalTokens,
    ...facts.scaleTokens,
    ...facts.aliases,
  ])) {
    const hit = forbidden.find((p) => name.startsWith(p));
    if (hit) errors.push(`token ${name} uses forbidden prefix ${hit}`);
  }

  // Light theme: manifest state matches what the generator emitted; colour roles covered.
  const lightOverrides = new Set(facts.lightOverrides);
  if (m.tokens.themes.light === "planned") {
    if (lightOverrides.size > 0)
      errors.push(
        "tokens.themes.light is planned but the generator emits light overrides",
      );
  } else {
    if (lightOverrides.size === 0)
      errors.push(
        `tokens.themes.light is ${m.tokens.themes.light} but no light overrides are generated`,
      );
    if (m.tokens.light_selector !== facts.lightSelector)
      errors.push(
        `tokens.light_selector ${m.tokens.light_selector} != generated ${String(facts.lightSelector)}`,
      );
    const scale = new Set(facts.scaleTokens);
    for (const r of m.tokens.roles) {
      const target = facts.aliasTargets[r.token];
      const covered =
        lightOverrides.has(r.token) ||
        (target !== undefined && lightOverrides.has(target));
      if (!scale.has(r.token) && !covered)
        errors.push(`role ${r.role} -> ${r.token} has no light override`);
    }
  }

  // Semantic roles resolve to generated tokens; role names unique.
  const known = new Set([
    ...facts.canonicalTokens,
    ...facts.aliases,
    ...facts.scaleTokens,
  ]);
  const roleNames = new Set<string>();
  for (const r of m.tokens.roles) {
    if (roleNames.has(r.role)) errors.push(`roles: duplicate ${r.role}`);
    roleNames.add(r.role);
    if (!known.has(r.token))
      errors.push(`role ${r.role} -> ${r.token} is not a generated token`);
  }

  // Components: unique IDs, ID namespace matches the owning repo's owner id, reuse rules.
  // A `reuse` component may also import another local `reuse` component's source
  // (e.g. a panel built on sd.primitive.style-primitives): reuse composes, never leaks.
  const reuseSources = new Set(
    m.components
      .filter((c) => c.repo === facts.localRepo && c.disposition === "reuse")
      .map((c) => c.source),
  );
  const importsReuseSource = (from: string, spec: string): boolean =>
    spec.startsWith(".") &&
    reuseSources.has(posix.normalize(posix.join(posix.dirname(from), spec)));
  const ids = new Set<string>();
  for (const comp of m.components) {
    if (ids.has(comp.id)) errors.push(`components: duplicate id ${comp.id}`);
    ids.add(comp.id);
    const ns = comp.id.split(".")[0]!;
    const owner = m.owners.find((o) => o.id === ns);
    if (!owner) errors.push(`component ${comp.id}: unknown namespace ${ns}`);
    else if (owner.repo !== comp.repo)
      errors.push(
        `component ${comp.id}: namespace ${ns} belongs to ${owner.repo}, not ${comp.repo}`,
      );
    if (comp.repo !== facts.localRepo) continue;
    const src = facts.readLocal(comp.source);
    if (src === undefined) {
      errors.push(`component ${comp.id}: source ${comp.source} does not exist`);
      continue;
    }
    if (comp.disposition !== "reuse") continue;
    const code = stripComments(src);
    const hex = code.match(RAW_HEX);
    if (hex)
      errors.push(`reuse ${comp.id}: raw hex ${hex.slice(0, 3).join(", ")}`);
    if (/\.tsx?$/u.test(comp.source)) {
      if (NETWORK_OR_EFFECT.test(code))
        errors.push(`reuse ${comp.id}: contains effects or network access`);
      for (const mm of code.matchAll(/from\s+"([^"]+)"/gu)) {
        if (
          !facts.reuseAllowedImports.includes(mm[1]!) &&
          !importsReuseSource(comp.source, mm[1]!)
        )
          errors.push(
            `reuse ${comp.id}: import "${mm[1]}" is not allowed for verbatim reuse`,
          );
      }
    }
  }
  return errors;
}
