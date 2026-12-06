import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { hasGlobMeta } from "../lib/pm_policy.ts";
import {
  checkWorkspacePacks,
  isPackedFileAllowed,
  isPublishableManifest,
  parseBunPackDryRunFiles,
  WORKSPACE_PACK_DIRS,
} from "../scripts/check_workspace_packs.ts";
import { buildWorkspaceRunPlan } from "../scripts/dx_workspaces.ts";

const ROOT = path.resolve(import.meta.dir, "..");

function exportTargets(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") {
    if (value.startsWith("./")) out.push(value.slice(2));
  } else if (Array.isArray(value)) {
    for (const item of value) exportTargets(item, out);
  } else if (value !== null && typeof value === "object") {
    for (const item of Object.values(value)) exportTargets(item, out);
  }
  return out;
}

async function sourceAssets(packageDir: string): Promise<string[]> {
  const sourceRoot = path.join(ROOT, packageDir, "src");
  const files: string[] = [];
  for await (const rel of new Bun.Glob("**/*").scan({
    cwd: sourceRoot,
    onlyFiles: true,
    dot: true,
  })) {
    if (/\.(test|spec)\.[^/]+$/.test(rel)) continue;
    files.push(`src/${rel.replaceAll("\\", "/")}`);
  }
  return files.sort();
}

describe("publish opt-in", () => {
  test("private is the default and never publishable", () => {
    expect(isPublishableManifest({ private: true })).toBe(false);
    expect(isPublishableManifest({})).toBe(false);
  });

  test("public access to an https registry opts in", () => {
    expect(
      isPublishableManifest({
        publishConfig: {
          access: "public",
          registry: "https://registry.npmjs.org/",
        },
      }),
    ).toBe(true);
  });

  test("loopback, http, or missing access does not opt in", () => {
    expect(
      isPublishableManifest({
        publishConfig: {
          access: "public",
          registry: "http://127.0.0.1:50851/",
        },
      }),
    ).toBe(false);
    expect(
      isPublishableManifest({
        publishConfig: {
          access: "restricted",
          registry: "https://registry.npmjs.org/",
        },
      }),
    ).toBe(false);
  });
});

describe("pack allowlist", () => {
  test("auto-included files always pass", () => {
    for (const file of [
      "package.json",
      "README.md",
      "LICENSE",
      "CHANGELOG.md",
    ]) {
      expect(isPackedFileAllowed(file, ["src"])).toBe(true);
    }
  });

  test("extglob includes stay includes; leading ! still excludes", () => {
    expect(isPackedFileAllowed("src/a.ts", ["**/!(*.test).ts"])).toBe(true);
    expect(isPackedFileAllowed("src/a.test.ts", ["**/!(*.test).ts"])).toBe(
      false,
    );
    expect(isPackedFileAllowed("src/nested/a.ts", ["!src/nested/**"])).toBe(
      false,
    );
  });

  test("entries match as an exact file or a directory prefix", () => {
    expect(isPackedFileAllowed("src/index.ts", ["src"])).toBe(true);
    expect(isPackedFileAllowed("dist/index.js", ["src", "dist"])).toBe(true);
    expect(isPackedFileAllowed("src/nested/x.ts", ["src"])).toBe(true);
    expect(isPackedFileAllowed("docs/x.md", ["src"])).toBe(false);
    expect(isPackedFileAllowed("src/index.ts", [])).toBe(false);
  });

  test("glob entries follow the measured pack semantics", () => {
    // "src/**/*.ts" also matches the top-level file (zero directories).
    expect(isPackedFileAllowed("src/a.ts", ["src/**/*.ts"])).toBe(true);
    expect(isPackedFileAllowed("src/nested/b.ts", ["src/**/*.ts"])).toBe(true);
    expect(isPackedFileAllowed("src/c.md", ["src/**/*.ts"])).toBe(false);
    // "src/*.ts" does not cross the slash.
    expect(isPackedFileAllowed("src/a.ts", ["src/*.ts"])).toBe(true);
    expect(isPackedFileAllowed("src/nested/b.ts", ["src/*.ts"])).toBe(false);
    // "**/*.ts" matches a root-level file.
    expect(isPackedFileAllowed("a.ts", ["**/*.ts"])).toBe(true);
  });

  test("bare parens are literal", () => {
    expect(hasGlobMeta("app/(marketing)/page.tsx")).toBe(false);
    expect(hasGlobMeta("@scope/pkg")).toBe(false);
    expect(
      isPackedFileAllowed("app/(marketing)/page.tsx", ["app/(marketing)"]),
    ).toBe(true);
    expect(
      isPackedFileAllowed("app/(marketing)/page.tsx", [
        "app",
        "!app/(marketing)",
      ]),
    ).toBe(false);
  });

  test("extglob parens are glob", () => {
    expect(hasGlobMeta("!(x)")).toBe(true);
    expect(hasGlobMeta("!(x).min")).toBe(true);
    expect(hasGlobMeta("@(ui|api)")).toBe(true);
    expect(hasGlobMeta("+(a)")).toBe(true);
    expect(hasGlobMeta("app/(marketing)/*")).toBe(true);
  });

  test("negation stripped, extglob negation kept", () => {
    expect(hasGlobMeta("!*.min")).toBe(true);
    expect(hasGlobMeta("!(x)")).toBe(true);
  });

  test("negated entries exclude", () => {
    expect(
      isPackedFileAllowed("src/nested/b.ts", ["src", "!src/nested/**"]),
    ).toBe(false);
    expect(isPackedFileAllowed("src/a.ts", ["src", "!src/nested/**"])).toBe(
      true,
    );
  });
});

describe("workspace pack boundaries", () => {
  test("parses bun pm pack --dry-run file listing", () => {
    const sample = [
      "bun pack v1.4.4-canary.1",
      "",
      "packed 0.75KB package.json",
      "packed 1.00KB src/features.ts",
      "packed 253B src/index.ts",
      "",
      "Total files: 3",
    ].join("\n");

    expect(parseBunPackDryRunFiles(sample)).toEqual([
      "package.json",
      "src/features.ts",
      "src/index.ts",
    ]);
  });

  test("all @sportsdesk-ops workspace packages pass pack --dry-run and browser isolation checks", async () => {
    const report = await checkWorkspacePacks(ROOT);
    expect(report.entries.map((e) => e.dir)).toEqual([...WORKSPACE_PACK_DIRS]);
    expect(report.entries.flatMap((e) => e.issues)).toEqual([]);
    expect(report.ok).toBe(true);
    for (const entry of report.entries) {
      expect(entry.issues).toEqual([]);
      expect(entry.packedFiles).toContain("package.json");
      expect(entry.packedFiles).toContain("src/index.ts");
    }
  });

  test("files globs preserve every non-test source asset", async () => {
    const report = await checkWorkspacePacks(ROOT);
    for (const entry of report.entries) {
      for (const file of await sourceAssets(entry.dir)) {
        expect(entry.packedFiles, `${entry.dir} dropped ${file}`).toContain(
          file,
        );
      }
      for (const file of entry.packedFiles) {
        expect(file).not.toMatch(/\.(test|spec)\.[^/]+$/);
      }
    }
  });

  test.skipIf(process.platform === "win32")(
    "actual tarballs contain the same preserved assets and no tests",
    async () => {
      const report = await checkWorkspacePacks(ROOT);
      for (const entry of report.entries) {
        const destination = mkdtempSync(path.join(tmpdir(), "pack-tarball-"));
        try {
          const pack = Bun.spawnSync(
            [
              process.execPath,
              "pm",
              "pack",
              "--ignore-scripts",
              "--destination",
              destination,
            ],
            {
              cwd: path.join(ROOT, entry.dir),
              stdout: "pipe",
              stderr: "pipe",
            },
          );
          expect(pack.exitCode, pack.stderr.toString()).toBe(0);
          const tarball = readdirSync(destination).find((name) =>
            name.endsWith(".tgz"),
          );
          expect(tarball).toBeDefined();
          const listing = Bun.spawnSync(
            ["tar", "-tzf", path.join(destination, tarball!)],
            { stdout: "pipe", stderr: "pipe" },
          );
          expect(listing.exitCode).toBe(0);
          const packed = new Set(
            listing.stdout
              .toString()
              .split("\n")
              .map((line) => line.trim())
              .filter(
                (line) => line.startsWith("package/") && !line.endsWith("/"),
              )
              .map((line) => line.slice("package/".length)),
          );
          for (const file of await sourceAssets(entry.dir)) {
            expect(packed, `${entry.dir} tarball dropped ${file}`).toContain(
              file,
            );
          }
          for (const file of packed) {
            expect(file).not.toMatch(/\.(test|spec)\.[^/]+$/);
          }
          expect(packed).toContain("package.json");
          const manifest = (await Bun.file(
            path.join(ROOT, entry.dir, "package.json"),
          ).json()) as { exports?: unknown };
          for (const target of exportTargets(manifest.exports)) {
            expect(packed, `${entry.dir} export missing ${target}`).toContain(
              target,
            );
          }
        } finally {
          rmSync(destination, { recursive: true, force: true });
        }
      }
    },
  );

  test("all @sportsdesk-ops workspace packages expose typecheck, lint, test scripts and resolve topological waves", async () => {
    for (const dir of WORKSPACE_PACK_DIRS) {
      const manifest = (await Bun.file(
        path.join(ROOT, dir, "package.json"),
      ).json()) as {
        scripts?: Record<string, string>;
      };
      expect(typeof manifest.scripts?.typecheck).toBe("string");
      expect(typeof manifest.scripts?.lint).toBe("string");
      expect(typeof manifest.scripts?.test).toBe("string");
      if (dir === "packages/ui") {
        expect(typeof manifest.scripts?.build).toBe("string");
      }
    }

    for (const script of ["typecheck", "lint", "test"] as const) {
      const plan = await buildWorkspaceRunPlan(ROOT, script, {
        filters: ["@sportsdesk-ops/*", "!@sportsdesk-ops/nsh-desk"],
        topological: true,
      });
      expect(plan.matchedWorkspaces.length).toBe(WORKSPACE_PACK_DIRS.length);
      expect(plan.matchedWorkspaces.every((w) => w.hasScript)).toBe(true);
      expect(plan.waves[0]).toEqual(["packages/contracts"]);
      expect(plan.waves[1]).toContain("packages/backend");
      expect(plan.waves[1]).toContain("packages/ui");
      expect(plan.waves[2]).toEqual(["packages/api"]);
    }
  });
});
