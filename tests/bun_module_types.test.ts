/**
 * The `"bun"` module's type aliases ("Types 82" on bun.com/reference/bun) against the pinned
 * `@types/bun@1.4.5`: the repo's inventory (`BunModuleBindings.UPSTREAM_TYPES` and friends) is
 * re-derived from the installed `declare module "bun"` blocks with the TypeScript checker, so the
 * installed and upstream-only sides cannot drift apart silently. Also pins the docs section and the
 * sleeper types the repo imports. Deterministic and offline.
 */
import { describe, expect, test } from "bun:test";
import * as ts from "typescript";
import path from "node:path";
import { BunModuleBindings } from "../lib/bun_module_bindings.ts";

const ROOT = path.join(import.meta.dir, "..");
const PROBE = path.join(ROOT, "__bun_module_types_probe__.ts");

/** Type aliases exported by `declare module "bun"` in the installed `@types/bun`, repo shims excluded. */
class InstalledBunTypes {
  static aliases(): Set<string> {
    const options: ts.CompilerOptions = {
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.Preserve,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      lib: ["lib.esnext.d.ts"],
      types: ["bun"],
      typeRoots: [path.join(ROOT, "node_modules/@types")],
      skipLibCheck: true,
      noEmit: true,
      strict: true,
    };
    const host = ts.createCompilerHost(options);
    const readFile = host.readFile.bind(host);
    const fileExists = host.fileExists.bind(host);
    const getSourceFile = host.getSourceFile.bind(host);
    const source = 'import type * as B from "bun";\nexport type { B };\n';
    host.fileExists = (file) => file === PROBE || fileExists(file);
    host.readFile = (file) => (file === PROBE ? source : readFile(file));
    host.getSourceFile = (file, languageVersion, ...rest) =>
      file === PROBE
        ? ts.createSourceFile(file, source, languageVersion, true)
        : getSourceFile(file, languageVersion, ...rest);
    const program = ts.createProgram([PROBE], options, host);
    const checker = program.getTypeChecker();
    const file = program.getSourceFile(PROBE)!;
    const declaration = file.statements[0] as ts.ImportDeclaration;
    const moduleSymbol = checker.getSymbolAtLocation(
      declaration.moduleSpecifier,
    );
    if (moduleSymbol === undefined)
      throw new Error('"bun" module did not resolve');
    const names = new Set<string>();
    for (const exported of checker.getExportsOfModule(moduleSymbol)) {
      const target =
        exported.flags & ts.SymbolFlags.Alias
          ? checker.getAliasedSymbol(exported)
          : exported;
      if (target.flags & ts.SymbolFlags.TypeAlias) names.add(exported.name);
    }
    return names;
  }
}

const installed = InstalledBunTypes.aliases();
const upstream = BunModuleBindings.UPSTREAM_TYPES;

describe('the "bun" module type inventory (Types 82)', () => {
  test("the page's list is 82 unique names", () => {
    expect(BunModuleBindings.UPSTREAM_TYPE_COUNT).toBe(82);
    expect(upstream.length).toBe(82);
    expect(new Set(upstream).size).toBe(82);
  });

  test("installed @types/bun exports every upstream alias except the declared upstream-only ones", () => {
    const missing = upstream.filter((name) => !installed.has(name)).sort();
    expect(missing).toEqual([...BunModuleBindings.UPSTREAM_ONLY_TYPES].sort());
    expect(missing).toEqual(["AotReport", "int32"]);
  });

  test("80 of the 82 are installed, and installedTypes() is exactly those", () => {
    expect(BunModuleBindings.installedTypes().length).toBe(80);
    for (const name of BunModuleBindings.installedTypes()) {
      expect(installed.has(name), name).toBe(true);
    }
  });

  test("the installed aliases the page does not list are the declared 13, so 93 in total", () => {
    const extra = [...installed]
      .filter((name) => !upstream.includes(name))
      .sort();
    expect(extra).toEqual([...BunModuleBindings.INSTALLED_ONLY_TYPES].sort());
    expect(extra.length).toBe(13);
    expect(installed.size).toBe(93);
  });

  test("an upstream-only name that the pin starts exporting must leave UPSTREAM_ONLY_TYPES", () => {
    for (const name of BunModuleBindings.UPSTREAM_ONLY_TYPES) {
      expect(
        installed.has(name),
        `${name} is now exported by @types/bun: drop it from UPSTREAM_ONLY_TYPES (and its shim)`,
      ).toBe(false);
      expect(upstream).toContain(name);
    }
  });

  test("the local shim covers only upstream-only names", () => {
    for (const name of BunModuleBindings.SHIM_TYPES) {
      expect(BunModuleBindings.UPSTREAM_ONLY_TYPES.has(name)).toBe(true);
    }
  });
});

describe("the docs section tracks the same inventory", () => {
  const read = (file: string) => Bun.file(path.join(ROOT, file)).text();

  /** Backticked names on the bullet that starts with `label`. */
  function bulletNames(doc: string, label: string): string[] {
    const line = doc.split("\n").find((l) => l.startsWith(`- **${label}`));
    if (line === undefined) throw new Error(`bullet not found: ${label}`);
    const body = line.slice(line.indexOf(":") + 1);
    return [...body.matchAll(/`([^`\s]+)`/g)].map((m) => m[1]!);
  }

  test("the installed (80), upstream-only (2) and installed-only (13) bullets match the code", async () => {
    const doc = await read("docs/bun-upstream-reference.md");
    expect(doc).toContain('## `"bun"` module types — "Types 82"');
    expect(bulletNames(doc, "Installed (80 of 82)")).toEqual(
      BunModuleBindings.installedTypes(),
    );
    expect(
      bulletNames(doc, "Upstream-only (2 of 82)").slice(0, 2).sort(),
    ).toEqual([...BunModuleBindings.UPSTREAM_ONLY_TYPES].sort());
    expect(
      bulletNames(
        doc,
        "Installed but not on the page's Types list (13)",
      ).sort(),
    ).toEqual([...BunModuleBindings.INSTALLED_ONLY_TYPES].sort());
  });

  test("every adopted sleeper type is named in the docs table", async () => {
    const doc = await read("docs/bun-upstream-reference.md");
    for (const name of BunModuleBindings.ADOPTED_TYPES) {
      if (name === "int32") continue;
      expect(doc, name).toContain(`\`${name}\``);
    }
  });
});

describe("the sleeper types are imported where the docs say", () => {
  const importsFrom = async (file: string): Promise<string[]> => {
    const set = BunModuleBindings.collect(
      await Bun.file(path.join(ROOT, file)).text(),
    );
    return [...set.types.values()].sort();
  };

  test.each([
    ["lib/ws_send_status.ts", ["ServerWebSocketSendStatus"]],
    ["lib/ws_backpressure.ts", ["ServerWebSocketSendStatus"]],
    ["lib/nsh_frame_codec.ts", ["ServerWebSocketSendStatus"]],
    ["lib/token_watch_preview.ts", ["ServerWebSocketSendStatus"]],
    ["lib/compression_stream.ts", ["BufferSource", "CompressionFormat"]],
    ["lib/desk-parser.ts", ["CompressionFormat"]],
    ["lib/spawn_output.ts", ["ReadableSubprocess", "ReadableSyncSubprocess"]],
    ["lib/bun_compile.ts", ["ReadableSyncSubprocess"]],
    ["lib/bridge_rollup_cron.ts", ["ReadableSubprocess"]],
    ["scripts/build_token_watch.ts", ["ReadableSyncSubprocess"]],
    ["scripts/gdocs_template_instantiate.ts", ["ReadableSyncSubprocess"]],
  ] as const)("%s imports %j as types", async (file, expected) => {
    const types = await importsFrom(file);
    for (const name of expected) expect(types).toContain(name);
    for (const name of expected) {
      expect(BunModuleBindings.ADOPTED_TYPES).toContain(name);
      expect(installed.has(name), name).toBe(true);
    }
  });

  test("adopted names other than the shimmed int32 are all installed, so they type-check without a shim", () => {
    for (const name of BunModuleBindings.ADOPTED_TYPES) {
      if (BunModuleBindings.SHIM_TYPES.has(name)) continue;
      expect(installed.has(name), name).toBe(true);
    }
  });

  test("the removed guards stay removed", async () => {
    const guarded = [
      ["lib/bun_compile.ts", /proc\.(stdout|stderr)\?/],
      ["scripts/build_token_watch.ts", /proc\.(stdout|stderr)\?/],
      ["lib/bridge_rollup_cron.ts", /proc\.(stdout|stderr)!/],
      ["scripts/gdocs_template_instantiate.ts", /Proc\.(stdout|stderr)\?\./],
      ["scripts/f402_session_refresh.ts", /proc\.stderr === undefined/],
      ["lib/f402_weblog.ts", /Stream\([^)]*as never\)/],
    ] as const;
    for (const [file, pattern] of guarded) {
      const text = await Bun.file(path.join(ROOT, file)).text();
      expect(pattern.test(text), `${file} matches ${pattern}`).toBe(false);
    }
  });
});
