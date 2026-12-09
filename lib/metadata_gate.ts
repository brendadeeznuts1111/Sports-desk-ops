/**
 * @file lib/metadata_gate.ts
 * @description Pure, side-effect-free checks behind `bun run check:metadata` (Phase 0).
 * Bun-native only (`Bun.JSONC`, `Bun.YAML`, `HTMLRewriter`); never imports or executes a
 * scanned file. Object keys compare by UTF-16 code unit (never `localeCompare`). Arrays keep
 * their source order unless a caller names them as sets (`sortArrays`), because `@layer`,
 * `@import`, `<link>`, LVHA, JSON Schema `enum`/`anyOf` and load lists are semantic order.
 */

import { countLines } from "./text_count.ts";
import { compareAscii as compareCodeUnits } from "./canonical_json.ts";

export interface Finding {
  readonly file: string;
  readonly rule: string;
  readonly detail: string;
  readonly line?: number;
  readonly pointer?: string;
}

type Json = unknown;
type JsonObject = Record<string, Json>;

/** UTF-16 code-unit comparator: deterministic across locales and runtimes. */
export { compareCodeUnits };

/** `null` when `keys` is sorted, else `"<key>@<index> (expected <key>)"` for the first drift. */
export function firstKeyDrift(
  keys: readonly string[],
  expected: readonly string[] = [...keys].sort(compareCodeUnits),
): string | null {
  const i = keys.findIndex((k, j) => k !== expected[j]);
  return i < 0 ? null : `\`${keys[i]}\`@${i} (expected \`${expected[i]}\`)`;
}

const isObject = (v: Json): v is JsonObject =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const escapePointer = (k: string): string =>
  k.replace(/~/gu, "~0").replace(/\//gu, "~1");

/** Matches a JSON pointer against a pattern where `*` is one segment and `**` is any depth. */
export function matchPointer(pattern: string, pointer: string): boolean {
  const p = pattern.split("/").slice(1);
  const s = pointer.split("/").slice(1);
  const walk = (i: number, j: number): boolean => {
    if (i === p.length) return j === s.length;
    if (p[i] === "**") {
      for (let k = j; k <= s.length; k++) if (walk(i + 1, k)) return true;
      return false;
    }
    return (
      j < s.length && (p[i] === "*" || p[i] === s[j]) && walk(i + 1, j + 1)
    );
  };
  return walk(0, 0);
}

export interface SortOptions {
  /** Pointers (patterns) whose object keys keep source order. */
  readonly preserveKeyOrder?: readonly string[];
  /** Pointers (patterns) of string arrays that are sets and may be sorted (e.g. `/**\/required`). */
  readonly sortArrays?: readonly string[];
}

/**
 * Deterministic recursive normaliser: returns a NEW value whose object keys are in
 * UTF-16 code-unit order. Arrays are never reordered unless their pointer matches
 * `sortArrays` and every item is a string. Integer-like keys are listed in `hoisted`
 * because JS objects always enumerate them first, whatever the sort says.
 */
export function sortMetadataDeep<T>(
  value: T,
  options: SortOptions = {},
): { value: T; hoisted: string[] } {
  const hoisted: string[] = [];
  const visit = (v: Json, ptr: string): Json => {
    if (Array.isArray(v)) {
      const items = v.map((item, i) => visit(item, `${ptr}/${i}`));
      const isSet = (options.sortArrays ?? []).some((p) =>
        matchPointer(p, ptr),
      );
      return isSet && items.every((x) => typeof x === "string")
        ? [...(items as string[])].sort(compareCodeUnits)
        : items;
    }
    if (!isObject(v)) return v;
    const keys = Object.keys(v);
    const keep = (options.preserveKeyOrder ?? []).some((p) =>
      matchPointer(p, ptr || "/"),
    );
    const ordered = keep ? keys : [...keys].sort(compareCodeUnits);
    const out: JsonObject = {};
    for (const k of ordered) {
      if (/^(?:0|[1-9]\d*)$/u.test(k))
        hoisted.push(`${ptr}/${escapePointer(k)}`);
      out[k] = visit(v[k], `${ptr}/${escapePointer(k)}`);
    }
    return out;
  };
  return { value: visit(value, "") as T, hoisted };
}

// ---------------------------------------------------------------------------
// Static literal scanner (JSON, JSONC and JS object literals; no eval, no import)
// ---------------------------------------------------------------------------

/** Placeholder for a value the scanner cannot resolve statically (calls, identifiers, `${}`). */
export const OPAQUE: unique symbol = Symbol("opaque");

export interface ScannedObject {
  readonly pointer: string;
  readonly keys: readonly string[];
  readonly line: number;
}
export interface ScanResult {
  readonly value: Json;
  readonly objects: readonly ScannedObject[];
  readonly duplicates: readonly {
    pointer: string;
    key: string;
    line: number;
  }[];
  readonly end: number;
}

/**
 * Scans one literal starting at `start` and records every object's keys in SOURCE order
 * (JSON.parse would hoist integer keys and silently keep the last duplicate). In `js`
 * mode unquoted keys, single/backtick strings, spreads, shorthand and trailing
 * `as const` / `satisfies` are tolerated; anything non-literal becomes `OPAQUE`.
 */
export function scanLiteral(text: string, start = 0, js = false): ScanResult {
  const s = text;
  let i = start;
  const objects: ScannedObject[] = [];
  const duplicates: { pointer: string; key: string; line: number }[] = [];
  const lineStarts = [0];
  for (let k = 0; k < s.length; k++) if (s[k] === "\n") lineStarts.push(k + 1);
  const lineAt = (pos: number): number => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid]! <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  const ws = (): void => {
    for (;;) {
      const c = s[i];
      if (c === undefined) return;
      if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\uFEFF")
        i++;
      else if (c === "/" && s[i + 1] === "/") {
        while (i < s.length && s[i] !== "\n") i++;
      } else if (c === "/" && s[i + 1] === "*") {
        const j = s.indexOf("*/", i + 2);
        i = j < 0 ? s.length : j + 2;
      } else return;
    }
  };
  const str = (): string | typeof OPAQUE => {
    const q = s[i];
    let out = "";
    let dynamic = false;
    i++;
    while (i < s.length && s[i] !== q) {
      if (s[i] === "\\") {
        const n = s[i + 1];
        out += n === "n" ? "\n" : n === "t" ? "\t" : (n ?? "");
        i += 2;
        continue;
      }
      if (q === "`" && s[i] === "$" && s[i + 1] === "{") {
        dynamic = true;
        let depth = 0;
        while (i < s.length) {
          if (s[i] === "{") depth++;
          else if (s[i] === "}" && --depth === 0) {
            i++;
            break;
          }
          i++;
        }
        continue;
      }
      out += s[i++];
    }
    i++;
    return dynamic ? OPAQUE : out;
  };
  const opaque = (): typeof OPAQUE => {
    let depth = 0;
    while (i < s.length) {
      const c = s[i]!;
      if (c === '"' || c === "'" || c === "`") {
        str();
        continue;
      }
      if (c === "/" && (s[i + 1] === "/" || s[i + 1] === "*")) {
        ws();
        continue;
      }
      if (c === "(" || c === "[" || c === "{") depth++;
      else if (c === ")" || c === "]" || c === "}") {
        if (depth === 0) break;
        depth--;
      } else if ((c === "," || c === ";") && depth === 0) break;
      i++;
    }
    return OPAQUE;
  };
  const value = (ptr: string): Json => {
    ws();
    const c = s[i];
    let v: Json;
    if (c === "{") v = obj(ptr);
    else if (c === "[") v = arr(ptr);
    else if (c === '"' || (js && (c === "'" || c === "`"))) v = str();
    else {
      const from = i;
      opaque();
      const t = s.slice(from, i).trim();
      if (/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/u.test(t)) return Number(t);
      return t === "true"
        ? true
        : t === "false"
          ? false
          : t === "null"
            ? null
            : OPAQUE;
    }
    if (js) {
      ws();
      const tail =
        /^(?:as\s+const\b|as\s+[\w.<>[\]]+|satisfies\s+[\w.<>[\]]+)/u.exec(
          s.slice(i, i + 160),
        );
      if (tail) i += tail[0].length;
      ws();
      const n = s[i];
      if (
        n !== undefined &&
        n !== "," &&
        n !== "}" &&
        n !== "]" &&
        n !== ";" &&
        n !== ")"
      ) {
        opaque();
        return OPAQUE;
      }
    }
    return v;
  };
  const obj = (ptr: string): JsonObject => {
    const out: JsonObject = {};
    const keys: string[] = [];
    const seen = new Set<string>();
    const line = lineAt(i);
    i++;
    for (;;) {
      ws();
      const c = s[i];
      if (c === undefined) break;
      if (c === "}") {
        i++;
        break;
      }
      const before = i;
      let key: string | typeof OPAQUE | undefined;
      if (js && s.startsWith("...", i)) {
        i += 3;
        opaque();
      } else if (c === '"' || (js && (c === "'" || c === "`"))) key = str();
      else if (js && c === "[") {
        opaque();
        key = OPAQUE;
      } else {
        const m = /^[\w$]+/u.exec(s.slice(i, i + 256));
        if (m) {
          key = m[0];
          i += m[0].length;
        }
      }
      ws();
      if (s[i] === ":") {
        i++;
        const k = typeof key === "string" ? key : "<computed>";
        const v = value(`${ptr}/${escapePointer(k)}`);
        if (typeof key === "string") {
          if (seen.has(key))
            duplicates.push({ pointer: ptr || "/", key, line: lineAt(before) });
          seen.add(key);
          keys.push(key);
          out[key] = v;
        }
      } else if (js && s[i] === "(")
        opaque(); // method shorthand
      else if (typeof key === "string" && js) {
        keys.push(key); // shorthand property
        seen.add(key);
        out[key] = OPAQUE;
      }
      ws();
      if (s[i] === ",") i++;
      else if (s[i] !== "}" && i === before) i++; // guarantee progress on junk
    }
    objects.push({ pointer: ptr || "/", keys, line });
    return out;
  };
  const arr = (ptr: string): Json[] => {
    const out: Json[] = [];
    i++;
    for (;;) {
      ws();
      if (s[i] === undefined) break;
      if (s[i] === "]") {
        i++;
        break;
      }
      const before = i;
      out.push(value(`${ptr}/${out.length}`));
      ws();
      if (s[i] === ",") i++;
      else if (s[i] !== "]" && i === before) i++;
    }
    return out;
  };
  const v = value("");
  return { value: v, objects, duplicates, end: i };
}

// ---------------------------------------------------------------------------
// JSON / JSONC / package.json / wrangler
// ---------------------------------------------------------------------------

export interface JsoncResult {
  readonly findings: Finding[];
  readonly value: Json;
  readonly objects: readonly ScannedObject[];
}

/** Validity via `Bun.JSONC.parse` + duplicate keys via the source scanner. */
export function checkJsonc(text: string, file: string): JsoncResult {
  const findings: Finding[] = [];
  let value: Json;
  try {
    value = Bun.JSONC.parse(text);
  } catch (e) {
    findings.push({
      file,
      rule: "jsonc/invalid",
      detail: String((e as Error).message)
        .split("\n")[0]!
        .slice(0, 160),
    });
    return { findings, value: undefined, objects: [] };
  }
  const scan = scanLiteral(text);
  for (const d of scan.duplicates) {
    findings.push({
      file,
      rule: "jsonc/duplicate-key",
      line: d.line,
      pointer: d.pointer,
      detail: `duplicate key \`${d.key}\` (JSONC keeps only the last value)`,
    });
  }
  return { findings, value, objects: scan.objects };
}

/** One finding per object whose keys are not in UTF-16 order (pointers in `ignore` skipped). */
export function checkKeyOrder(
  objects: readonly ScannedObject[],
  file: string,
  rule: string,
  ignore: readonly string[] = [],
): Finding[] {
  const out: Finding[] = [];
  for (const o of objects) {
    if (ignore.some((p) => matchPointer(p, o.pointer))) continue;
    const drift = firstKeyDrift(o.keys);
    if (drift)
      out.push({
        file,
        rule,
        line: o.line,
        pointer: o.pointer,
        detail: `first-drift=${drift}`,
      });
  }
  return out;
}

const DEP_MAPS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
  "overrides",
  "resolutions",
] as const;

/** `package.json`: dep maps sorted, `exports` subpaths sorted, `scripts` families contiguous. */
export function checkPackageJson(text: string, file: string): Finding[] {
  const base = checkJsonc(text, file);
  const findings = [...base.findings];
  if (findings.some((f) => f.rule === "jsonc/invalid")) return findings;
  const byPtr = new Map(base.objects.map((o) => [o.pointer, o]));
  for (const map of DEP_MAPS) {
    const o = byPtr.get(`/${map}`);
    const drift = o && firstKeyDrift(o.keys);
    if (o && drift)
      findings.push({
        file,
        rule: "package/deps-order",
        line: o.line,
        pointer: o.pointer,
        detail: `first-drift=${drift}`,
      });
  }
  const exp = byPtr.get("/exports");
  if (exp) {
    const sub = exp.keys.filter((k) => k.startsWith("."));
    const drift = firstKeyDrift(sub);
    if (drift)
      findings.push({
        file,
        rule: "package/exports-order",
        line: exp.line,
        pointer: "/exports",
        detail: `subpath first-drift=${drift} (condition keys are never reordered)`,
      });
  }
  const scripts = byPtr.get("/scripts");
  if (scripts) {
    const family = (k: string): string =>
      k.split(":")[0]!.replace(/^(?:pre|post)(?=[a-z])/u, "");
    const seen = new Set<string>();
    const split: string[] = [];
    let prev = "";
    for (const k of scripts.keys) {
      const f = family(k);
      if (f !== prev && seen.has(f) && !split.includes(f)) split.push(f);
      seen.add(f);
      prev = f;
    }
    if (split.length > 0)
      findings.push({
        file,
        rule: "package/scripts-order",
        line: scripts.line,
        pointer: "/scripts",
        detail: `${split.length} script families are not contiguous (first: \`${split[0]}\`); group by family, sort within it`,
      });
  }
  return findings;
}

/** `wrangler.jsonc` / `wrangler.json`: valid JSONC, no duplicate keys, top-level `name`, `vars` sorted. */
export function checkWrangler(text: string, file: string): Finding[] {
  const base = checkJsonc(text, file);
  const findings = [...base.findings];
  if (findings.some((f) => f.rule === "jsonc/invalid")) return findings;
  const v = base.value;
  if (!isObject(v) || typeof v.name !== "string" || v.name.trim() === "")
    findings.push({
      file,
      rule: "wrangler/missing-name",
      pointer: "/name",
      detail: "wrangler config needs a non-empty top-level `name`",
    });
  findings.push(
    ...checkKeyOrder(
      base.objects.filter((o) => matchPointer("/**/vars", o.pointer)),
      file,
      "wrangler/vars-order",
    ),
  );
  return findings;
}

// ---------------------------------------------------------------------------
// HTML <head> (HTMLRewriter)
// ---------------------------------------------------------------------------

export interface HeadOptions {
  /** Critical-path order of the first head children (semantic, never alphabetical). */
  readonly firstThree?: readonly string[];
  readonly canonicalMax?: number;
}

/** Streams `html` through `HTMLRewriter`; reports head order, meta sort, canonical, og:image, JSON-LD. */
export async function checkHtmlHead(
  html: string,
  file: string,
  options: HeadOptions = {},
): Promise<Finding[]> {
  const firstThree = options.firstThree ?? ["charset", "viewport", "title"];
  const canonicalMax = options.canonicalMax ?? 1;
  const head: string[] = [];
  const metaNames: string[] = [];
  const ogProps: string[] = [];
  const ogPresent = new Set<string>();
  const ldJson: string[] = [];
  let canonical = 0;
  const rewriter = new HTMLRewriter()
    .on("head > *", {
      element(el) {
        const tag = el.tagName.toLowerCase();
        if (tag === "meta" && el.hasAttribute("charset")) head.push("charset");
        else if (
          tag === "meta" &&
          el.getAttribute("name")?.toLowerCase() === "viewport"
        )
          head.push("viewport");
        else head.push(tag);
      },
    })
    .on("meta", {
      element(el) {
        const name = el.getAttribute("name")?.toLowerCase();
        const prop = el.getAttribute("property")?.toLowerCase();
        if (name && name !== "viewport") metaNames.push(name);
        if (prop?.startsWith("og:")) {
          ogProps.push(prop);
          ogPresent.add(prop);
        }
      },
    })
    .on('link[rel="canonical"]', {
      element() {
        canonical++;
      },
    })
    .on('script[type="application/ld+json"]', {
      element() {
        ldJson.push("");
      },
      text(chunk) {
        ldJson[ldJson.length - 1] += chunk.text;
      },
    });
  await rewriter.transform(new Response(html)).text();

  const findings: Finding[] = [];
  const want = firstThree.filter((k) => head.includes(k));
  if (want.length > 0 && head.slice(0, want.length).join() !== want.join())
    findings.push({
      file,
      rule: "html/head-order",
      detail: `head starts [${head.slice(0, want.length).join(", ")}], expected [${want.join(", ")}]`,
    });
  const nameDrift = firstKeyDrift(metaNames);
  if (nameDrift)
    findings.push({
      file,
      rule: "html/meta-order",
      detail: `<meta name> first-drift=${nameDrift}`,
    });
  const ogDrift = firstKeyDrift(ogProps);
  if (ogDrift)
    findings.push({
      file,
      rule: "html/meta-order",
      detail: `<meta property="og:*"> first-drift=${ogDrift}`,
    });
  if (canonical > canonicalMax)
    findings.push({
      file,
      rule: "html/canonical-count",
      detail: `${canonical} <link rel="canonical"> (max ${canonicalMax})`,
    });
  if (ogPresent.has("og:image") && !ogPresent.has("og:image:width"))
    findings.push({
      file,
      rule: "html/og-image-width",
      detail: "og:image without og:image:width",
    });
  ldJson.forEach((body, n) => {
    try {
      JSON.parse(body);
    } catch (e) {
      findings.push({
        file,
        rule: "html/ld-json-invalid",
        detail: `application/ld+json #${n + 1}: ${String((e as Error).message).slice(0, 120)}`,
      });
    }
  });
  return findings;
}

// ---------------------------------------------------------------------------
// CSS cascade (LVHA) and cascade-order extraction
// ---------------------------------------------------------------------------

interface CssRule {
  readonly selector: string;
  readonly layer: string;
  readonly index: number;
}

/** Flattens style rules with CSS nesting resolved. `@media`/`@supports`/`@container` do not
 *  change source order, so they are ignored; `@layer` changes priority, so it is kept. */
export function cssRules(css: string): CssRule[] {
  const s = css.replace(/\/\*[\s\S]*?\*\//gu, (m) => " ".repeat(m.length));
  const out: CssRule[] = [];
  const stack: { at: boolean; text: string }[] = [];
  let from = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '"' || c === "'") {
      for (i++; i < s.length && s[i] !== c; i++) if (s[i] === "\\") i++;
      continue;
    }
    if (c === "{") {
      const pre = s.slice(from, i).trim();
      if (pre.startsWith("@")) stack.push({ at: true, text: pre });
      else {
        const parent = [...stack].reverse().find((x) => !x.at)?.text;
        const parts = pre.split(/,(?![^(]*\))/u).map((x) => x.trim());
        const selector = parent
          ? parts
              .map((x) =>
                x.includes("&") ? x.replace(/&/gu, parent) : `${parent} ${x}`,
              )
              .join(", ")
          : parts.join(", ");
        stack.push({ at: false, text: selector });
        const layer = stack
          .filter((x) => x.at && /^@layer\b/u.test(x.text))
          .map((x) => x.text)
          .join(">");
        out.push({ selector, layer, index: out.length });
      }
      from = i + 1;
    } else if (c === "}") {
      stack.pop();
      from = i + 1;
    } else if (c === ";") from = i + 1;
  }
  return out;
}

const LVHA = ["link", "visited", "hover", "active"] as const;

/** LVHA: for the same selector (and `@layer`), `:link` < `:visited` < `:hover` < `:active`
 *  by first occurrence. Nested `@media (hover: hover) { &:hover }` counts at its source position. */
export function checkCssCascade(css: string, file: string): Finding[] {
  const first = new Map<
    string,
    Partial<Record<(typeof LVHA)[number], number>>
  >();
  for (const rule of cssRules(css)) {
    for (const sel of rule.selector
      .split(/,(?![^(]*\))/u)
      .map((x) => x.trim())) {
      const hits = LVHA.filter((p) =>
        new RegExp(`:${p}(?![\\w-])`, "u").test(sel),
      );
      if (hits.length !== 1) continue;
      const p = hits[0]!;
      const key = `${rule.layer}|${sel.replace(new RegExp(`:${p}(?![\\w-])`, "gu"), ":§").replace(/\s+/gu, " ")}`;
      const e = first.get(key) ?? {};
      e[p] ??= rule.index;
      first.set(key, e);
    }
  }
  const findings: Finding[] = [];
  for (const [key, e] of first) {
    for (let a = 0; a < LVHA.length; a++) {
      for (let b = a + 1; b < LVHA.length; b++) {
        const ia = e[LVHA[a]!];
        const ib = e[LVHA[b]!];
        if (ia !== undefined && ib !== undefined && ib < ia)
          findings.push({
            file,
            rule: "css/lvha",
            detail: `\`:${LVHA[b]}\` (rule #${ib}) precedes \`:${LVHA[a]}\` (rule #${ia}) for \`${key.split("|")[1]}\``,
          });
      }
    }
  }
  return findings;
}

/** `pass` (no violation, has interaction pseudo-classes), `n/a` (none), or `fail`. */
export function lvhaStatus(css: string): "pass" | "fail" | "n/a" {
  if (checkCssCascade(css, "").length > 0) return "fail";
  return /:(?:link|visited|hover|active)(?![\w-])/u.test(
    css.replace(/\/\*[\s\S]*?\*\//gu, ""),
  )
    ? "pass"
    : "n/a";
}

/** `@layer a, b;` statement order and `@import` targets, in source order (never sorted). */
export function cssCascadeDeclarations(css: string): {
  layers: string[];
  imports: string[];
} {
  const s = css.replace(/\/\*[\s\S]*?\*\//gu, "");
  const layers: string[] = [];
  for (const m of s.matchAll(/@layer\s+([^;{]+);/gu))
    for (const name of m[1]!.split(",").map((x) => x.trim()))
      if (name && !layers.includes(name)) layers.push(name);
  const imports = [
    ...s.matchAll(/@import\s+(?:url\()?\s*["']?([^"')\s;]+)["']?\s*\)?/gu),
  ].map((m) => m[1]!);
  return { layers, imports };
}

// ---------------------------------------------------------------------------
// HTTP header literals (static)
// ---------------------------------------------------------------------------

/** `no-store` with `max-age`/`s-maxage` > 0 is contradictory (`max-age=0` is allowed). */
export function checkCacheControl(value: string): string | null {
  const parts = value
    .toLowerCase()
    .split(",")
    .map((x) => x.trim());
  if (!parts.includes("no-store")) return null;
  for (const p of parts) {
    const m = /^(max-age|s-maxage)\s*=\s*"?(\d+)"?$/u.exec(p);
    if (m && Number(m[2]) > 0)
      return `\`no-store\` combined with \`${m[1]}=${m[2]}\``;
  }
  return null;
}

/** `Vary` fields sorted case-insensitively, unique, and `*` alone. */
export function checkVary(value: string): string | null {
  const fields = value
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
  if (fields.includes("*"))
    return fields.length === 1 ? null : "`*` must stand alone";
  const lower = fields.map((f) => f.toLowerCase());
  if (new Set(lower).size !== lower.length) return "duplicate field";
  const drift = firstKeyDrift(lower);
  return drift ? `fields not sorted: first-drift=${drift}` : null;
}

/** Static scan of quoted `Cache-Control` / `Vary` literals in code and `Name: value` lines in `_headers`. */
export function checkHeaderLiterals(text: string, file: string): Finding[] {
  const findings: Finding[] = [];
  const isHeadersFile = /(?:^|\/)_headers$/u.test(file);
  const re = isHeadersFile
    ? /^[ \t]+(cache-control|vary)[ \t]*:[ \t]*(.+?)[ \t]*$/gimu
    : /["'`]?\b(cache-control|vary)\b["'`]?\s*[:,]\s*(["'`])((?:(?!\2)[^\n])*)\2/giu;
  for (const m of text.matchAll(re)) {
    const name = m[1]!.toLowerCase();
    const value = isHeadersFile ? m[2]! : m[3]!;
    if (value.includes("${")) continue; // dynamic: not statically checkable
    const line = countLines(text.slice(0, m.index));
    if (name === "cache-control") {
      const bad = checkCacheControl(value);
      if (bad)
        findings.push({
          file,
          line,
          rule: "http/cache-control-no-store-max-age",
          detail: bad,
        });
    } else {
      const bad = checkVary(value);
      if (bad)
        findings.push({
          file,
          line,
          rule: "http/vary-order",
          detail: `Vary "${value}": ${bad}`,
        });
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------
// MCP tool schemas (static literal scan)
// ---------------------------------------------------------------------------

/**
 * `inputSchema`/`outputSchema`: every JSON Schema `properties` map and `required` list
 * sorted. Values may be an inline literal, a same-file `const NAME = {…}` reference, or a
 * Zod raw shape / `z.object({…})` (whose top-level keys ARE the properties). Resolution is
 * purely textual: nothing is imported or evaluated; anything else is skipped as dynamic.
 */
export function checkMcpSchemas(text: string, file: string): Finding[] {
  const findings: Finding[] = [];
  const js = !file.endsWith(".json");
  const lineOf = (pos: number): number => countLines(text.slice(0, pos));
  const constStart = (name: string): number | undefined => {
    const m = new RegExp(
      `(?:^|\\n)\\s*(?:export\\s+)?const\\s+${name}\\b[^=\\n]*=\\s*(?:z\\.object\\(\\s*)?(?=\\{)`,
      "u",
    ).exec(text);
    return m ? m.index + m[0].length : undefined;
  };
  const checked = new Set<number>();
  for (const m of text.matchAll(
    /["']?\b(inputSchema|outputSchema)\b["']?\s*:\s*(?:z\.object\(\s*)?(?:(\{)|([A-Za-z_$][\w$]*)\s*[,}\n])/gu,
  )) {
    const kind = m[1]!;
    const at = m[2] ? m.index + m[0].length - 1 : constStart(m[3]!);
    if (at === undefined || checked.has(at)) continue;
    checked.add(at);
    const scan = scanLiteral(text, at, js);
    const root = scan.value;
    const isJsonSchema =
      isObject(root) &&
      ("properties" in root || "type" in root || "$schema" in root);
    for (const o of scan.objects) {
      const isProps = isJsonSchema
        ? /(?:^|\/)properties$/u.test(o.pointer)
        : o.pointer === "/";
      if (!isProps) continue;
      const drift = firstKeyDrift(o.keys);
      if (drift)
        findings.push({
          file,
          line: o.line,
          rule: "mcp/properties-order",
          pointer: `${kind}${isJsonSchema ? o.pointer : " (zod raw shape)"}`,
          detail: `first-drift=${drift}`,
        });
    }
    const walk = (v: Json, ptr: string): void => {
      if (Array.isArray(v)) {
        if (
          ptr.endsWith("/required") &&
          v.every((x) => typeof x === "string")
        ) {
          const drift = firstKeyDrift(v as string[]);
          if (drift)
            findings.push({
              file,
              line: lineOf(at),
              rule: "mcp/required-order",
              pointer: `${kind}${ptr}`,
              detail: `first-drift=${drift}`,
            });
        } else v.forEach((x, i) => walk(x, `${ptr}/${i}`));
      } else if (isObject(v))
        for (const [k, x] of Object.entries(v)) walk(x, `${ptr}/${k}`);
    };
    if (isJsonSchema) walk(root, "");
  }
  return findings;
}

// ---------------------------------------------------------------------------
// Markdown YAML frontmatter (Bun.YAML)
// ---------------------------------------------------------------------------

const FRONTMATTER =
  /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/u;

/** Valid YAML via `Bun.YAML.parse`; no duplicate keys; `first` keys lead, rest sorted; `tags` sorted. */
export function checkFrontmatter(
  md: string,
  file: string,
  first: readonly string[] = ["name", "title", "description"],
): Finding[] {
  const m = FRONTMATTER.exec(md);
  if (!m) return [];
  const findings: Finding[] = [];
  let doc: Json;
  try {
    doc = Bun.YAML.parse(m[1]!);
  } catch (e) {
    return [
      {
        file,
        rule: "markdown/frontmatter-invalid",
        line: 1,
        detail: String((e as Error).message)
          .split("\n")[0]!
          .slice(0, 160),
      },
    ];
  }
  const keys = [...m[1]!.matchAll(/^([A-Za-z_$][\w$-]*)\s*:/gmu)].map(
    (x) => x[1]!,
  );
  const dups = keys.filter((k, i) => keys.indexOf(k) !== i);
  if (dups.length > 0)
    findings.push({
      file,
      rule: "markdown/frontmatter-invalid",
      line: 1,
      detail: `duplicate frontmatter keys: ${[...new Set(dups)].join(", ")}`,
    });
  const lead = first.filter((k) => keys.includes(k));
  const want = [
    ...lead,
    ...keys.filter((k) => !lead.includes(k)).sort(compareCodeUnits),
  ];
  const drift = firstKeyDrift(keys, want);
  if (drift)
    findings.push({
      file,
      rule: "markdown/frontmatter-order",
      line: 1,
      detail: `first-drift=${drift}`,
    });
  if (isObject(doc) && Array.isArray(doc.tags)) {
    const tagDrift = firstKeyDrift(doc.tags.map(String));
    if (tagDrift)
      findings.push({
        file,
        rule: "markdown/tags-order",
        line: 1,
        detail: `tags first-drift=${tagDrift}`,
      });
  }
  return findings;
}

// ---------------------------------------------------------------------------
// Diff evidence: Bun.diff when the runtime has it, a deterministic LCS otherwise
// ---------------------------------------------------------------------------
//
// `Bun.diff` is a documented upstream namespace (https://bun.com/reference/bun/diff):
// `lines`, `words`, `chars`, `arrays`, `hunks`, `createPatch`, `parsePatch` and `applyPatch`.
// The pinned stable runtime `1.4.5+a7733435c` does not ship it — `typeof Bun.diff` is
// `undefined`, measured 2026-12-07 — so the gate feature-detects `arrays` and falls back to a
// deterministic LCS. The 1.4.6 canary build exposes the documented namespace; canary is out of
// scope for the pinned gates, but both engines render the same `  keep` / `- expected` /
// `+ actual` lines, so recorded evidence does not depend on which engine produced it.

/**
 * One documented `Bun.diff` change run. `value` is the joined text for the text functions and
 * the token array for `arrays`; a run is kept, removed or added, never both.
 *
 * @see https://bun.com/reference/bun/diff
 */
export interface BunDiffChange {
  readonly value: readonly string[];
  readonly added: boolean;
  readonly removed: boolean;
  readonly count: number;
}

/** `Bun.diff.arrays`: the documented runs, or `undefined` once edits exceed `maxEditLength`. */
type BunDiffArrays = (
  oldArray: readonly string[],
  newArray: readonly string[],
  options?: { readonly maxEditLength?: number },
) => readonly BunDiffChange[] | undefined;

function bunDiffArrays(): unknown {
  return (Bun as unknown as { readonly diff?: { readonly arrays?: unknown } })
    .diff?.arrays;
}

/** Which engine `diffEvidence` will use on this runtime (feature-detected, never assumed). */
export function diffEngine(): "Bun.diff.arrays" | "lcs-fallback" {
  return typeof bunDiffArrays() === "function"
    ? "Bun.diff.arrays"
    : "lcs-fallback";
}

/** Exactly the runs the docs describe plus the call's bounded `maxEditLength` result shape. */
function isBunDiffChanges(value: unknown): value is readonly BunDiffChange[] {
  return (
    Array.isArray(value) &&
    value.every(
      (run) =>
        isObject(run) &&
        Array.isArray(run.value) &&
        run.value.every((token) => typeof token === "string") &&
        typeof run.added === "boolean" &&
        typeof run.removed === "boolean" &&
        typeof run.count === "number" &&
        !(run.added && run.removed),
    )
  );
}

/**
 * Renders documented `Bun.diff` runs the way the LCS fallback renders its output: one line per
 * token, prefixed `  ` (kept), `- ` (expected only) or `+ ` (actual only).
 */
export function renderDiffChanges(changes: readonly BunDiffChange[]): string {
  const lines: string[] = [];
  for (const change of changes) {
    const prefix = change.removed ? "- " : change.added ? "+ " : "  ";
    for (const token of change.value) lines.push(`${prefix}${token}`);
  }
  return lines.join("\n");
}

/** `null` when the runtime has no usable `Bun.diff.arrays` result; the caller then falls back. */
function bunDiffEvidence(
  expected: readonly string[],
  actual: readonly string[],
): string | null {
  const arrays = bunDiffArrays();
  if (typeof arrays !== "function") return null;
  try {
    const changes = (arrays as BunDiffArrays)(expected, actual, {
      maxEditLength: 4096,
    });
    // `undefined` is the documented over-budget result; a malformed run is a runtime shape
    // change. Both fall back rather than emit evidence the caller cannot read.
    return isBunDiffChanges(changes) ? renderDiffChanges(changes) : null;
  } catch {
    return null; // ignore: optional Bun.diff shape change falls back to the LCS, never crashes the gate
  }
}

/** Deterministic LCS line diff, the same `  keep` / `- expected` / `+ actual` shape. */
function lcsDiffEvidence(
  expected: readonly string[],
  actual: readonly string[],
): string {
  const n = expected.length;
  const m = actual.length;
  const dp = Array.from({ length: n + 1 }, () =>
    Array.from({ length: m + 1 }, () => 0),
  );
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      dp[i]![j] =
        expected[i] === actual[j]
          ? dp[i + 1]![j + 1]! + 1
          : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
  const lines: string[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && expected[i] === actual[j]) {
      lines.push(`  ${expected[i++]}`);
      j++;
    } else if (j < m && (i === n || dp[i]![j + 1]! >= dp[i + 1]![j]!))
      lines.push(`+ ${actual[j++]}`);
    else lines.push(`- ${expected[i++]}`);
  }
  return lines.join("\n");
}

/**
 * Evidence (never authority) for an ordered-list mismatch. Uses the documented `Bun.diff.arrays`
 * runs when the runtime ships `Bun.diff`; otherwise, when the native call returns `undefined`
 * past `maxEditLength`, or when a run no longer matches the documented shape, it falls back to a
 * deterministic LCS. Both engines render `  keep` / `- expected` / `+ actual`, so a recorded
 * mismatch reads the same on either.
 *
 * @see https://bun.com/reference/bun/diff
 */
export function diffEvidence(
  expected: readonly string[],
  actual: readonly string[],
): { engine: string; text: string } {
  const nativeText = bunDiffEvidence(expected, actual);
  if (nativeText !== null)
    return { engine: "Bun.diff.arrays", text: nativeText };
  return { engine: "lcs-fallback", text: lcsDiffEvidence(expected, actual) };
}
