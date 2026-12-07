/**
 * @file tests/bun_semver_policy.test.ts
 * @description Enforces the standing `Bun.semver` policy (docs/engineering-standards.md)
 * on the pinned stable Bun runtime, complementing native `no-restricted-imports` in
 * `config/oxlintrc.json` (loaded via `bunfig.toml` `[lint].config`):
 *   1. No tracked source file outside `ALLOWED_SEMVER_FILES` (`tests/market_index.test.ts`)
 *      may import, re-export, dynamic-import, or `require()` third-party semver packages
 *      (`semver`, `semver/*`, `compare-versions`, `semver-compare`, `node-semver`).
 *   2. No manifest may declare a third-party semver package in `dependencies`,
 *      `peerDependencies`, `optionalDependencies`, or workspace `devDependencies`;
 *      only root `devDependencies.semver` is allowed for `tests/market_index.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import path from "node:path";
import * as ts from "typescript";

const ROOT = path.join(import.meta.dir, "..");

export const RESTRICTED_SEMVER_PACKAGES: ReadonlySet<string> = new Set([
  "semver",
  "compare-versions",
  "semver-compare",
  "node-semver",
]);

/**
 * Only `tests/market_index.test.ts` may load npm `semver` (to match upstream Harness
 * `includePrerelease: true` range semantics, which `Bun.semver.satisfies` does not accept).
 */
export const ALLOWED_SEMVER_FILES: ReadonlySet<string> = new Set([
  "tests/market_index.test.ts",
]);

export type SemverPolicyViolationKind =
  "static-import" | "re-export" | "dynamic-import" | "require-call";

export interface SemverPolicyViolation {
  readonly file: string;
  readonly line: number;
  readonly kind: SemverPolicyViolationKind;
  readonly specifier: string;
  readonly excerpt: string;
}

export interface SemverManifestViolation {
  readonly manifest: string;
  readonly section: string;
  readonly pkg: string;
}

export interface PackageManifestShape {
  readonly path: string;
  readonly isRoot: boolean;
  readonly dependencies?: Readonly<Record<string, string>> | undefined;
  readonly devDependencies?: Readonly<Record<string, string>> | undefined;
  readonly peerDependencies?: Readonly<Record<string, string>> | undefined;
  readonly optionalDependencies?: Readonly<Record<string, string>> | undefined;
}

function isRestrictedSpecifier(specifier: string): boolean {
  if (RESTRICTED_SEMVER_PACKAGES.has(specifier)) return true;
  return specifier.startsWith("semver/");
}

function stringLiteralValue(node: ts.Expression): string | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  return null;
}

function isRequireLikeCallee(expr: ts.LeftHandSideExpression): boolean {
  if (ts.isIdentifier(expr)) {
    return expr.text === "require" || expr.text === "req";
  }
  if (ts.isPropertyAccessExpression(expr) && expr.name.text === "require") {
    return true;
  }
  if (
    ts.isCallExpression(expr) &&
    ((ts.isIdentifier(expr.expression) &&
      expr.expression.text === "createRequire") ||
      (ts.isPropertyAccessExpression(expr.expression) &&
        expr.expression.name.text === "createRequire"))
  ) {
    return true;
  }
  return false;
}

/**
 * Walk a TypeScript/JavaScript AST and report any static import, re-export,
 * dynamic `import()`, or `require()` / `createRequire()` loading a third-party semver package.
 */
export function findThirdPartySemverUsages(
  source: string,
  filePath: string,
): SemverPolicyViolation[] {
  const kind =
    filePath.endsWith(".tsx") || filePath.endsWith(".jsx")
      ? ts.ScriptKind.TSX
      : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    true,
    kind,
  );
  const violations: SemverPolicyViolation[] = [];

  const record = (
    node: ts.Node,
    violationKind: SemverPolicyViolationKind,
    specifier: string,
  ) => {
    const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    violations.push({
      file: filePath,
      line: line + 1,
      kind: violationKind,
      specifier,
      excerpt: node.getText(sf).replace(/\s+/g, " ").slice(0, 120),
    });
  };

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const spec = stringLiteralValue(node.moduleSpecifier);
      if (spec !== null && isRestrictedSpecifier(spec)) {
        record(node, "static-import", spec);
      }
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier !== undefined
    ) {
      const spec = stringLiteralValue(node.moduleSpecifier);
      if (spec !== null && isRestrictedSpecifier(spec)) {
        record(node, "re-export", spec);
      }
    } else if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      const spec = stringLiteralValue(node.arguments[0]!);
      if (spec !== null && isRestrictedSpecifier(spec)) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          record(node, "dynamic-import", spec);
        } else if (isRequireLikeCallee(node.expression)) {
          record(node, "require-call", spec);
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return violations;
}

export function findDisallowedSemverDependencies(
  manifests: readonly PackageManifestShape[],
): SemverManifestViolation[] {
  const violations: SemverManifestViolation[] = [];
  const sections = [
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "optionalDependencies",
  ] as const;

  for (const manifest of manifests) {
    for (const section of sections) {
      const deps = manifest[section];
      if (deps === undefined) continue;
      for (const pkg of Object.keys(deps)) {
        if (!RESTRICTED_SEMVER_PACKAGES.has(pkg)) continue;
        if (
          manifest.isRoot &&
          section === "devDependencies" &&
          pkg === "semver"
        ) {
          continue;
        }
        violations.push({ manifest: manifest.path, section, pkg });
      }
    }
  }
  return violations;
}

function listTrackedCodeFiles(): string[] {
  const proc = Bun.spawnSync(
    ["git", "ls-files", "--", "*.ts", "*.tsx", "*.mts", "*.js", "*.mjs"],
    { cwd: ROOT },
  );
  if (proc.exitCode !== 0) {
    throw new Error(`git ls-files failed: ${proc.stderr.toString()}`);
  }
  return proc.stdout
    .toString()
    .split("\n")
    .filter(
      (file) =>
        file.length > 0 &&
        !file.endsWith(".d.ts") &&
        !file.startsWith("tests/fixtures/") &&
        !file.startsWith("verification/"),
    );
}

function listTrackedPackageManifests(): string[] {
  const proc = Bun.spawnSync(
    ["git", "ls-files", "--", "package.json", "packages/*/package.json"],
    { cwd: ROOT },
  );
  if (proc.exitCode !== 0) {
    throw new Error(`git ls-files failed: ${proc.stderr.toString()}`);
  }
  return proc.stdout
    .toString()
    .split("\n")
    .filter((file) => file.length > 0);
}

describe("Bun.semver standing policy", () => {
  test("findThirdPartySemverUsages catches static, re-export, dynamic, and require semver loads", () => {
    const sample = [
      'import semver from "semver";',
      'import satisfies from "semver/functions/satisfies";',
      'export { valid } from "semver";',
      'const mod = await import("compare-versions");',
      'const s = require("semver");',
      'const r = createRequire(import.meta.url)("semver");',
      'const ok = Bun.semver.satisfies("1.4.5", ">=1.4.5");',
      "const text = \"import semver from 'semver'\";",
    ].join("\n");
    const hits = findThirdPartySemverUsages(sample, "sample.ts");
    expect(hits.map((h) => [h.line, h.kind, h.specifier])).toEqual([
      [1, "static-import", "semver"],
      [2, "static-import", "semver/functions/satisfies"],
      [3, "re-export", "semver"],
      [4, "dynamic-import", "compare-versions"],
      [5, "require-call", "semver"],
      [6, "require-call", "semver"],
    ]);
  });

  test("findDisallowedSemverDependencies permits only root devDependencies.semver", () => {
    expect(
      findDisallowedSemverDependencies([
        {
          path: "package.json",
          isRoot: true,
          devDependencies: { semver: "7.7.2" },
        },
      ]),
    ).toEqual([]);
    expect(
      findDisallowedSemverDependencies([
        {
          path: "package.json",
          isRoot: true,
          dependencies: { semver: "7.7.2" },
        },
        {
          path: "packages/api/package.json",
          isRoot: false,
          devDependencies: { semver: "7.7.2" },
        },
        {
          path: "package.json",
          isRoot: true,
          devDependencies: { "compare-versions": "6.1.0" },
        },
      ]),
    ).toEqual([
      { manifest: "package.json", section: "dependencies", pkg: "semver" },
      {
        manifest: "packages/api/package.json",
        section: "devDependencies",
        pkg: "semver",
      },
      {
        manifest: "package.json",
        section: "devDependencies",
        pkg: "compare-versions",
      },
    ]);
  });

  test("only allowlisted files load third-party semver packages", async () => {
    const violations: SemverPolicyViolation[] = [];
    for (const file of listTrackedCodeFiles()) {
      if (ALLOWED_SEMVER_FILES.has(file)) continue;
      const source = await Bun.file(path.join(ROOT, file)).text();
      if (!source.includes("semver") && !source.includes("compare-versions")) {
        continue;
      }
      violations.push(...findThirdPartySemverUsages(source, file));
    }
    expect(
      violations,
      `Use native Bun.semver (Bun.semver.satisfies / Bun.semver.order) instead of third-party semver packages:\n${violations
        .map((v) => `  ${v.file}:${v.line} [${v.kind}]: ${v.excerpt}`)
        .join("\n")}`,
    ).toEqual([]);
  });

  test("allowlisted files stay live so the exemption cannot go stale", async () => {
    for (const file of ALLOWED_SEMVER_FILES) {
      const source = await Bun.file(path.join(ROOT, file)).text();
      expect(findThirdPartySemverUsages(source, file).length).toBeGreaterThan(
        0,
      );
    }
  });

  test("no manifest declares third-party semver outside root devDependencies.semver", async () => {
    const manifests: PackageManifestShape[] = [];
    for (const rel of listTrackedPackageManifests()) {
      const raw = (await Bun.file(path.join(ROOT, rel)).json()) as Omit<
        PackageManifestShape,
        "path" | "isRoot"
      >;
      manifests.push({
        path: rel,
        isRoot: rel === "package.json",
        dependencies: raw.dependencies,
        devDependencies: raw.devDependencies,
        peerDependencies: raw.peerDependencies,
        optionalDependencies: raw.optionalDependencies,
      });
    }
    expect(findDisallowedSemverDependencies(manifests)).toEqual([]);
  });
});
