/**
 * @file lib/stylesheets_manifest.ts
 * @description Integrity checks for design/stylesheets.manifest.json (schema
 * `design-stylesheets/v1`, referenced from design/registry.json
 * `source_of_truth.stylesheets_manifest`). Object keys are UTF-16 sorted; the arrays
 * `cascade.layers`, `loadOrder` (+ each `hrefs`), `surfaces.*.ids` and `variants.*` are
 * semantic order and are compared exactly, never sorted. Static only: entry files are
 * read as text (HTMLRewriter / regex), never imported.
 */
import { validateAgainstSchema } from "./design_registry.ts";
import {
  checkJsonc,
  checkKeyOrder,
  compareCodeUnits,
  cssCascadeDeclarations,
  diffEvidence,
  lvhaStatus,
  sortMetadataDeep,
  type Finding,
} from "./metadata_gate.ts";

export type BrandScope = "unified" | "pph-ops-separate";
export interface StylesheetEntry {
  brandScope: BrandScope;
  bytes: number;
  generated: boolean;
  lvhaStatus: "pass" | "fail" | "n/a";
  path: string;
  role: string;
  sha256: string;
  source: string;
  tokenPrefixes: string[];
}
export interface LoadStep {
  entry: string;
  hrefs: string[];
  kind: "html-link" | "html-render" | "js-import" | "css-import";
}
export interface Surface {
  cascade: { layers: string[]; loadOrder: LoadStep[] };
  ids: string[];
  pins?: Record<string, string>;
}
export interface StylesheetManifest {
  $schema?: string;
  brandScope: BrandScope;
  schema: "design-stylesheets/v1";
  sourceCommit?: string;
  stylesheets: StylesheetEntry[];
  surfaces: Record<string, Surface>;
  variants?: Record<string, string[]>;
  version: string;
}

/** Token prefix families tracked for `tokenPrefixes` and `brandScope` enforcement. */
export const KNOWN_TOKEN_PREFIXES = [
  "--dp-",
  "--ds-",
  "--dsl-",
  "--dsw-",
  "--pph-",
  "--sd-",
] as const;
/** Families a `unified` sheet must not use (PPH Ops stays a separate brand). */
const FOREIGN_FOR: Record<BrandScope, readonly string[]> = {
  unified: ["--pph-"],
  "pph-ops-separate": ["--sd-"],
};

export interface StylesheetFacts {
  bytes: number;
  sha256: string;
  lvhaStatus: "pass" | "fail" | "n/a";
  tokenPrefixes: string[];
}

/** Measured facts for one stylesheet's exact bytes. */
export function stylesheetFacts(data: Uint8Array): StylesheetFacts {
  const css = new TextDecoder().decode(data);
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(data);
  return {
    bytes: data.byteLength,
    sha256: hasher.digest("hex"),
    lvhaStatus: lvhaStatus(css),
    tokenPrefixes: KNOWN_TOKEN_PREFIXES.filter((p) =>
      new RegExp(`${p}[a-z0-9]`, "u").test(css),
    )
      .map((p) => `${p}*`)
      .sort(compareCodeUnits),
  };
}

/** Body of `export function <name>(` up to the next top-level `export` (static text only). */
function functionSource(src: string, name: string): string | undefined {
  const at = src.search(
    new RegExp(`export\\s+function\\s+${name}\\s*\\(`, "u"),
  );
  if (at < 0) return undefined;
  const next = src.indexOf("\nexport ", at + 1);
  return src.slice(at, next < 0 ? src.length : next);
}

async function stylesheetLinks(html: string): Promise<string[]> {
  const hrefs: string[] = [];
  await new HTMLRewriter()
    .on("link", {
      element(el) {
        const rel = (el.getAttribute("rel") ?? "").toLowerCase().split(/\s+/u);
        const href = el.getAttribute("href");
        if (rel.includes("stylesheet") && href) hrefs.push(href);
      },
    })
    .transform(new Response(html))
    .text();
  return hrefs;
}

/** Actual stylesheet order for one load step, read statically from its entry. */
export async function resolveLoadStep(
  step: Pick<LoadStep, "entry" | "kind">,
  readText: (path: string) => string | undefined,
): Promise<string[] | undefined> {
  const [path, fn] = step.entry.split("#");
  const src = readText(path!);
  if (src === undefined) return undefined;
  switch (step.kind) {
    case "html-link":
      return stylesheetLinks(src);
    case "html-render": {
      const body = fn ? functionSource(src, fn) : undefined;
      return body === undefined ? undefined : stylesheetLinks(body);
    }
    case "js-import":
      return [
        ...src.matchAll(
          /^\s*import\s+(?:[\w*{}\s,]+\s+from\s+)?["']([^"']+\.css)["']/gmu,
        ),
      ].map((m) => m[1]!);
    case "css-import":
      return cssCascadeDeclarations(src).imports;
  }
}

export interface ManifestContext {
  /** Manifest path used in findings. */
  readonly file: string;
  /** Repo-relative bytes, or undefined when missing. */
  readonly read: (path: string) => Uint8Array | undefined;
  /** JSON Schema (subset understood by `validateAgainstSchema`). */
  readonly schema: Parameters<typeof validateAgainstSchema>[1];
  /** Every non-excluded `.css` path in the repo (sorted). */
  readonly trackedCss: readonly string[];
  /** Expected semantic variant order from the generated modules. */
  readonly variants?: Readonly<Record<string, readonly string[]>>;
}

/** Full integrity check. Rule ids: `jsonc/*`, `stylesheets/*`. Empty = valid. */
export async function validateStylesheetManifest(
  text: string,
  ctx: ManifestContext,
): Promise<Finding[]> {
  const file = ctx.file;
  const parsed = checkJsonc(text, file);
  if (parsed.findings.length > 0) return parsed.findings;
  const schemaErrors = validateAgainstSchema(parsed.value, ctx.schema);
  if (schemaErrors.length > 0)
    return schemaErrors.map((detail) => ({
      file,
      rule: "stylesheets/schema",
      detail,
    }));
  const m = parsed.value as StylesheetManifest;
  const out: Finding[] = [
    ...checkKeyOrder(parsed.objects, file, "stylesheets/key-order"),
  ];
  const decode = (p: string): string | undefined => {
    const d = ctx.read(p);
    return d === undefined ? undefined : new TextDecoder().decode(d);
  };

  const paths = m.stylesheets.map((s) => s.path);
  const sorted = [...paths].sort(compareCodeUnits);
  if (
    paths.join("\n") !== sorted.join("\n") ||
    new Set(paths).size !== paths.length
  )
    out.push({
      file,
      rule: "stylesheets/entry-order",
      pointer: "/stylesheets",
      detail: `entries must be unique and sorted by path\n${diffEvidence(sorted, paths).text}`,
    });

  for (const [i, s] of m.stylesheets.entries()) {
    const pointer = `/stylesheets/${i}`;
    const data = ctx.read(s.path);
    if (data === undefined) {
      out.push({
        file,
        rule: "stylesheets/missing",
        pointer,
        detail: `${s.path} does not exist`,
      });
      continue;
    }
    const f = stylesheetFacts(data);
    const drift: string[] = [];
    if (f.bytes !== s.bytes) drift.push(`bytes ${s.bytes} -> ${f.bytes}`);
    if (f.sha256 !== s.sha256)
      drift.push(`sha256 ${s.sha256.slice(0, 8)} -> ${f.sha256.slice(0, 8)}`);
    if (f.lvhaStatus !== s.lvhaStatus)
      drift.push(`lvhaStatus ${s.lvhaStatus} -> ${f.lvhaStatus}`);
    if (f.tokenPrefixes.join() !== s.tokenPrefixes.join())
      drift.push(
        `tokenPrefixes [${s.tokenPrefixes.join(", ")}] -> [${f.tokenPrefixes.join(", ")}]`,
      );
    if (drift.length > 0)
      out.push({
        file,
        rule: "stylesheets/drift",
        pointer,
        detail: `${s.path}: ${drift.join("; ")}${
          s.generated
            ? ` (generated by ${s.source}: regenerate it; never hand-edit or reorder generated token CSS)`
            : " (re-measure with `bun run check:metadata -- --update-stylesheets` after reviewing the change)"
        }`,
      });
    if (s.lvhaStatus === "fail")
      out.push({
        file,
        rule: "css/lvha",
        pointer,
        detail: `${s.path} is registered with lvhaStatus "fail"`,
      });
    const foreign = FOREIGN_FOR[s.brandScope].filter((p) =>
      f.tokenPrefixes.includes(`${p}*`),
    );
    if (foreign.length > 0 || s.brandScope !== m.brandScope)
      out.push({
        file,
        rule: "stylesheets/brand-scope",
        pointer,
        detail: `${s.path} (${s.brandScope}) ${foreign.length > 0 ? `uses foreign prefixes ${foreign.join(", ")}` : `differs from manifest brandScope ${m.brandScope}`}`,
      });
  }

  for (const p of ctx.trackedCss)
    if (!paths.includes(p))
      out.push({
        file,
        rule: "stylesheets/unregistered",
        detail: `${p} is not registered in the manifest`,
      });

  for (const [name, surface] of Object.entries(m.surfaces)) {
    const base = `/surfaces/${name}`;
    const hrefNames = surface.cascade.loadOrder.flatMap((s) =>
      s.hrefs.map((h) => h.split("/").pop()!),
    );
    for (const id of surface.ids) {
      if (!paths.includes(id))
        out.push({
          file,
          rule: "stylesheets/surface-ids",
          pointer: `${base}/ids`,
          detail: `${id} is not a registered stylesheet`,
        });
      else if (!hrefNames.includes(id.split("/").pop()!))
        out.push({
          file,
          rule: "stylesheets/surface-ids",
          pointer: `${base}/ids`,
          detail: `${id} is not loaded by any loadOrder step`,
        });
    }
    for (const [j, step] of surface.cascade.loadOrder.entries()) {
      const actual = await resolveLoadStep(step, decode);
      if (actual === undefined) {
        out.push({
          file,
          rule: "stylesheets/load-order",
          pointer: `${base}/cascade/loadOrder/${j}`,
          detail: `${step.entry} not found`,
        });
        continue;
      }
      if (actual.join("\n") !== step.hrefs.join("\n")) {
        const d = diffEvidence(step.hrefs, actual);
        out.push({
          file,
          rule: "stylesheets/load-order",
          pointer: `${base}/cascade/loadOrder/${j}`,
          detail: `${step.entry} (${step.kind}) load order changed; <link>/@import/import order is semantic and must not be reordered [${d.engine}]\n${d.text}`,
        });
      }
    }
    const layers: string[] = [];
    for (const id of surface.ids) {
      const css = decode(id);
      if (css === undefined) continue;
      const decl = cssCascadeDeclarations(css);
      for (const l of decl.layers) if (!layers.includes(l)) layers.push(l);
      if (
        decl.imports.length > 0 &&
        !surface.cascade.loadOrder.some(
          (s) => s.kind === "css-import" && s.entry === id,
        )
      )
        out.push({
          file,
          rule: "stylesheets/load-order",
          pointer: `${base}/cascade/loadOrder`,
          detail: `${id} has @import [${decl.imports.join(", ")}] but no css-import step`,
        });
    }
    if (layers.join("\n") !== surface.cascade.layers.join("\n")) {
      const d = diffEvidence(surface.cascade.layers, layers);
      out.push({
        file,
        rule: "stylesheets/layer-order",
        pointer: `${base}/cascade/layers`,
        detail: `@layer order differs [${d.engine}]\n${d.text}`,
      });
    }
    for (const [target, src] of Object.entries(surface.pins ?? {})) {
      const local = src.split("#")[0]!;
      if (ctx.read(local) === undefined)
        out.push({
          file,
          rule: "stylesheets/pin-source",
          pointer: `${base}/pins`,
          detail: `${target} pins missing source ${local}`,
        });
    }
  }

  if (ctx.variants) {
    const have = m.variants ?? {};
    for (const [axis, want] of Object.entries(ctx.variants)) {
      const got = have[axis];
      if (!got || got.join("\n") !== want.join("\n")) {
        const d = diffEvidence([...want], got ?? []);
        out.push({
          file,
          rule: "stylesheets/variants-order",
          pointer: `/variants/${axis}`,
          detail: `variants.${axis} must equal the generated semantic order [${d.engine}]\n${d.text}`,
        });
      }
    }
    for (const axis of Object.keys(have))
      if (!(axis in ctx.variants))
        out.push({
          file,
          rule: "stylesheets/variants-order",
          pointer: `/variants/${axis}`,
          detail: `unknown variant axis ${axis}`,
        });
  }
  return out;
}

/** Re-measures bytes/sha256/lvhaStatus/tokenPrefixes of registered entries; everything else
 *  (roles, surfaces, semantic arrays) is kept. Output is key-sorted JSON + trailing newline. */
export function refreshStylesheetManifest(
  manifest: StylesheetManifest,
  read: (path: string) => Uint8Array | undefined,
): string {
  const next: StylesheetManifest = structuredClone(manifest);
  next.stylesheets = next.stylesheets
    .map((s) => {
      const data = read(s.path);
      return data ? { ...s, ...stylesheetFacts(data) } : s;
    })
    .sort((a, b) => compareCodeUnits(a.path, b.path));
  return `${JSON.stringify(sortMetadataDeep(next).value, null, 2)}\n`;
}

/** Sorted repo-relative files matching `pattern` via `Bun.Glob`, minus `exclude` globs. */
export async function scanFiles(
  root: string,
  pattern: string,
  exclude: readonly string[],
): Promise<string[]> {
  const ex = exclude.map((p) => new Bun.Glob(p));
  const out: string[] = [];
  for await (const f of new Bun.Glob(pattern).scan({
    cwd: root,
    dot: true,
    onlyFiles: true,
    followSymlinks: false,
  })) {
    const p = f.replaceAll("\\", "/");
    if (!ex.some((g) => g.match(p))) out.push(p);
  }
  return out.sort(compareCodeUnits);
}
