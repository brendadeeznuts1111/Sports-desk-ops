import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { TOML } from "bun";

import {
  MAX_MANIFEST_BYTES,
  syncTestTimings,
} from "../scripts/sync_test_timings.ts";

function makeRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "test-timings-sync-"));
  mkdirSync(join(dir, "tests", "unit"), { recursive: true });
  mkdirSync(join(dir, "config"), { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, "tests", "unit", name), content, "utf8");
  }
  return dir;
}

function readToml(dir: string): {
  version: number;
  files: Record<string, number>;
} {
  const parsed = TOML.parse(
    readFileSync(join(dir, "config/test-timings.toml"), "utf8"),
  ) as {
    version: number;
    files: Record<string, unknown>;
  };
  // Canonical TOML stores Temporal.Instant literals; normalize to ms here so
  // assertions stay in the JSON companion's units.
  const files: Record<string, number> = {};
  for (const [key, value] of Object.entries(parsed.files))
    files[key] =
      typeof value === "number"
        ? value
        : (value as { epochMilliseconds: number }).epochMilliseconds;
  return { version: parsed.version, files };
}

function readJson(dir: string): {
  version: number;
  files: Record<string, number>;
} {
  return JSON.parse(
    readFileSync(join(dir, "config/test-timings.json"), "utf8"),
  ) as {
    version: number;
    files: Record<string, number>;
  };
}

function writeToml(
  dir: string,
  files: Record<string, unknown>,
  version = 1,
): void {
  writeFileSync(
    join(dir, "config/test-timings.toml"),
    TOML.stringify({ version, files }) ?? "",
    "utf8",
  );
}

function writeJson(
  dir: string,
  files: Record<string, unknown>,
  version = 1,
): void {
  writeFileSync(
    join(dir, "config/test-timings.json"),
    `${JSON.stringify({ version, files }, null, 2)}\n`,
    "utf8",
  );
}

describe("sync_test_timings (TOML canonical + generated JSON companion)", () => {
  test("migrates a legacy JSON-only manifest to canonical TOML, preserving order", () => {
    const dir = makeRepo({
      "alpha.test.ts": "export {};\n",
      "beta.test.ts": "export {};\n",
    });
    try {
      writeJson(dir, {
        "tests/unit/beta.test.ts": 9000,
        "tests/unit/alpha.test.ts": 100,
      });
      const before = readFileSync(
        join(dir, "config/test-timings.json"),
        "utf8",
      );

      const written = syncTestTimings(dir);
      expect(written.changed).toBe(true);
      expect(readToml(dir).files).toEqual({
        "tests/unit/beta.test.ts": 9000,
        "tests/unit/alpha.test.ts": 100,
      });
      expect(Object.keys(readToml(dir).files)).toEqual([
        "tests/unit/beta.test.ts",
        "tests/unit/alpha.test.ts",
      ]);
      expect(readFileSync(join(dir, "config/test-timings.json"), "utf8")).toBe(
        before,
      );
      expect(syncTestTimings(dir, { checkOnly: true }).ok).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("canonical TOML regenerates a missing or stale JSON companion", () => {
    const dir = makeRepo({ "alpha.test.ts": "export {};\n" });
    try {
      writeToml(dir, { "tests/unit/alpha.test.ts": 4242 });
      expect(existsSync(join(dir, "config/test-timings.json"))).toBe(false);

      syncTestTimings(dir);
      expect(readJson(dir)).toEqual(readToml(dir));

      writeJson(dir, { "tests/unit/alpha.test.ts": 999 });
      const checked = syncTestTimings(dir, { checkOnly: true });
      expect(checked.ok).toBe(false);
      syncTestTimings(dir);
      expect(readJson(dir).files["tests/unit/alpha.test.ts"]).toBe(4242);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("prunes stale entries, drops invalid durations, and normalizes version to 1", () => {
    const dir = makeRepo({
      "alpha.test.ts": "export {};\n",
      "beta.test.ts": "export {};\n",
    });
    try {
      writeToml(
        dir,
        {
          "tests/unit/alpha.test.ts": 500,
          "tests/unit/beta.test.ts": "slow",
          "tests/unit/removed.test.ts": 50,
        },
        2,
      );

      const written = syncTestTimings(dir);
      expect(written.repairedFormat).toBe(true);
      expect(written.invalidEntries).toEqual(["tests/unit/beta.test.ts"]);
      expect(written.removed).toEqual(["tests/unit/removed.test.ts"]);
      expect(readToml(dir)).toEqual({
        version: 1,
        files: { "tests/unit/alpha.test.ts": 500 },
      });
      expect(readJson(dir).version).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("source json imports measured durations back into canonical TOML", () => {
    const dir = makeRepo({ "alpha.test.ts": "export {};\n" });
    try {
      writeToml(dir, { "tests/unit/alpha.test.ts": 100 });
      // Simulate `bun test --update-timings` rewriting only the JSON companion.
      writeJson(dir, { "tests/unit/alpha.test.ts": 777 });

      syncTestTimings(dir, { source: "json" });
      expect(readToml(dir).files["tests/unit/alpha.test.ts"]).toBe(777);
      expect(readJson(dir).files["tests/unit/alpha.test.ts"]).toBe(777);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("salvages entries from conflict-marked TOML", () => {
    const dir = makeRepo({ "alpha.test.ts": "export {};\n" });
    try {
      writeFileSync(
        join(dir, "config/test-timings.toml"),
        [
          "version = 1",
          "",
          "[files]",
          "<<<<<<< HEAD",
          '"tests/unit/alpha.test.ts" = 111',
          "=======",
          '"tests/unit/alpha.test.ts" = 222',
          ">>>>>>> branch",
          "",
        ].join("\n"),
        "utf8",
      );

      const written = syncTestTimings(dir);
      expect(written.repairedConflict).toBe(true);
      expect(readToml(dir).files["tests/unit/alpha.test.ts"]).toBe(222);
      expect(syncTestTimings(dir, { checkOnly: true }).ok).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("CLI rejects unknown and malformed flags instead of silently writing", () => {
    const dir = makeRepo({ "alpha.test.ts": "export {};\n" });
    try {
      writeJson(dir, { "tests/unit/alpha.test.ts": 100 });
      const script = join(
        import.meta.dir,
        "..",
        "scripts",
        "sync_test_timings.ts",
      );
      for (const args of [
        ["--chek"],
        ["--from-json=x"],
        ["--check=true"],
        ["positional"],
      ]) {
        const result = Bun.spawnSync([process.execPath, script, ...args], {
          cwd: dir,
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(result.exitCode).toBe(1);
        expect(result.stderr.toString()).toContain("Usage:");
        // A typo'd --check must never fall through to a write.
        expect(existsSync(join(dir, "config/test-timings.toml"))).toBe(false);
      }
      const drift = Bun.spawnSync([process.execPath, script, "--check"], {
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(drift.exitCode).toBe(1);
      expect(existsSync(join(dir, "config/test-timings.toml"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects poisoned keys and implausible durations from untrusted manifests", () => {
    const dir = makeRepo({ "alpha.test.ts": "export {};\n" });
    try {
      writeToml(
        dir,
        Object.fromEntries([
          ["tests/unit/alpha.test.ts", 500],
          ["__proto__", 123],
          ["evil.txt", 5],
          ["tests/unit/beta.test.ts", 999_999_999],
          ["not-a-test.txt", 10],
        ]) as Record<string, unknown>,
      );

      const written = syncTestTimings(dir);
      expect(readToml(dir).files).toEqual({ "tests/unit/alpha.test.ts": 500 });
      expect(written.invalidEntries).toHaveLength(4);
      expect(written.invalidEntries).toEqual(
        expect.arrayContaining([
          "__proto__",
          "evil.txt",
          "tests/unit/beta.test.ts",
          "not-a-test.txt",
        ]),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("refuses oversize manifests instead of ingesting them", () => {
    const dir = makeRepo({ "alpha.test.ts": "export {};\n" });
    try {
      writeFileSync(
        join(dir, "config/test-timings.toml"),
        "#".repeat(MAX_MANIFEST_BYTES + 1),
        "utf8",
      );
      expect(() => syncTestTimings(dir)).toThrow(/too large/);
      expect(existsSync(join(dir, "config/test-timings.json"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("canonical TOML stores durations as Temporal.Instant literals; JSON stays ms", () => {
    const dir = makeRepo({ "alpha.test.ts": "export {};\n" });
    try {
      // Conflict-marked TOML with Instant literals salvages to the max ms.
      writeFileSync(
        join(dir, "config/test-timings.toml"),
        [
          "version = 1",
          "",
          "[files]",
          "<<<<<<< HEAD",
          '"tests/unit/alpha.test.ts" = 1970-01-01T00:00:01.111Z',
          "=======",
          '"tests/unit/alpha.test.ts" = 1970-01-01T00:00:02.222Z',
          ">>>>>>> branch",
          "",
        ].join("\n"),
        "utf8",
      );

      const written = syncTestTimings(dir);
      expect(written.repairedConflict).toBe(true);
      expect(readJson(dir).files["tests/unit/alpha.test.ts"]).toBe(2222);

      const raw = readFileSync(join(dir, "config/test-timings.toml"), "utf8");
      expect(raw).toContain("1970-01-01T00:00:02.222Z");
      const parsed = TOML.parse(raw) as { files: Record<string, unknown> };
      expect(
        parsed.files["tests/unit/alpha.test.ts"] instanceof Temporal.Instant,
      ).toBe(true);
      expect(syncTestTimings(dir, { checkOnly: true }).ok).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("empty discovery preserves entries instead of wiping the manifest (wrong-cwd guard)", () => {
    const dir = makeRepo({});
    try {
      writeJson(dir, { "tests/unit/alpha.test.ts": 100 });
      const written = syncTestTimings(dir);
      expect(written.removed).toEqual([]);
      expect(readJson(dir).files).toEqual({ "tests/unit/alpha.test.ts": 100 });
      expect(readToml(dir).files).toEqual({ "tests/unit/alpha.test.ts": 100 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ingests quoted-string ISO datetimes as durations", () => {
    const dir = makeRepo({ "alpha.test.ts": "export {};\n" });
    try {
      writeFileSync(
        join(dir, "config/test-timings.toml"),
        'version = 1\n\n[files]\n"tests/unit/alpha.test.ts" = "1970-01-01T00:00:01.500Z"\n',
        "utf8",
      );
      const written = syncTestTimings(dir);
      expect(written.invalidEntries).toEqual([]);
      expect(readJson(dir).files["tests/unit/alpha.test.ts"]).toBe(1500);
      expect(
        readFileSync(join(dir, "config/test-timings.toml"), "utf8"),
      ).toContain("1970-01-01T00:00:01.5Z");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the test script writes --update-timings to the JSON companion --from-json reads", () => {
    // Measured on 1.4.5: --update-timings rewrites only the FIRST --timings path.
    // The script must put the JSON companion first because `sync_test_timings.ts --from-json`
    // imports that companion into the canonical TOML manifest.
    const pkg = JSON.parse(
      readFileSync(join(import.meta.dir, "..", "package.json"), "utf8"),
    ) as { scripts?: Record<string, string> };
    const script = pkg.scripts?.test ?? "";
    const timings = [...script.matchAll(/--timings=([^\s]+)/g)].map(
      (m) => m[1],
    );
    expect(timings[0]).toBe("config/test-timings.json");
    expect(script).toContain("--update-timings");
    expect(script).toContain("sync_test_timings.ts --from-json");
  });
});
