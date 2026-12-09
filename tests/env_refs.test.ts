import { describe, expect, test } from "bun:test";
import path from "node:path";

import {
  extractEnvRefs,
  isEnvRefCandidate,
  listEnvRefFiles,
  type EnvRefForm,
} from "../lib/env_refs.ts";
import {
  EnvRefUnregisteredError,
  buildEnvRefReport,
  isCredentialLike,
} from "../lib/env_ref_report.ts";
import { loadCredentialRegistry } from "../lib/credential_registry.ts";

const FIXTURES = path.resolve(
  import.meta.dir,
  "..",
  "scripts",
  "fixtures",
  "env-refs",
);

async function fixtureRefs(file: string) {
  return extractEnvRefs(file, await Bun.file(path.join(FIXTURES, file)).text());
}

function names(
  refs: readonly { name: string; form: EnvRefForm }[],
  form: EnvRefForm,
) {
  return refs
    .filter((r) => r.form === form)
    .map((r) => r.name)
    .sort();
}

describe("env reference extraction forms", () => {
  test("process.env, Bun.env and import.meta.env dot and bracket reads", async () => {
    const refs = await fixtureRefs("sample.ts");
    expect(names(refs, "process-env")).toEqual([
      "FIXTURE_PROCESS_BRACKET_KEY",
      "FIXTURE_PROCESS_TOKEN",
    ]);
    expect(names(refs, "bun-env")).toEqual(["FIXTURE_BUN_SECRET"]);
    expect(names(refs, "import-meta-env")).toEqual([
      "FIXTURE_META_BRACKET_KEY",
      "FIXTURE_META_TOKEN",
    ]);
  });

  test("destructuring from an env object", async () => {
    const refs = await fixtureRefs("sample.ts");
    expect(names(refs, "destructure")).toEqual([
      "FIXTURE_DESTRUCTURED_TOKEN",
      "FIXTURE_RENAMED_KEY",
    ]);
  });

  test("bracket reads on a bare env parameter", async () => {
    const refs = await fixtureRefs("sample.ts");
    expect(names(refs, "env-param")).toEqual(["FIXTURE_PARAM_PASSWORD"]);
  });

  test("Bun.secrets and SecretsService calls capture name and service", async () => {
    const refs = await fixtureRefs("sample.ts");
    const secrets = refs.filter((r) => r.form === "bun-secrets");
    expect(secrets.map((r) => r.name).sort()).toEqual([
      "FIXTURE_SECRET_NAME",
      "FIXTURE_SERVICE_CLASS_TOKEN",
    ]);
    expect(secrets.find((r) => r.name === "FIXTURE_SECRET_NAME")?.service).toBe(
      "fixture.service",
    );
  });

  test("workflow secrets and env expressions", async () => {
    const refs = await fixtureRefs("workflow.yml");
    expect(names(refs, "workflow-secrets")).toEqual([
      "FIXTURE_WORKFLOW_SECRET",
    ]);
    expect(names(refs, "workflow-env")).toEqual(["FIXTURE_WORKFLOW_ENV"]);
  });

  test(".env.example keys and op:// references, names only", async () => {
    const refs = await fixtureRefs(".env.example");
    expect(names(refs, "env-example")).toEqual([
      "FIXTURE_ENV_FILE_TOKEN",
      "FIXTURE_OP_PASSWORD",
    ]);
    expect(names(refs, "op-ref")).toEqual([
      "op://FixtureVault/FixtureItem/fixture_field",
    ]);
  });
});

describe("env reference file selection", () => {
  test("Bun.Glob lists fixtures; skipped directories and files are excluded", async () => {
    const files = await listEnvRefFiles(FIXTURES);
    expect(files).toEqual([".env.example", "sample.ts", "workflow.yml"]);
    expect(await listEnvRefFiles(FIXTURES, "**/*.yml")).toEqual([
      "workflow.yml",
    ]);
    for (const skipped of [
      "node_modules/a.ts",
      "pkg/dist/a.ts",
      "build/a.js",
      "bun.lock",
      "config/desk-credential-registry.json",
      "docs/agent-index.json",
    ]) {
      expect(isEnvRefCandidate(skipped)).toBe(false);
    }
    for (const kept of [
      "lib/a.ts",
      ".env.example",
      ".env.op.example",
      "a.yaml",
    ]) {
      expect(isEnvRefCandidate(kept)).toBe(true);
    }
  });
});

describe("env reference report groups", () => {
  test("credential-like suffixes", () => {
    for (const name of [
      "X_TOKEN",
      "X_KEY",
      "X_SECRET",
      "X_PASSWORD",
      "X_COOKIE",
      "X_JWT",
      "X_PASS",
    ]) {
      expect(isCredentialLike(name)).toBe(true);
    }
    for (const name of ["PORT", "X_ID", "NODE_ENV"]) {
      expect(isCredentialLike(name)).toBe(false);
    }
  });

  test("groups are sorted and test-only names do not enter group (a)", async () => {
    const registry = await loadCredentialRegistry();
    const refs = [
      {
        name: "ZZ_UNREGISTERED_TOKEN",
        form: "bun-env" as const,
        file: "lib/z.ts",
        line: 1,
      },
      {
        name: "AA_UNREGISTERED_SECRET",
        form: "bun-env" as const,
        file: "lib/a.ts",
        line: 2,
      },
      {
        name: "TEST_ONLY_TOKEN",
        form: "bun-env" as const,
        file: "tests/a.test.ts",
        line: 3,
      },
      {
        name: "FIXTURE_KEY",
        form: "bun-secrets" as const,
        file: "lib/s.ts",
        line: 4,
        service: "undeclared.service",
      },
    ];
    const report = buildEnvRefReport({
      root: ".",
      repo: "bw496915-cmyk/Sports-desk-ops",
      refs,
      filesScanned: 3,
      registry,
      all: true,
    });
    expect(report.unregisteredCredentialLike.map((u) => u.name)).toEqual([
      "AA_UNREGISTERED_SECRET",
      "FIXTURE_KEY",
      "ZZ_UNREGISTERED_TOKEN",
    ]);
    expect(
      report.testOnlyUnregisteredCredentialLike.map((u) => u.name),
    ).toEqual(["TEST_ONLY_TOKEN"]);
    expect(report.undeclaredSecretsServices.map((s) => s.service)).toEqual([
      "undeclared.service",
    ]);
    const error = new EnvRefUnregisteredError(["AA_UNREGISTERED_SECRET"]);
    expect(error.name).toBe("EnvRefUnregisteredError");
  });

  test("the checked-in tree has no group (a) findings", async () => {
    const registry = await loadCredentialRegistry();
    const root = path.resolve(import.meta.dir, "..");
    const { scanEnvRefs } = await import("../lib/env_refs.ts");
    const refs = await scanEnvRefs(root);
    const { NON_SECRET_ALLOWLIST } = await import("../lib/secret_manifest.ts");
    const report = buildEnvRefReport({
      root,
      repo: "bw496915-cmyk/Sports-desk-ops",
      refs,
      filesScanned: 0,
      registry,
      all: false,
      nonSecretAllowlist: NON_SECRET_ALLOWLIST,
    });
    expect(report.unregisteredCredentialLike.map((u) => u.name)).toEqual([]);
  });
});

describe("check:env-refs CLI", () => {
  const ROOT = path.resolve(import.meta.dir, "..");

  async function runCli(args: readonly string[]) {
    const proc = Bun.spawn(
      [process.execPath, "run", "scripts/check_env_refs.ts", ...args],
      { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, exitCode };
  }

  test("exits 0 on the checked-in tree and prints the three groups", async () => {
    const { stdout, exitCode } = await runCli([]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain(
      "(a) credential-like names missing from the registry (0)",
    );
    expect(stdout).toContain("(b) registry names for");
    expect(stdout).toContain("(c) Bun.secrets services not declared as stores");
  });

  test("--json returns sorted groups", async () => {
    const { stdout, exitCode } = await runCli([
      "--json",
      "--root",
      "scripts/fixtures/env-refs",
    ]);
    expect(exitCode).toBe(1);
    const report = JSON.parse(stdout) as {
      unregisteredCredentialLike: { name: string }[];
    };
    const found = report.unregisteredCredentialLike.map((u) => u.name);
    expect(found).toEqual([...found].sort());
    expect(found).toContain("FIXTURE_PROCESS_TOKEN");
  });
});
