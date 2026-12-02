import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  validateAgainstSchema,
  validateRegistrySemantics,
  type RegistryFacts,
  type RegistryManifest,
} from "../lib/design_registry.ts";
import {
  checkDesignRegistry,
  LOCAL_REPO,
  REUSE_ALLOWED_IMPORTS,
} from "../scripts/check_design_registry.ts";

const root = resolve(import.meta.dir, "..");
type Obj = Record<string, unknown>;
type Mut<T> = {
  -readonly [K in keyof T]: T[K] extends readonly (infer U)[]
    ? Mut<U>[]
    : T[K] extends object
      ? Mut<T[K]>
      : T[K];
};
const json = (p: string): Obj =>
  JSON.parse(readFileSync(resolve(root, p), "utf8")) as Obj;
interface LooseManifest extends Obj {
  consumers: { repo: string; owns_tokens: boolean }[];
  components: { id: string; disposition: string }[];
}
const manifest = (): LooseManifest =>
  structuredClone(json("design/registry.json")) as LooseManifest;
const schema = json("design/registry.schema.json") as Parameters<
  typeof validateAgainstSchema
>[1];

const facts = (over: Partial<RegistryFacts> = {}): RegistryFacts => ({
  canonicalTokens: ["--sd-surface-bg", "--sd-text-primary"],
  scaleTokens: ["--sd-font-sans"],
  aliases: ["--bg"],
  localRepo: LOCAL_REPO,
  reuseAllowedImports: REUSE_ALLOWED_IMPORTS,
  readLocal: (p) =>
    p === "a.tsx" ? "export const A = () => null;" : undefined,
  ...over,
});

const mini = (): Mut<RegistryManifest> => ({
  owners: [
    { id: "sd", css_prefix: "--sd-", repo: LOCAL_REPO, state: "enforced" },
  ],
  consumers: [
    { repo: LOCAL_REPO, mode: "owner", owns_tokens: true, owner_id: "sd" },
  ],
  tokens: {
    roles: [{ role: "surface.bg", token: "--sd-surface-bg" }],
    legacy_unprefixed_aliases: ["--bg"],
  },
  components: [
    {
      id: "sd.primitive.a",
      repo: LOCAL_REPO,
      source: "a.tsx",
      disposition: "reuse",
      scope: "shared",
    },
  ],
});

describe("design registry manifest", () => {
  test("design/registry.json passes schema and semantic checks against the generated tokens", () => {
    expect(checkDesignRegistry()).toEqual([]);
  });

  test("schema rejects unknown keys, bad enums and malformed IDs", () => {
    const m = manifest();
    m.surprise = true;
    m.components[0]!.disposition = "copy";
    m.components[1]!.id = "SD.Panel.X";
    const errs = validateAgainstSchema(m, schema);
    expect(errs.some((e) => e.includes('unknown key "surprise"'))).toBe(true);
    expect(errs.some((e) => e.includes("components[0].disposition"))).toBe(
      true,
    );
    expect(errs.some((e) => e.includes("components[1].id"))).toBe(true);
  });

  test("the three consumers are declared once each and none but the owner holds tokens", () => {
    const m = manifest();
    expect(m.consumers.map((c) => c.repo).sort()).toEqual([
      "bw496915-cmyk/Sports-desk-ops",
      "bw496915-cmyk/document-proxy",
      "bw496915-cmyk/scratch-ui",
    ]);
    expect(m.consumers.filter((c) => c.owns_tokens)).toHaveLength(1);
  });

  test("every legacy unprefixed alias is declared and none are added silently", () => {
    const m = mini();
    expect(validateRegistrySemantics(m, facts())).toEqual([]);
    expect(
      validateRegistrySemantics(m, facts({ aliases: ["--bg", "--brand-new"] })),
    ).toContain("undeclared unprefixed alias --brand-new");
    expect(validateRegistrySemantics(m, facts({ aliases: [] }))).toContain(
      "declared legacy alias --bg no longer exists (remove it from the manifest)",
    );
  });

  test("prefix collisions and nesting are rejected", () => {
    const dup = mini();
    dup.owners.push({
      id: "xx",
      css_prefix: "--sd-",
      repo: "o/x",
      state: "reserved",
    });
    expect(validateRegistrySemantics(dup, facts()).join("\n")).toContain(
      "duplicate css_prefix",
    );
    const nested = mini();
    nested.owners.push({
      id: "sdx",
      css_prefix: "--sd-x-",
      repo: "o/x",
      state: "reserved",
    });
    expect(validateRegistrySemantics(nested, facts()).join("\n")).toContain(
      "nested inside --sd-",
    );
  });

  test("a generated token without an enforced owner prefix fails", () => {
    expect(
      validateRegistrySemantics(
        mini(),
        facts({ canonicalTokens: ["--sd-surface-bg", "--text-primary"] }),
      ),
    ).toContain("token --text-primary lacks an enforced owner prefix");
  });

  test("roles must resolve to generated tokens", () => {
    const m = mini();
    m.tokens.roles.push({
      role: "text.primary",
      token: "--sd-text-missing",
    });
    expect(validateRegistrySemantics(m, facts())).toContain(
      "role text.primary -> --sd-text-missing is not a generated token",
    );
  });

  test("component IDs are unique, namespaced to their repo, and sources exist", () => {
    const m = mini();
    m.components.push(
      {
        id: "sd.primitive.a",
        repo: LOCAL_REPO,
        source: "a.tsx",
        disposition: "reuse",
        scope: "shared",
      },
      {
        id: "dp.primitive.b",
        repo: LOCAL_REPO,
        source: "a.tsx",
        disposition: "regenerate",
        scope: "shared",
      },
      {
        id: "sd.primitive.c",
        repo: LOCAL_REPO,
        source: "missing.tsx",
        disposition: "regenerate",
        scope: "shared",
      },
    );
    const errs = validateRegistrySemantics(m, facts()).join("\n");
    expect(errs).toContain("duplicate id sd.primitive.a");
    expect(errs).toContain("unknown namespace dp");
    expect(errs).toContain("source missing.tsx does not exist");
  });

  test("verbatim reuse forbids raw hex, effects/network and out-of-contract imports", () => {
    const bad = `import x from "../lib/other.ts"; const c = "#123456"; useEffect(() => {}); fetch("/x");`;
    const errs = validateRegistrySemantics(
      mini(),
      facts({ readLocal: () => bad }),
    ).join("\n");
    expect(errs).toContain("raw hex #123456");
    expect(errs).toContain("contains effects or network access");
    expect(errs).toContain('import "../lib/other.ts" is not allowed');
  });

  test("regenerate components are exempt from reuse rules but must still exist", () => {
    const m = mini();
    m.components[0]!.disposition = "regenerate";
    expect(
      validateRegistrySemantics(
        m,
        facts({ readLocal: () => `const c = "#123456";` }),
      ),
    ).toEqual([]);
  });

  test("a consumer that consumes cannot also own tokens", () => {
    const m = mini();
    m.consumers.push({
      repo: "o/y",
      mode: "consume",
      owns_tokens: true,
      owner_id: "sd",
    });
    expect(validateRegistrySemantics(m, facts()).join("\n")).toContain(
      "consumes but owns tokens",
    );
  });
});
