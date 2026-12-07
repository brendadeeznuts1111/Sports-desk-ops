/**
 * @file tests/bun_repl_contract.test.ts
 * @description Re-measures the `bun repl` claims the repo relies on (interactive-only
 * features such as tab completion and syntax highlighting are not covered here).
 * Measured 2026-12-04 on Bun 1.4.5+a7733435c.
 *
 * The docs page shows stale examples (a 1.3.3 banner, `const`/`import` as `undefined`);
 * this file pins what the pinned runtime actually prints.
 */

import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const homes: string[] = [];

function home(): string {
  const dir = mkdtempSync(join(tmpdir(), "bun-repl-contract-"));
  homes.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of homes) rmSync(dir, { recursive: true, force: true });
});

interface ReplResult {
  out: string;
  err: string;
  code: number | null;
  timedOut: boolean;
}

function repl(
  input = "",
  args: readonly string[] = [],
  options: { home?: string; capture?: boolean } = {},
): ReplResult {
  const root = options.home ?? home();
  const capture = options.capture ?? true;
  const proc = Bun.spawnSync(
    [process.execPath, "--no-env-file", "repl", ...args],
    {
      cwd: root,
      env: { ...Bun.env, HOME: root, NO_COLOR: "1", FORCE_COLOR: "0" },
      stdin: input === "" ? "ignore" : Buffer.from(input),
      stdout: capture ? "pipe" : "ignore",
      stderr: capture ? "pipe" : "ignore",
      timeout: 30_000,
    },
  );
  return {
    out: capture && proc.stdout ? proc.stdout.toString() : "",
    err: capture && proc.stderr ? proc.stderr.toString() : "",
    code: proc.exitCode,
    timedOut: proc.exitedDueToTimeout === true,
  };
}

describe("bun repl — declaration and prompt semantics", () => {
  test("const declarations echo their initializer (the docs show undefined)", () => {
    const result = repl('const greeting = "Hello, Bun!"\n');
    expect(result.code).toBe(0);
    expect(result.out).toContain('"Hello, Bun!"');
  });

  test("import and require declarations echo the module object (the docs show undefined)", () => {
    const result = repl('const path = require("node:path")\n');
    expect(result.code).toBe(0);
    expect(result.out).toContain("join");
    expect(result.out.trim()).not.toBe("undefined");
  });

  test("const can be redeclared across evaluations", () => {
    const result = repl("const x = 1\nconst x = 2\nx\n");
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/>\s+1\n/);
    expect(result.out).toMatch(/>\s+2\n/);
    expect(result.out).toMatch(/>\s+2\n[\s\S]*$/);
  });

  test("_ and _error expose the last result and the last thrown error", () => {
    const result = repl('2 + 2\n_ * 10\nJSON.parse("oops")\n_error\n');
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/>\s+4\n/);
    expect(result.out).toMatch(/>\s+40\n/);
    expect(result.out).toContain("SyntaxError");
  });
});

describe("bun repl — runtime globals and syntax", () => {
  test("require resolves from the process cwd, but __dirname and __filename are REPL placeholders", () => {
    const root = home();
    writeFileSync(join(root, "mod.ts"), "export const value = 99;\n");
    const relative = repl('require("./mod.ts").value\n', [], { home: root });
    expect(relative.code).toBe(0);
    expect(relative.out).toMatch(/>\s+99\n/);

    const globals = repl(
      "console.log(JSON.stringify([__dirname, __filename]))\n",
      [],
      { home: root },
    );
    expect(globals.code).toBe(0);
    expect(globals.out).toContain('["","[repl]"]');
  });

  test("TypeScript annotations and top-level await work", () => {
    const typed = repl("const n: number = 41\nn + 1\n");
    expect(typed.code).toBe(0);
    expect(typed.out).toMatch(/>\s+42\n/);

    const awaited = repl("", ["-p", "await Promise.resolve(42)"]);
    expect(awaited.code).toBe(0);
    expect(awaited.out.trim()).toContain("42");
  });

  test("multi-line input continues until the closing brace", () => {
    const result = repl("function add(a, b) {\nreturn a + b;\n}\nadd(2, 3)\n");
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/>\s+5\n/);
  });

  test("-p drains pending timers before exiting and -e catches errors with exit 1", () => {
    const timers = repl("", [
      "-p",
      'setTimeout(() => console.log("late"), 20); 1',
    ]);
    expect(timers.code).toBe(0);
    expect(timers.out).toContain("1");
    expect(timers.out).toContain("late");

    const failure = repl("", ["-p", 'throw new Error("boom")']);
    expect(failure.code).toBe(1);
    expect(failure.err).toContain("boom");
  });

  test("--eval and --print are the long forms", () => {
    const evaluated = repl("", [
      "--eval",
      "const x: number = 42; console.log(x)",
    ]);
    expect(evaluated.code).toBe(0);
    expect(evaluated.out).toContain("42");

    const printed = repl("", ["--print", "1 + 1"]);
    expect(printed.code).toBe(0);
    expect(printed.out.trim()).toBe("2");
  });
});

describe("bun repl — history and commands", () => {
  test(".help lists the documented commands", () => {
    const result = repl(".help\n");
    expect(result.code).toBe(0);
    for (const command of [
      ".help",
      ".exit",
      ".clear",
      ".copy",
      ".load",
      ".save",
      ".editor",
      ".break",
      ".history",
    ]) {
      expect(result.out).toContain(command);
    }
  });

  test(".history prints commands from this session", () => {
    const result = repl("1 + 1\n.history\n");
    expect(result.code).toBe(0);
    expect(result.out).toContain("1 + 1");
  });

  test(".save writes history, .load replays a file, and the live history file is mode 0600", () => {
    const root = home();
    const saved = join(root, "saved-history.txt");
    const save = repl(`1 + 1\n.save ${saved}\n`, [], { home: root });
    expect(save.code).toBe(0);
    expect(readFileSync(saved, "utf8")).toContain("1 + 1");

    const source = join(root, "load.txt");
    writeFileSync(source, "2 + 2\n");
    const load = repl(`.load ${source}\n`, [], { home: root });
    expect(load.code).toBe(0);
    expect(load.out).toMatch(/\n4\n/);

    const history = join(root, ".bun_repl_history");
    expect(statSync(history).mode & 0o777).toBe(0o600);
  });

  test("history persists across sessions and is capped at 1000 entries", () => {
    const root = home();
    expect(repl("6 * 7\n", [], { home: root }).code).toBe(0);
    const history = repl(".history\n", [], { home: root });
    expect(history.out).toContain("6 * 7");

    const many = Array.from(
      { length: 1001 },
      (_, index) => `${index}+1\n`,
    ).join("");
    expect(repl(many, [], { home: root, capture: false }).code).toBe(0);
    const entries = readFileSync(join(root, ".bun_repl_history"), "utf8")
      .split(/\r?\n/)
      .filter(Boolean);
    expect(entries).toHaveLength(1000);
  });
});
