import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  analyzeWorkspaceGraph,
  auditRootWorkspaceHygiene,
  classifyLinkSpecifier,
  collectOverrideCatalogRefs,
  auditWorkspaceSelfContainment,
  hasGlobMeta,
  inspectWorkspaceInstallLayout,
  inspectWorkspaces,
  lockWorkspaceDependencies,
  lockWorkspaceNames,
  lockWorkspaceVersions,
  resolveWorkspaces,
  staticWorkspaceParent,
} from "../lib/pm_policy.ts";

/** The oracle is the bun.lock that `bun install` writes for the fixture, not a hand-kept list. */
const scratch = mkdtempSync(path.join(tmpdir(), "pm-ws-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function fixture(
  name: string,
  workspaces: unknown,
  files: Record<string, object>,
): string {
  const root = path.join(scratch, name);
  const all = {
    "package.json": { name: `${name}-root`, private: true, workspaces },
    ...files,
  };
  for (const [rel, json] of Object.entries(all)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), JSON.stringify(json));
  }
  // No global bunfig: the frozen machine policy would refuse to write a lock for a new project.
  const home = path.join(scratch, `${name}-home`);
  mkdirSync(home);
  const install = Bun.spawnSync([process.execPath, "install"], {
    cwd: root,
    env: { PATH: Bun.env.PATH ?? "", HOME: home, XDG_CONFIG_HOME: home },
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(install.exitCode).toBe(0);
  return root;
}

// @bun-behavior: package-catalogs

describe("resolveWorkspaces agrees with the bun.lock Bun writes", () => {
  test("globs, ! patterns, nameless manifests and nested node_modules", async () => {
    const root = fixture("globs", ["packages/**", "!packages/**/test/**"], {
      "packages/a/package.json": { name: "a" },
      "packages/group/b/package.json": { name: "b" },
      "packages/group/test/t/package.json": { name: "excluded" },
      "packages/noname/package.json": { type: "module" },
      "packages/a/node_modules/dep/package.json": { name: "dep" },
    });
    const { expected, locked } = await lockWorkspaceNames(root);
    expect(locked).toEqual(expected);
    expect(Object.keys(expected).sort()).toEqual([
      "",
      "packages/a",
      "packages/group/b",
    ]);
    expect((await resolveWorkspaces(root)).nameless).toEqual([
      "packages/noname",
    ]);
  });

  test("a directory listed by its path survives a ! pattern", async () => {
    const root = fixture(
      "literal",
      ["packages/*/test/*", "!packages/**/test/**", "packages/a/test/kept"],
      {
        "packages/a/test/kept/package.json": { name: "kept" },
        "packages/a/test/other/package.json": { name: "other" },
      },
    );
    const { expected, locked } = await lockWorkspaceNames(root);
    expect(locked).toEqual(expected);
    expect(expected["packages/a/test/kept"]).toBe("kept");
    expect(expected["packages/a/test/other"]).toBeUndefined();
  });

  test("a workspace outside the root directory", async () => {
    const root = fixture("outside", ["packages/*", "../outside-shared"], {
      "packages/a/package.json": { name: "a" },
      "../outside-shared/package.json": { name: "shared" },
    });
    const { expected, locked } = await lockWorkspaceNames(root);
    expect(locked).toEqual(expected);
    expect(expected["../outside-shared"]).toBe("shared");
  });

  test("workspace versions, including a workspace without one", async () => {
    const root = fixture("versions", ["packages/*"], {
      "package.json": {
        name: "versions-root",
        version: "9.9.9",
        private: true,
        workspaces: ["packages/*"],
      },
      "packages/a/package.json": { name: "a", version: "1.2.3" },
      "packages/b/package.json": { name: "b" },
    });
    const { expected, locked } = await lockWorkspaceVersions(root);
    expect(locked).toEqual(expected);
    expect(expected["packages/a"]).toBe("1.2.3");
  });

  test("the object form of workspaces", async () => {
    const root = fixture(
      "object",
      { packages: ["apps/*", "packages/*"] },
      {
        "apps/web/package.json": { name: "web" },
        "packages/core/package.json": { name: "core" },
      },
    );
    const { expected, locked } = await lockWorkspaceNames(root);
    expect(locked).toEqual(expected);
    expect(Object.keys(expected)).toHaveLength(3);
  });

  test("pure zero-root-dep monorepo with stuff-a and stuff-b (workspace:*) links cleanly", async () => {
    const root = fixture("pure-monorepo", ["packages/*"], {
      "package.json": {
        name: "my-monorepo",
        private: true,
        workspaces: ["packages/*"],
      },
      "packages/stuff-a/package.json": {
        name: "stuff-a",
        version: "1.0.0",
        private: true,
        main: "./index.ts",
      },
      "packages/stuff-b/package.json": {
        name: "stuff-b",
        version: "1.0.0",
        private: true,
        dependencies: {
          "stuff-a": "workspace:*",
        },
      },
    });
    writeFileSync(
      path.join(root, "packages/stuff-a/index.ts"),
      "export const STUFF_A = 42;\n",
    );
    writeFileSync(
      path.join(root, "packages/stuff-b/index.ts"),
      'import { STUFF_A } from "stuff-a";\nexport const STUFF_B = STUFF_A + 1;\n',
    );

    const hygiene = await auditRootWorkspaceHygiene(root, {
      strictZeroRootDeps: true,
    });
    expect(hygiene.ok).toBe(true);
    expect(hygiene.externalDeps).toEqual([]);
    expect(hygiene.externalDevDeps).toEqual([]);

    const inspection = await inspectWorkspaces(root);
    expect(inspection.unregisteredDirs).toEqual([]);
    const graph = analyzeWorkspaceGraph(inspection);
    expect(graph.issues).toEqual([]);
    expect(graph.waves).toEqual([["packages/stuff-a"], ["packages/stuff-b"]]);

    const depSync = await lockWorkspaceDependencies(root);
    expect(depSync.drift).toEqual([]);

    const containment = await auditWorkspaceSelfContainment(root);
    expect(containment.undeclaredImports).toEqual([]);

    const layout = await inspectWorkspaceInstallLayout(root);
    const stuffBLinks = layout.workspaceLinks.find(
      (w) => w.dir === "packages/stuff-b",
    );
    expect(stuffBLinks?.presentLinks).toEqual(["stuff-a"]);
    expect(stuffBLinks?.missingLinks).toEqual([]);
    expect(stuffBLinks?.brokenLinks).toEqual([]);
  });

  test("workspace graph & self-containment gates catch unregistered dirs, cycles, unlinked local deps, and undeclared imports", async () => {
    const root = path.join(scratch, "negative-cases");
    mkdirSync(path.join(root, "packages/alpha"), { recursive: true });
    mkdirSync(path.join(root, "packages/beta"), { recursive: true });
    mkdirSync(path.join(root, "packages/orphan"), { recursive: true });

    writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({
        name: "bad-monorepo",
        private: false,
        workspaces: ["packages/*"],
        dependencies: { zod: "4.6.7" },
      }),
    );
    writeFileSync(
      path.join(root, "packages/alpha/package.json"),
      JSON.stringify({
        name: "alpha",
        version: "1.0.0",
        dependencies: {
          beta: "workspace:*",
          missing_ws: "workspace:*",
        },
      }),
    );
    writeFileSync(
      path.join(root, "packages/beta/package.json"),
      JSON.stringify({
        name: "beta",
        version: "1.0.0",
        dependencies: {
          alpha: "workspace:*",
        },
      }),
    );
    writeFileSync(
      path.join(root, "packages/beta/index.ts"),
      'import { z } from "zod";\nexport const schema = z.string();\n',
    );
    writeFileSync(
      path.join(root, "packages/orphan/index.ts"),
      "export const ORPHAN = true;\n",
    );

    const hygiene = await auditRootWorkspaceHygiene(root, {
      strictZeroRootDeps: true,
    });
    expect(hygiene.rootPrivate).toBe(false);
    expect(hygiene.ok).toBe(false);

    const inspection = await inspectWorkspaces(root);
    expect(inspection.unregisteredDirs).toEqual(["packages/orphan"]);

    const graph = analyzeWorkspaceGraph(inspection);
    const issueKinds = graph.issues.map((i) => i.kind);
    expect(issueKinds).toContain("missing-target");
    expect(issueKinds).toContain("cycle");
    expect(graph.cycles).toEqual([["packages/alpha", "packages/beta"]]);

    const containment = await auditWorkspaceSelfContainment(root);
    expect(containment.undeclaredImports).toEqual([
      {
        dir: "packages/beta",
        file: "packages/beta/index.ts",
        specifier: "zod",
        packageName: "zod",
      },
    ]);
  });
});

describe("catalog: references in root overrides", () => {
  /** Built without `bun install`: a missing catalog entry is an install failure, which is the point. */
  const rootFor = (
    overrides: unknown,
    catalog: unknown,
    catalogs?: unknown,
  ): string => {
    const root = mkdtempSync(path.join(scratch, "override-"));
    writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({
        name: "override-root",
        private: true,
        workspaces: {
          packages: ["packages/*"],
          catalog,
          ...(catalogs === undefined ? {} : { catalogs }),
        },
        overrides,
      }),
    );
    return root;
  };

  test("a named catalog ref without an entry is reported at its JSON path", async () => {
    const root = rootFor(
      { webpack: "catalog:build" },
      {},
      { build: { babel: "7.0.0" } },
    );
    const inspection = await inspectWorkspaces(root);
    const issues = analyzeWorkspaceGraph(inspection).issues.filter(
      (issue) => issue.kind === "missing-catalog-entry",
    );
    expect(issues).toHaveLength(1);
    expect(issues[0]!.detail).toContain("overrides.webpack");
    expect(issues[0]!.detail).toContain('catalogs["build"]');
  });

  test("a satisfied default-catalog ref produces no issue", async () => {
    const root = rootFor({ react: "catalog:" }, { react: "^19.0.0" });
    const issues = analyzeWorkspaceGraph(
      await inspectWorkspaces(root),
    ).issues.filter((issue) => issue.kind === "missing-catalog-entry");
    expect(issues).toEqual([]);
  });

  test("nested entries keep the overridden package name, not '.'", async () => {
    const root = rootFor(
      { left: { ".": "1.0.0", right: "catalog:" } },
      { right: "2.0.0" },
    );
    const refs = collectOverrideCatalogRefs(
      (await inspectWorkspaces(root)).rootOverrides,
    );
    expect(refs).toEqual([
      {
        path: "overrides.left.right",
        depName: "right",
        spec: "catalog:",
      },
    ]);
  });
});

describe("link: specifiers", () => {
  test("a bare name and a scoped name are registrations; anything else is a path", () => {
    expect(classifyLinkSpecifier("link:cool-pkg")).toEqual({
      kind: "name",
      name: "cool-pkg",
    });
    expect(classifyLinkSpecifier("link:@scope/pkg")).toEqual({
      kind: "name",
      name: "@scope/pkg",
    });
    for (const target of [
      "./vendor/design-tokens",
      "../shared",
      "vendor/design-tokens",
      "/abs/dir",
    ]) {
      expect(classifyLinkSpecifier(`link:${target}`)).toEqual({
        kind: "path",
        path: target,
      });
    }
    expect(classifyLinkSpecifier("workspace:*")).toBeNull();
    expect(classifyLinkSpecifier("link:")).toBeNull();
  });

  const rootWithLink = (create: boolean): string => {
    const root = mkdtempSync(path.join(scratch, "link-"));
    const pkgDir = path.join(root, "packages", "a");
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({
        name: "link-root",
        private: true,
        workspaces: ["packages/*"],
      }),
    );
    writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({
        name: "a",
        version: "1.0.0",
        dependencies: { "design-tokens": "link:./vendor/design-tokens" },
      }),
    );
    if (create)
      mkdirSync(path.join(pkgDir, "vendor", "design-tokens"), {
        recursive: true,
      });
    return root;
  };

  test("a link: path that does not exist is reported", async () => {
    const issues = analyzeWorkspaceGraph(
      await inspectWorkspaces(rootWithLink(false)),
    ).issues.filter((issue) => issue.kind === "missing-link-target");
    expect(issues).toHaveLength(1);
    expect(issues[0]!.detail).toContain("link:./vendor/design-tokens");
  });

  test("an existing link: directory is accepted", async () => {
    const issues = analyzeWorkspaceGraph(
      await inspectWorkspaces(rootWithLink(true)),
    ).issues.filter((issue) => issue.kind === "missing-link-target");
    expect(issues).toEqual([]);
  });
});

describe("workspace extglob patterns", () => {
  test("packages/!(internal) excludes internal from the unregistered scan", async () => {
    const root = path.join(scratch, "extglob-workspaces");
    for (const dir of [
      "packages/kept",
      "packages/internal",
      "packages/missing",
    ]) {
      mkdirSync(path.join(root, dir), { recursive: true });
    }
    writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({
        name: "extglob-root",
        private: true,
        workspaces: ["packages/!(internal)"],
      }),
    );
    writeFileSync(
      path.join(root, "packages/kept/package.json"),
      JSON.stringify({ name: "kept" }),
    );
    writeFileSync(path.join(root, "packages/kept/index.ts"), "export {};\n");
    writeFileSync(
      path.join(root, "packages/internal/index.ts"),
      "export {};\n",
    );
    writeFileSync(path.join(root, "packages/missing/index.ts"), "export {};\n");

    const inspection = await inspectWorkspaces(root);
    expect(inspection.unregisteredDirs).toEqual(["packages/missing"]);
    expect(
      Object.keys((await resolveWorkspaces(root)).workspaces).sort(),
    ).toEqual(["", "packages/kept"]);
  });

  test("staticWorkspaceParent preserves route group and detects extglob parents", () => {
    expect(staticWorkspaceParent("app/(marketing)/*")).toBe("app/(marketing)");
    expect(staticWorkspaceParent("packages/!(internal)")).toBe("packages");
    expect(staticWorkspaceParent("app/(marketing)")).toBeNull();
    expect(staticWorkspaceParent("!(internal)/*")).toBeNull();
    expect(hasGlobMeta("app/(marketing)/page.tsx")).toBe(false);
    expect(hasGlobMeta("!(x)")).toBe(true);
  });
});
