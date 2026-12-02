/**
 * Pure core of `bun run audit:secrets`: find every environment variable the code reads, decide
 * which names look like credentials, and compare them with `lib/secret_manifest.ts`.
 *
 * Limits, stated so the gate is not mistaken for proof: it sees `process.env.NAME`,
 * `Bun.env.NAME`, `globalThis.Bun.env.NAME`, `import.meta.env.NAME`, `env["NAME"]`, and
 * module-imported `env.NAME` / `bunNs.env.NAME` (`import { env } from "bun"`,
 * `import * as bunNs from "bun"`, `import B from "bun"`, `await import("bun")`,
 * `require("bun")`). It does not see a name passed as a string to a helper (`requireGsid` reads
 * `GSLIVE_SESSION_ID` that way), and it cannot tell a credential from a look-alike except by
 * suffix.
 */

import { BunModuleBindings } from "./bun_module_bindings.ts";

/** Always a credential: must be in the manifest, never allowlisted. */
export const HARD_SECRET_SUFFIXES = [
  "_TOKEN",
  "_SECRET",
  "_PASSWORD",
  "_COOKIE",
  "_SESSION",
  "_API_KEY",
] as const;

/** Usually a credential: must be in the manifest or the allowlist, with a reason. */
export const SOFT_SECRET_SUFFIXES = ["_KEY_ID", "_KEY", "_ID"] as const;

export type SecretShape = "hard" | "soft" | "none";

export function classifyName(name: string): SecretShape {
  if (HARD_SECRET_SUFFIXES.some((suffix) => name.endsWith(suffix))) {
    return "hard";
  }
  if (SOFT_SECRET_SUFFIXES.some((suffix) => name.endsWith(suffix))) {
    return "soft";
  }
  return "none";
}

export interface EnvRead {
  readonly name: string;
  readonly line: number;
}

const DOT_READ =
  /\b(?:process\.env|Bun\.env|globalThis\.Bun\.env|import\.meta\.env)\.([A-Z][A-Z0-9_]*)\b/g;
const BRACKET_READ =
  /\b(?:process\.env|Bun\.env|globalThis\.Bun\.env|import\.meta\.env)\[\s*["']([A-Z][A-Z0-9_]*)["']\s*\]/g;
function escapeRegexIdent(ident: string): string {
  return ident.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Locals bound to `Bun.env` and to the whole Bun surface, from the `Bun` global or the `"bun"`
 * module: `import { env as e } from "bun"`, `import * as ns` / `import B from "bun"`,
 * `await import("bun")`, `require("bun")` and `const { env } = <namespace>`.
 */
function collectModuleEnvBindings(text: string): {
  readonly envAliases: Set<string>;
  readonly bunNsAliases: Set<string>;
} {
  // Only a file naming `env` can read through an alias; skip the parse everywhere else.
  if (!text.includes("env")) {
    return { envAliases: new Set(), bunNsAliases: new Set() };
  }
  const bindings = BunModuleBindings.collect(text);
  return {
    envAliases: new Set(BunModuleBindings.aliasesFor(bindings, "env")),
    bunNsAliases: new Set(
      [...bindings.namespaces].filter((ns) => ns !== BunModuleBindings.GLOBAL),
    ),
  };
}

/** Every `env.NAME` / `env["NAME"]` read in one file, with its 1-based line. */
export function scanEnvReads(text: string): EnvRead[] {
  const reads: EnvRead[] = [];
  const seen = new Set<string>();
  const record = (name: string, line: number): void => {
    const key = `${name}@${line}`;
    if (seen.has(key)) return;
    seen.add(key);
    reads.push({ name, line });
  };

  const extraPatterns: RegExp[] = [];
  const { envAliases, bunNsAliases } = collectModuleEnvBindings(text);
  for (const alias of envAliases) {
    const esc = escapeRegexIdent(alias);
    extraPatterns.push(
      new RegExp(`(?<!\\.)\\b${esc}\\.([A-Z][A-Z0-9_]*)\\b`, "g"),
      new RegExp(
        `(?<!\\.)\\b${esc}\\[\\s*["']([A-Z][A-Z0-9_]*)["']\\s*\\]`,
        "g",
      ),
    );
  }
  for (const ns of bunNsAliases) {
    const esc = escapeRegexIdent(ns);
    extraPatterns.push(
      new RegExp(`(?<!\\.)\\b${esc}\\.env\\.([A-Z][A-Z0-9_]*)\\b`, "g"),
      new RegExp(
        `(?<!\\.)\\b${esc}\\.env\\[\\s*["']([A-Z][A-Z0-9_]*)["']\\s*\\]`,
        "g",
      ),
    );
  }

  const patterns = [DOT_READ, BRACKET_READ, ...extraPatterns];
  const lines = text.split("\n");
  for (const [index, line] of lines.entries()) {
    for (const pattern of patterns) {
      for (const match of line.matchAll(pattern)) {
        const name = match[1];
        if (name !== undefined) record(name, index + 1);
      }
    }
  }
  return reads;
}

export interface SourceFile {
  readonly path: string;
  readonly text: string;
}

export interface AuditInput {
  /** Production sources: where an unregistered read is a failure. */
  readonly sources: readonly SourceFile[];
  /** Every searched file (sources and tests), to judge a manifest entry dead. */
  readonly everything: readonly SourceFile[];
  /** Names the manifest accounts for: variable names and aliases. */
  readonly registered: ReadonlySet<string>;
  /** Variable and keychain names per manifest entry, for the dead-entry check. */
  readonly entries: readonly { readonly names: readonly string[] }[];
  readonly allowlist: Readonly<Record<string, string>>;
  /** Files that define the manifest itself: ignored for "is it referenced". */
  readonly manifestPaths: readonly string[];
}

export interface Unregistered {
  readonly name: string;
  readonly shape: "hard" | "soft";
  readonly where: readonly string[];
}

export interface AuditResult {
  readonly unregistered: readonly Unregistered[];
  /** Allowlisted names a file reads that no longer match a soft suffix, or hard names listed. */
  readonly badAllowlist: readonly string[];
  /** Manifest entries nothing outside the manifest files mentions. */
  readonly dead: readonly string[];
}

export function audit(input: AuditInput): AuditResult {
  const found = new Map<string, { shape: "hard" | "soft"; where: string[] }>();
  for (const file of input.sources) {
    for (const read of scanEnvReads(file.text)) {
      const shape = classifyName(read.name);
      if (shape === "none" || input.registered.has(read.name)) continue;
      if (shape === "soft" && read.name in input.allowlist) continue;
      const entry = found.get(read.name) ?? { shape, where: [] };
      entry.where.push(`${file.path}:${read.line}`);
      found.set(read.name, entry);
    }
  }
  const unregistered = [...found.entries()]
    .map(([name, { shape, where }]) => ({ name, shape, where }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const badAllowlist = Object.keys(input.allowlist).filter(
    (name) => classifyName(name) !== "soft" || input.registered.has(name),
  );

  const outside = input.everything.filter(
    (file) => !input.manifestPaths.includes(file.path),
  );
  const dead = input.entries
    .filter(
      (entry) =>
        !entry.names.some((name) =>
          outside.some((file) => new RegExp(`\\b${name}\\b`).test(file.text)),
        ),
    )
    .map((entry) => entry.names[0] ?? "");
  return { unregistered, badAllowlist, dead };
}

/** The actionable text for one unregistered name. */
export function explainUnregistered(item: Unregistered): string {
  const lines = [
    `Secret-like variable read but not registered: ${item.name}`,
    `  read at: ${item.where.join(", ")}`,
    "  fix it one of two ways:",
    `   (a) a credential: add it to SECRET_MANIFEST in lib/secret_manifest.ts, then store it with`,
    `       printf %s "$VALUE" | bun run secrets:env set ${item.name}`,
  ];
  if (item.shape === "soft") {
    lines.push(
      "   (b) not a credential: add it to NON_SECRET_ALLOWLIST in lib/secret_manifest.ts with the reason",
      "       it is safe to print.",
    );
  } else {
    lines.push(
      `   (b) none: a name ending in a hard suffix cannot be allowlisted. Register it, or rename it`,
      "       if it is not a credential.",
    );
  }
  return lines.join("\n");
}
