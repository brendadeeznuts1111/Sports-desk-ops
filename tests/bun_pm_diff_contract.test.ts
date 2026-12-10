/**
 * @file tests/bun_pm_diff_contract.test.ts
 * @description Pins the local-folder surface of `bun pm diff` on Bun 1.4.5.
 * Registry specs and the terminal-only semantic diff are deliberately out of scope:
 * this repo has no network fixture and the sandbox cannot open a PTY.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let scratch = "";

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "bun-pm-diff-"));
  fixture();
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function writePackage(
  root: string,
  name: string,
  packageJson: Record<string, unknown>,
  files: Record<string, string | Uint8Array> = {},
): void {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), `${JSON.stringify(packageJson)}\n`);
  for (const [path, contents] of Object.entries(files)) {
    const full = join(dir, path);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, contents);
  }
}

function pmDiff(args: readonly string[]): {
  out: string;
  err: string;
  code: number | null;
} {
  const result = Bun.spawnSync([process.execPath, "pm", "diff", ...args], {
    cwd: scratch,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    out: result.stdout.toString(),
    err: result.stderr.toString(),
    code: result.exitCode,
  };
}

function fixture(): void {
  writePackage(
    scratch,
    "a",
    {
      name: "pkg",
      version: "1.0.0",
      bin: { x: "bin/x.js" },
      dependencies: { "left-pad": "1.0.0" },
    },
    {
      "index.js": "module.exports = 1;\n",
      "deleted.js": "// only in a\n",
      "bin/x.js": "#!/bin/sh\necho a\n",
    },
  );
  writePackage(
    scratch,
    "b",
    {
      name: "pkg",
      version: "2.0.0",
      bin: { x: "bin/x.js" },
      dependencies: { "left-pad": "2.0.0" },
      scripts: { postinstall: "node -e x" },
      engines: { node: ">=20" },
    },
    {
      "index.js": "module.exports = 2;\n",
      "added.js": 'console.log("new");\n',
      "bin/x.js": "#!/bin/sh\necho b\n",
      "risky.js":
        'const cp = require("child_process");\nconst e = eval("1");\nconsole.log(process.env.X, fetch);\n',
      "escape.js": 'const x = "\u001b[31m\u202e";\n',
      "bin.dat": new Uint8Array([0, 1, 2]),
    },
  );
  chmodSync(join(scratch, "b/bin/x.js"), 0o755);
}

describe("bun pm diff — local package contract", () => {
  test("--stat and --name-only expose the summary notes and file statuses", () => {
    const stat = pmDiff(["./a", "./b", "--stat"]);
    expect(stat.code).toBe(0);
    for (const note of [
      "postinstall script added",
      "dependencies left-pad: 1.0.0 → 2.0.0",
      "engines added",
      "now imports child_process",
      "+1 eval()",
      "+1 process.env",
      "new binary file",
      "now executable",
      "terminal escape sequences",
      "bidirectional text controls",
    ]) {
      expect(stat.out).toContain(note);
    }

    const names = pmDiff(["./a", "./b", "--name-only"]);
    expect(names.code).toBe(0);
    expect(names.out).toContain("M index.js");
    expect(names.out).toContain("A added.js");
    expect(names.out).toContain("D deleted.js");
  });

  test("--json returns the from/to, per-file status and totals", () => {
    const result = pmDiff(["./a", "./b", "--json"]);
    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.out) as {
      from: string;
      to: string;
      files: Array<{ path: string; status: string; binary: boolean }>;
      notes: string[];
      totals: { files: number; added: number; deleted: number };
    };
    expect(parsed.from).toBe("./a");
    expect(parsed.to).toBe("./b");
    expect(parsed.files.find((file) => file.path === "added.js")?.status).toBe(
      "added",
    );
    expect(parsed.files.find((file) => file.path === "bin.dat")?.binary).toBe(
      true,
    );
    expect(parsed.notes.some((note) => note.includes("postinstall"))).toBe(
      true,
    );
    expect(parsed.totals.added).toBeGreaterThan(0);
    expect(parsed.totals.deleted).toBeGreaterThan(0);
  });

  test("a path after the two sides restricts the diff", () => {
    const result = pmDiff(["./a", "./b", "index.js"]);
    expect(result.code).toBe(0);
    expect(result.out).toContain("index.js");
    expect(result.out).not.toContain("package.json");
    expect(result.out).not.toContain("risky.js");
  });

  test("no changes are reported without a summary, and --json is empty", () => {
    writePackage(
      scratch,
      "same-a",
      { name: "same", version: "1.0.0" },
      {
        "index.js": "same\n",
      },
    );
    writePackage(
      scratch,
      "same-b",
      { name: "same", version: "1.0.0" },
      {
        "index.js": "same\n",
      },
    );

    const human = pmDiff(["./same-a", "./same-b"]);
    expect(human.code).toBe(0);
    expect(human.out).toContain("No differences");

    const json = pmDiff(["./same-a", "./same-b", "--json"]);
    expect(json.code).toBe(0);
    const parsed = JSON.parse(json.out) as {
      files: unknown[];
      totals: { files: number };
    };
    expect(parsed.files).toEqual([]);
    expect(parsed.totals.files).toBe(0);
  });

  test("a :path suffix on a local folder is not accepted on 1.4.5", () => {
    const result = pmDiff(["./a:index.js", "./b"]);
    expect(result.code).toBe(1);
    expect(result.err).toContain("ENOENT");
  });

  test("pack filters files, and .npmignore wins over .gitignore", () => {
    writePackage(
      scratch,
      "pack-a",
      { name: "pack", version: "1.0.0", files: ["index.js"] },
      {
        "index.js": "a\n",
        "unlisted.js": "no\n",
      },
    );
    writePackage(
      scratch,
      "pack-b",
      { name: "pack", version: "1.0.0" },
      {
        "index.js": "b\n",
        "keep.js": "k\n",
        "secret.js": "s\n",
        "node_modules/x.js": "nm\n",
      },
    );
    writeFileSync(
      join(scratch, "pack-b/.gitignore"),
      "secret.js\nnode_modules\n",
    );
    writeFileSync(join(scratch, "pack-b/.npmignore"), "keep.js\n");

    const listed = pmDiff(["./pack-a", "./pack-b", "--name-only"]);
    expect(listed.code).toBe(0);
    expect(listed.out).toContain("M index.js");
    expect(listed.out).toContain("A secret.js");
    expect(listed.out).not.toContain("unlisted.js");
    expect(listed.out).not.toContain("keep.js");
    expect(listed.out).not.toContain("node_modules");
  });

  test("a path filter that omits package.json drops its summary notes", () => {
    writePackage(
      scratch,
      "note-a",
      { name: "note", version: "1.0.0" },
      { "index.js": "a\n" },
    );
    writePackage(
      scratch,
      "note-b",
      { name: "note", version: "1.0.0", scripts: { postinstall: "node x" } },
      { "index.js": "b\n" },
    );

    const filtered = pmDiff(["./note-a", "./note-b", "index.js", "--stat"]);
    expect(filtered.code).toBe(0);
    expect(filtered.out).not.toContain("postinstall");
    expect(filtered.out).not.toContain("package.json");

    const full = pmDiff(["./note-a", "./note-b", "--stat"]);
    expect(full.out).toContain("postinstall script added: node x");
  });

  test("text that becomes binary uses a diff --bun header", () => {
    writePackage(
      scratch,
      "bin-a",
      { name: "bin", version: "1.0.0" },
      { "data.bin": "text\n" },
    );
    writePackage(
      scratch,
      "bin-b",
      { name: "bin", version: "1.0.0" },
      { "data.bin": new Uint8Array([0, 255, 0]) },
    );

    const result = pmDiff(["./bin-a", "./bin-b"]);
    expect(result.code).toBe(0);
    expect(result.out).toContain("diff --bun a/data.bin b/data.bin");
    expect(result.out).toContain("was text and is now binary");
  });

  test("a missing or unparseable package.json is a file diff, not a summary sentence", () => {
    writePackage(
      scratch,
      "solo-a",
      { name: "solo", version: "1.0.0" },
      { "index.js": "a\n" },
    );
    mkdirSync(join(scratch, "solo-b"));
    writeFileSync(join(scratch, "solo-b/index.js"), "b\n");
    const missing = pmDiff(["./solo-a", "./solo-b", "--stat"]);
    expect(missing.code).toBe(0);
    expect(missing.out).toContain("package.json");
    expect(missing.out).not.toContain("only one side");

    writePackage(
      scratch,
      "bad-a",
      { name: "bad", version: "1.0.0" },
      { "index.js": "a\n" },
    );
    writePackage(
      scratch,
      "bad-b",
      { name: "bad", version: "1.0.0" },
      { "index.js": "b\n" },
    );
    writeFileSync(join(scratch, "bad-b/package.json"), "{ not json");
    const bad = pmDiff(["./bad-a", "./bad-b", "--stat"]);
    expect(bad.code).toBe(0);
    expect(bad.out).toContain("package.json");
    expect(bad.out.toLowerCase()).not.toContain("parse");
  });

  test("new Function and a new package import are named in the summary", () => {
    writePackage(
      scratch,
      "fn-a",
      { name: "fn", version: "1.0.0" },
      { "index.js": "const x = 1;\n" },
    );
    writePackage(
      scratch,
      "fn-b",
      { name: "fn", version: "1.0.0" },
      {
        "index.js": "const x = new Function('return 1');\nimport 'left-pad';\n",
      },
    );
    const result = pmDiff(["./fn-a", "./fn-b", "--stat"]);
    expect(result.code).toBe(0);
    expect(result.out).toContain("new module imports: left-pad");
    expect(result.out).toContain("+1 Function()");
  });
});
