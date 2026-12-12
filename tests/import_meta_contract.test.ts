/**
 * `import.meta` contract for Bun's ESM sources.
 *
 * Bun provides both the repo-standard `import.meta.dir`/`main` and the Node-compatible
 * `dirname`/`filename` aliases. Source files must not fall back to `__dirname`/`__filename`;
 * this ratchet catches that regression and pins the alias relationships the scripts rely on.
 */
import { describe, expect, test } from "bun:test";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = join(import.meta.dir, "..");
const FILE = fileURLToPath(import.meta.url);
const SOURCE_ROOTS = ["lib", "scripts", "services", "tests", "bin"];
const SOURCE_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"];
function scriptKind(file: string): ts.ScriptKind {
  if (file.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (file.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (file.endsWith(".ts") || file.endsWith(".mts") || file.endsWith(".cts")) {
    return ts.ScriptKind.TS;
  }
  return ts.ScriptKind.JS;
}

function isPropertyOrDeclarationName(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node)
    return true;
  if (ts.isPropertyAssignment(parent) && parent.name === node) return true;
  if (ts.isPropertySignature(parent) && parent.name === node) return true;
  if (ts.isPropertyDeclaration(parent) && parent.name === node) return true;
  if (ts.isMethodDeclaration(parent) && parent.name === node) return true;
  if (ts.isMethodSignature(parent) && parent.name === node) return true;
  if (
    (ts.isFunctionDeclaration(parent) ||
      ts.isFunctionExpression(parent) ||
      ts.isClassDeclaration(parent) ||
      ts.isVariableDeclaration(parent) ||
      ts.isParameter(parent) ||
      ts.isBindingElement(parent)) &&
    parent.name === node
  ) {
    return true;
  }
  return false;
}

/**
 * Bare `__dirname` / `__filename` references. Property names, declarations,
 * comments, and string literals are not the Node path globals.
 */
export function nodePathGlobalLines(source: string, file: string): number[] {
  const sf = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    scriptKind(file),
  );
  const lines: number[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isIdentifier(node) &&
      (node.text === "__dirname" || node.text === "__filename") &&
      !isPropertyOrDeclarationName(node)
    ) {
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      lines.push(line);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return lines;
}

function trackedSourceFiles(): string[] {
  const result = Bun.spawnSync({
    cmd: ["git", "ls-files", ...SOURCE_ROOTS],
    cwd: ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    throw new Error(`git ls-files failed: ${result.stderr.toString()}`);
  }
  return result.stdout
    .toString()
    .trim()
    .split("\n")
    .filter((path) =>
      SOURCE_EXTENSIONS.some((extension) => path.endsWith(extension)),
    );
}

const VITE_ENV_KEYS = ["MODE", "DEV", "PROD", "SSR", "BASE_URL"] as const;
const HAS_VITE_ENV =
  (import.meta.env as Record<string, unknown>).MODE === "test";

describe("import.meta contract", () => {
  test("dir, file, filename, path and dirname agree with the file URL", () => {
    expect(import.meta.url.startsWith("file:")).toBe(true);
    expect(import.meta.file).toBe(basename(FILE));
    expect(import.meta.filename).toBe(FILE);
    expect(import.meta.path).toBe(FILE);
    expect(import.meta.dir).toBe(dirname(FILE));
    expect(import.meta.dirname).toBe(import.meta.dir);
    if (HAS_VITE_ENV) {
      expect((import.meta.env as Record<string, unknown>).MODE).toBe("test");
      expect(import.meta.env.PATH).toBe(process.env.PATH);
    } else {
      expect(import.meta.env).toBe(process.env);
    }
    expect(typeof import.meta.require).toBe("function");
    expect(typeof import.meta.resolve).toBe("function");
    expect(import.meta.resolve("./import_meta_contract.test.ts")).toBe(
      new URL(import.meta.url).href,
    );
  });

  test("resolve is synchronous, honors a string parent, and does not check existence", () => {
    const parentUrl = new URL("file:///tmp/a/b/c.ts");
    const expected = "file:///tmp/a/b/x.ts";

    expect(typeof import.meta.resolve("./package.json")).toBe("string");
    expect(import.meta.resolve("node:fs")).toBe("node:fs");
    expect(import.meta.resolve("bun:test")).toBe("bun:test");
    expect(import.meta.resolve("./x.ts", parentUrl.href)).toBe(expected);
    // Bun 1.4.4 ignores the documented URL overload and resolves against this module.
    // Pin the observed gap; a fix should fail this line and update the contract.
    expect(import.meta.resolve("./x.ts", parentUrl)).toBe(
      new URL("./x.ts", import.meta.url).href,
    );
    expect(import.meta.resolve("./does-not-exist-contract")).toBe(
      new URL("./does-not-exist-contract", import.meta.url).href,
    );
  });

  test("resolve follows the documented (specifier, parent?) string contract", () => {
    // Bun returns a `file:` URL string (not a URL object), resolves relative specifiers against
    // the module, keeps built-in schemes, and accepts a parent directory or file URL. Resolution
    // is textual: it does not check that the target exists.
    const moduleUrl = new URL(import.meta.url).href;
    expect(import.meta.resolve("./import_meta_contract.test.ts")).toBe(
      moduleUrl,
    );
    expect(import.meta.resolve("./nested/fixture.ts")).toBe(
      new URL("./nested/fixture.ts", import.meta.url).href,
    );
    expect(import.meta.resolve("../package.json")).toBe(
      new URL("../package.json", import.meta.url).href,
    );
    expect(import.meta.resolve("node:path")).toBe("node:path");
    expect(import.meta.resolve("bun:test")).toBe("bun:test");

    // A bare specifier goes through node_modules and resolves to a file URL.
    expect(import.meta.resolve("zod").startsWith("file:")).toBe(true);

    // The parent argument is a *module* path or URL: `./x` anchors at its dirname. Passing a
    // directory as a plain path therefore resolves one level up (it is read as a file name);
    // a trailing slash is what anchors at the directory itself.
    expect(fileURLToPath(import.meta.resolve("./x.ts", import.meta.url))).toBe(
      join(import.meta.dir, "x.ts"),
    );
    expect(fileURLToPath(import.meta.resolve("./x.ts", import.meta.dir))).toBe(
      join(dirname(import.meta.dir), "x.ts"),
    );
    const nestedDir = join(import.meta.dir, "nested");
    expect(fileURLToPath(import.meta.resolve("./x.ts", `${nestedDir}/`))).toBe(
      join(nestedDir, "x.ts"),
    );
  });

  test("bun test exposes the env view (Vite keys on canary, plain process.env on 1.4.4)", () => {
    // Stable Bun 1.4.4 exposes plain `process.env` without MODE/DEV/PROD/SSR/BASE_URL;
    // 1.4.4-canary populates the documented Vite env keys instead.
    const envRecord = import.meta.env as Record<string, unknown>;
    if (HAS_VITE_ENV) {
      expect(envRecord.MODE).toBe("test");
      expect(envRecord.DEV).toBe(true);
      expect(envRecord.PROD).toBe(false);
      expect(envRecord.SSR).toBe(true);
      expect(envRecord.BASE_URL).toBe("/");
    } else {
      for (const key of VITE_ENV_KEYS) {
        expect(envRecord[key]).toBeUndefined();
      }
    }
  });

  test("source files do not use Node's __dirname or __filename", async () => {
    // Files whose sole purpose is cataloging or probing Bun's global/module-scoped
    // inventory (including Node's `__dirname` / `__filename` symbols) are allowed.
    const allowedInventoryFiles = new Set([
      "tests/import_meta_contract.test.ts",
      "lib/bun_globals_contract.ts",
      "scripts/diff-bun-globals.ts",
      "tests/bun_globals_contract.test.ts",
      "tests/bun_build_target_contract.test.ts",
      "tests/bun_repl_contract.test.ts",
    ]);
    const offenders: string[] = [];
    for (const path of trackedSourceFiles()) {
      if (allowedInventoryFiles.has(path)) continue;
      const text = await Bun.file(join(ROOT, path)).text();
      if (
        (text.includes("__dirname") || text.includes("__filename")) &&
        nodePathGlobalLines(text, path).length > 0
      ) {
        offenders.push(path);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("a comment, a string, a property, and a local declaration are not Node path globals", () => {
    const source = [
      "// use __dirname and __filename",
      'const note = "__dirname __filename";',
      "const record = { __dirname: 1, __filename: 2 };",
      "function __dirname(): number { return record.__dirname; }",
      "const __filename = note;",
      "export const label = __filename;",
    ].join("\n");
    // The binding use on the last line is a reference, so the declaration-only
    // fixture below is the one that must stay silent.
    const silent = [
      "// __dirname",
      'const note = "__filename";',
      "const record = { __dirname: note.length };",
      "function __dirname(): number { return 0; }",
      "export const label = note;",
    ].join("\n");
    expect(nodePathGlobalLines(silent, "lib/ok.ts")).toEqual([]);
    expect(nodePathGlobalLines(source, "lib/uses.ts").length).toBeGreaterThan(
      0,
    );
    expect(
      nodePathGlobalLines(
        'import { join } from "node:path";\nexport const root = join(__dirname, "x");\n',
        "lib/bad.ts",
      ),
    ).toEqual([2]);
  });

  test("glob and hot are absent at runtime on 1.4.4", () => {
    // The docs describe a bundler/HMR transform. Bun 1.4.4 neither exposes
    // import.meta.glob at runtime nor rewrites it in Bun.build/bun build; the built call still
    // throws "import.meta.glob is not a function". The documented options
    // (Bun.ImportMetaGlobOptions: base/eager/exhaustive/import/query) are also absent from
    // bun-types 1.4.4, so there is no type to compile against yet. Pin the gap so an
    // implementation change surfaces here.
    // `glob` is not on the 1.4.4 ImportMeta type; read it as an untyped runtime property.
    expect(
      (import.meta as ImportMeta & { glob?: unknown }).glob,
    ).toBeUndefined();
    expect(import.meta.hot).toBeUndefined();
  });
});
