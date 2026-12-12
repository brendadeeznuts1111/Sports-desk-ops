import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import * as ts from "typescript";

/**
 * GitHub Actions workflows through `Bun.YAML` (YAML 1.2).
 *
 * Release note: yes/no/on/off are strings, so a workflow's `on:` key parses as
 * the string "on" instead of YAML 1.1's boolean `true`. This test runs that rule
 * over the real workflow files, and doubles as a syntax guard for edits that
 * never reach a runner.
 */

async function workflowFiles(): Promise<string[]> {
  const listed = Bun.spawnSync(
    ["git", "ls-files", ".github/workflows/*.yml", ".github/workflows/*.yaml"],
    { stdout: "pipe", stderr: "pipe" },
  );
  expect(listed.exitCode).toBe(0);
  return listed.stdout
    .toString()
    .split("\n")
    .map((line) => line.trim())
    .filter((file) => file !== "");
}

describe("GitHub Actions YAML under YAML 1.2", () => {
  test("every workflow parses and keeps `on` as a string key", async () => {
    const files = await workflowFiles();
    expect(files.length).toBeGreaterThan(0);

    for (const file of files) {
      const doc = Bun.YAML.parse(
        await Bun.file(resolve(process.cwd(), file)).text(),
      );
      expect(Array.isArray(doc)).toBe(false);
      const workflow = doc as Record<string, unknown>;

      // YAML 1.2 keeps `on` a string; 1.1 would coerce the key to boolean true.
      expect(Object.keys(workflow)).toContain("on");
      expect(workflow).not.toHaveProperty("true");
      expect(["string", "object"]).toContain(typeof workflow["on"]);

      expect(typeof workflow["jobs"]).toBe("object");
      expect(workflow["jobs"]).not.toBeNull();
    }
  });

  test("the pull-request job runs the two main-only gates", async () => {
    // 2026-11-14: #188 (innerHTML sink) and #189 (bundled VPS tree) merged green
    // in verify-changed, then failed on main, because those gates only ran there.
    const doc = Bun.YAML.parse(
      await Bun.file(resolve(process.cwd(), ".github/workflows/ci.yml")).text(),
    ) as {
      jobs?: Record<string, { steps?: Array<{ run?: string }> }>;
    };
    const job = doc.jobs?.["verify-changed"];
    expect(job).toBeDefined();

    const runs = (job?.steps ?? []).map((step) => step.run ?? "").join("\n");
    expect(runs).toContain("bin/check-innerhtml.ts");
    expect(runs).toContain("tests/dashboard_credentials.test.ts");
    expect(runs).toContain("bun run artifacts:lock");
    expect(runs).toContain("bun run check:route-surface");
    expect(runs).toContain("bun run check:secrets");
    expect(runs).toContain("bun run audit:secrets");
    expect(runs).toContain("bun run audit:ops");
    expect(runs).toContain("bun bin/check-fetch-init.ts");
    expect(runs).toContain("bun test tests/silent_catch_policy.test.ts");
    expect(runs).toContain("bun run verify:manager-oracle-slices");
    expect(runs).toContain("bun run gen:tokens:gate");
    expect(runs).toContain("bun run test:docs");
    expect(runs).toContain("bun run test:repo-policies");
    expect(runs).toContain("bun run test:colocated");

    const verifyRuns = (doc.jobs?.["verify"]?.steps ?? [])
      .map((step) => step.run ?? "")
      .join("\n");
    expect(verifyRuns).toContain("bun test tests/silent_catch_policy.test.ts");
    expect(verifyRuns).toContain("bun run test:colocated");
  });
});

test("dev pushes run changed verification against a valid main baseline", async () => {
  const doc: unknown = Bun.YAML.parse(
    await Bun.file(".github/workflows/ci.yml").text(),
  );
  expect(doc).toMatchObject({ on: { push: { branches: ["main", "dev"] } } });
  const text = await Bun.file(".github/workflows/ci.yml").text();
  const changed = text.slice(
    text.indexOf("  verify-changed:"),
    text.indexOf("  lint-native:"),
  );
  expect(changed).toContain("github.event_name == 'pull_request'");
  expect(changed).toContain("github.ref == 'refs/heads/dev'");
  expect(changed).not.toContain("${{ github.base_ref }}");
  expect(changed).toContain("CI_BASE_BRANCH: ${{ github.base_ref || 'main' }}");
  expect(changed).toContain('--changed="origin/${CI_BASE_BRANCH}"');
  expect(changed).not.toContain('--changed="origin/${GITHUB_BASE_REF}"');
  expect(text).toContain(
    "if: github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'",
  );

  const parsed = doc as {
    jobs?: Record<string, { if?: string; steps?: Array<{ run?: string }> }>;
  };
  const verifyRuns = (parsed.jobs?.["verify"]?.steps ?? [])
    .map((s) => s.run ?? "")
    .join("\n");
  expect(verifyRuns).not.toContain("pin:cdn");
  const cdnJob = parsed.jobs?.["cdn-pin-drift"];
  expect(cdnJob).toBeDefined();
  expect(cdnJob?.if).toBe(
    "github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'",
  );
  const cdnRuns = (cdnJob?.steps ?? []).map((s) => s.run ?? "").join("\n");
  expect(cdnRuns).toContain("bun run pin:cdn");
});

const RELEASE_BEHAVIOR_MODULE = "lib/bun_release_behaviors.ts";

function repoPolicyTestFiles(script: string): string[] {
  return script
    .split(/\s+/)
    .filter((token) => token.startsWith("tests/") && token.endsWith(".ts"));
}

function importsReleaseBehaviors(source: string, fileName: string): boolean {
  const sourceFile = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      node.moduleSpecifier.text.endsWith(RELEASE_BEHAVIOR_MODULE)
    ) {
      found = true;
      return;
    }
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] !== undefined &&
      ts.isStringLiteral(node.arguments[0]) &&
      node.arguments[0].text.endsWith(RELEASE_BEHAVIOR_MODULE)
    ) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

test("test:repo-policies lists every on-disk policy test and behavior-tag reader", async () => {
  const pkg = (await Bun.file("package.json").json()) as {
    scripts?: Record<string, string>;
  };
  const script = pkg.scripts?.["test:repo-policies"];
  expect(script).toBeString();
  const listed = repoPolicyTestFiles(script ?? "");
  const listedSet = new Set(listed);

  const policyFiles = [
    ...new Bun.Glob("tests/*_policy.test.ts").scanSync({
      cwd: process.cwd(),
      onlyFiles: true,
    }),
  ].sort();
  expect(policyFiles.length).toBeGreaterThan(0);
  expect(policyFiles.filter((file) => !listedSet.has(file))).toEqual([]);

  const behaviorReaders: string[] = [];
  for (const file of new Bun.Glob("tests/**/*.test.{ts,tsx}").scanSync({
    cwd: process.cwd(),
    onlyFiles: true,
  })) {
    if (importsReleaseBehaviors(await Bun.file(file).text(), file)) {
      behaviorReaders.push(file);
    }
  }
  behaviorReaders.sort();
  expect(behaviorReaders).toContain("tests/bun_release_behaviors.test.ts");
  expect(behaviorReaders).toContain("tests/bun_upstream_reference.test.ts");
  expect(behaviorReaders.filter((file) => !listedSet.has(file))).toEqual([]);

  for (const file of listed) {
    expect(await Bun.file(file).exists(), file).toBe(true);
  }
});
