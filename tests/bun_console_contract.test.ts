/**
 * @file tests/bun_console_contract.test.ts
 * @description MDN Console API (https://developer.mozilla.org/en-US/docs/Web/API/console) on the
 * Bun 1.4.5 pin: which of the 24 documented instance methods exist, which Bun-only members are
 * added, and the measured stdout/stderr routing and formatting. Every behavioural assertion runs
 * in a `bun -e` child so stdout and stderr stay separable and no test-runner console is touched.
 *
 * // @bun-behavior: console-api
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The 24 instance methods MDN's console page lists (fetched 2026-12-15). */
const MDN_CONSOLE_METHODS = [
  "assert",
  "clear",
  "context",
  "count",
  "countReset",
  "debug",
  "dir",
  "dirxml",
  "error",
  "exception",
  "group",
  "groupCollapsed",
  "groupEnd",
  "info",
  "log",
  "profile",
  "profileEnd",
  "table",
  "time",
  "timeEnd",
  "timeLog",
  "timeStamp",
  "trace",
  "warn",
] as const;

/** MDN methods that are not functions on the pin. `exception` is documented as an alias of error. */
const MISSING_ON_BUN = new Set(["context", "exception"]);

/** Own members Bun adds beyond the MDN list (all present on 1.4.5). */
const BUN_EXTRA_MEMBERS = [
  "Console",
  "record",
  "recordEnd",
  "screenshot",
  "takeHeapSnapshot",
  "write",
] as const;

const consoleRecord = console as unknown as Record<string, unknown>;

interface RunResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
}

function run(code: string): RunResult {
  const proc = Bun.spawnSync([process.execPath, "-e", code], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
    exitCode: proc.exitCode,
  };
}

describe("MDN Console API on Bun 1.4.5", () => {
  test("22 of 24 MDN instance methods exist; context/exception are absent; Bun extras are present", () => {
    const present = MDN_CONSOLE_METHODS.filter(
      (name) => typeof consoleRecord[name] === "function",
    );
    expect(present).toEqual(
      MDN_CONSOLE_METHODS.filter((name) => !MISSING_ON_BUN.has(name)),
    );
    expect(consoleRecord.context).toBeUndefined();
    expect(consoleRecord.exception).toBeUndefined();
    for (const extra of BUN_EXTRA_MEMBERS) {
      expect(typeof consoleRecord[extra], extra).not.toBe("undefined");
    }
  });

  test("console is a global in any scope and globalThis.console is the same object", () => {
    expect(globalThis.console).toBe(console);
    const probed = run(
      'console.log([console === globalThis.console, typeof console.log].join(","))',
    );
    expect(probed.stdout.trim()).toBe("true,function");
  });

  test("severity routing: log/info/debug → stdout, warn/error → stderr", () => {
    expect(run('console.log("hi", 1)')).toEqual({
      stdout: "hi 1\n",
      stderr: "",
      exitCode: 0,
    });
    for (const method of ["info", "debug"] as const) {
      const result = run(`console.${method}("hi")`);
      expect(result.stdout, method).toBe("hi\n");
      expect(result.stderr, method).toBe("");
    }
    for (const method of ["warn", "error"] as const) {
      const result = run(`console.${method}("hi")`);
      expect(result.stdout, method).toBe("");
      expect(result.stderr, method).toBe("hi\n");
    }
  });

  test("assert is silent when truthy and prints the message + inspected object to stderr when falsy", () => {
    expect(run('console.assert(true, "nope")')).toEqual({
      stdout: "",
      stderr: "",
      exitCode: 0,
    });
    const failed = run('console.assert(false, "boom", { a: 1 })');
    expect(failed.exitCode).toBe(0);
    expect(failed.stdout).toBe("");
    expect(failed.stderr).toContain("boom");
    expect(failed.stderr).toContain("a: 1");
    // Bun has no browser-style "Assertion failed:" prefix; MDN does not promise one.
    expect(failed.stderr).not.toContain("Assertion failed");
  });

  test("count/countReset counters and group/groupEnd indentation; groupCollapsed is not indented", () => {
    expect(
      run(
        'console.count("c"); console.count("c"); console.countReset("c"); console.count("c")',
      ).stdout,
    ).toBe("c: 1\nc: 2\nc: 1\n");
    expect(
      run(
        'console.group("g"); console.log("in"); console.groupEnd(); console.log("out")',
      ).stdout,
    ).toBe("g\n  in\nout\n");
    // Measured nuance: Bun prints a groupCollapsed heading without indenting its body (browser
    // devtools indent a collapsed group until it is expanded).
    expect(
      run('console.groupCollapsed("g"); console.log("in"); console.groupEnd()')
        .stdout,
    ).toBe("g\nin\n");
  });

  test("time/timeLog/timeEnd print [<elapsed>ms] <label> to stderr, not stdout", () => {
    const timed = run(
      'console.time("t"); console.timeLog("t", "mid"); console.timeEnd("t")',
    );
    expect(timed.stdout).toBe("");
    expect(timed.stderr).toMatch(/^\[\d+\.\d+ms\] t mid\n\[\d+\.\d+ms\] t\n$/);
  });

  test("trace prints label + stack; table prints a box-drawn grid; dir/dirxml print the object", () => {
    const trace = run('console.trace("tr")');
    expect(trace.stdout.startsWith("tr\n")).toBe(true);
    expect(trace.stdout).toContain("at ");
    expect(trace.stderr).toBe("");

    const table = run("console.table([{ a: 1, b: 2 }])");
    expect(table.stdout).toContain("a");
    expect(table.stdout).toContain("b");
    expect(table.stdout).toContain("│");
    expect(table.stdout).toContain("─");

    for (const method of ["dir", "dirxml"] as const) {
      const result = run(`console.${method}({ a: 1 })`);
      expect(result.stdout).toContain("a: 1");
      expect(result.stderr).toBe("");
    }
  });

  test("clear, timeStamp, profile and profileEnd stay silent without a TTY/inspector", () => {
    expect(
      run(
        'console.clear(); console.timeStamp("x"); console.profile("p"); console.profileEnd("p")',
      ),
    ).toEqual({ stdout: "", stderr: "", exitCode: 0 });
  });

  test("object inspection depth: default 2, --console-depth, and bunfig.toml precedence split", () => {
    const dir = mkdtempSync(join(tmpdir(), "bun-console-depth-"));
    try {
      const script = join(dir, "nested.ts");
      writeFileSync(
        script,
        [
          'const nested = { a: { b: { c: { d: "deep" } } } };',
          "console.log(nested);",
          'console.log("INSPECT:" + Bun.inspect(nested));',
          "",
        ].join("\n"),
      );

      const execIn = (args: string[], extraEnv: Record<string, string> = {}) =>
        Bun.spawnSync([process.execPath, ...args], {
          cwd: dir,
          env: { ...process.env, BUN_OPTIONS: "", ...extraEnv },
          stdout: "pipe",
          stderr: "pipe",
        })
          .stdout.toString()
          .replace(/\s+/g, " ")
          .trim();

      // No bunfig.toml: default depth is 2; --console-depth 4 expands d: "deep".
      expect(execIn([script])).toContain(
        "{ a: { b: { c: [Object ...], }, }, }",
      );
      expect(execIn(["--console-depth", "4", script])).toContain(
        '{ a: { b: { c: { d: "deep", }, }, }, }',
      );

      // With bunfig.toml [console].depth = 8 (measured on 1.4.5+a7733435c):
      // direct execution honors the CLI flag / BUN_OPTIONS, while `bun run` lets bunfig win.
      writeFileSync(join(dir, "bunfig.toml"), "[console]\ndepth = 8\n");
      const deep = '{ a: { b: { c: { d: "deep", }, }, }, }';
      const shallow = "{ a: { b: [Object ...], }, }";

      expect(execIn([script])).toContain(deep);
      expect(execIn(["--console-depth=1", script])).toContain(shallow);
      expect(execIn(["--console-depth", "1", script])).toContain(shallow);
      expect(execIn([script], { BUN_OPTIONS: "--console-depth=1" })).toContain(
        shallow,
      );

      expect(execIn(["--console-depth=1", "run", script])).toContain(deep);
      expect(execIn(["run", "--console-depth", "1", script])).toContain(deep);
      expect(
        execIn(["run", script], { BUN_OPTIONS: "--console-depth=1" }),
      ).toContain(deep);

      // Plain Bun.inspect is unaffected by --console-depth.
      expect(execIn(["--console-depth=1", script])).toContain(
        `INSPECT:${deep}`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("console[Symbol.asyncIterator] reads stdin line by line (LF, CRLF, EOF, UTF-8)", () => {
    expect(typeof console[Symbol.asyncIterator]).toBe("function");
    const reader =
      "const out: string[] = []; for await (const line of console) out.push(line); console.log(JSON.stringify(out));";
    const readStdin = (input: string): string[] => {
      const proc = Bun.spawnSync([process.execPath, "-e", reader], {
        stdin: new TextEncoder().encode(input),
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(proc.exitCode).toBe(0);
      expect(proc.stderr.toString()).toBe("");
      return JSON.parse(proc.stdout.toString().trim()) as string[];
    };

    expect(readStdin("a\nb\nc")).toEqual(["a", "b", "c"]);
    // Splits strictly on \n: keeps trailing \r on CRLF and emits "" after a final \n.
    expect(readStdin("a\r\n\r\nb\r\n")).toEqual(["a\r", "\r", "b\r", ""]);
    expect(readStdin("")).toEqual([]);
    expect(readStdin("café\n🚀\n")).toEqual(["café", "🚀", ""]);
  });

  test("console.write writes to stdout without a newline and returns UTF-8 byte count", () => {
    expect(
      run('const n = console.write("hi"); console.write(":" + n);'),
    ).toEqual({
      stdout: "hi:2",
      stderr: "",
      exitCode: 0,
    });
    // Returns UTF-8 byte length (4 for 🚀, not UTF-16 length 2) and accepts Uint8Array.
    expect(
      run('const n = console.write("🚀"); console.write("|" + n);'),
    ).toEqual({
      stdout: "🚀|4",
      stderr: "",
      exitCode: 0,
    });
    expect(
      run(
        'const n = console.write(new TextEncoder().encode("ab")); console.write("|" + n);',
      ),
    ).toEqual({
      stdout: "ab|2",
      stderr: "",
      exitCode: 0,
    });
    expect(
      run(
        "try { console.write(123 as never); } catch (e) { console.log((e as Error).name, (e as Error).message); }",
      ).stdout.trim(),
    ).toBe(
      "TypeError write() expects a string, ArrayBufferView, or ArrayBuffer",
    );
  });

  test("bun --console-depth N run <file> (space form) prints usage and exits 0 without running", () => {
    const dir = mkdtempSync(join(tmpdir(), "bun-console-space-"));
    try {
      const script = join(dir, "probe.ts");
      writeFileSync(script, 'console.log("RAN_MARKER");\n');
      const proc = Bun.spawnSync(
        [process.execPath, "--console-depth", "1", "run", script],
        { cwd: dir, stdout: "pipe", stderr: "pipe" },
      );
      expect(proc.exitCode).toBe(0);
      expect(proc.stdout.toString().startsWith("Usage: bun run")).toBe(true);
      expect(proc.stdout.toString()).not.toContain("RAN_MARKER");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("console.Console isolates custom stdout/stderr; formatters, depth=0, and takeHeapSnapshot quirks", () => {
    const custom = run(
      [
        'import { Writable } from "node:stream";',
        "const out: string[] = []; const err: string[] = [];",
        "const c = new console.Console(",
        "  new Writable({ write(ch, _e, cb) { out.push(ch.toString()); cb(); } }),",
        "  new Writable({ write(ch, _e, cb) { err.push(ch.toString()); cb(); } }),",
        ");",
        'c.log("L"); c.error("E"); console.log(JSON.stringify({ out, err }));',
      ].join("\n"),
    );
    expect(custom.exitCode).toBe(0);
    expect(custom.stderr).toBe("");
    expect(JSON.parse(custom.stdout.trim())).toEqual({
      out: ["L\n"],
      err: ["E\n"],
    });

    // Measured on 1.4.5: %d truncates like %i (3.5 -> 3) and %% stays literal %%.
    expect(
      run('console.log("%s %d %i %f %j %%", "x", 3.5, 3.9, 3.5, { a: 1 });')
        .stdout,
    ).toBe('x 3 3 3.5 {"a":1} %%\n');

    // Measured on 1.4.5: --console-depth=0 does not collapse nested objects.
    const d0 = Bun.spawnSync(
      [
        process.execPath,
        "--console-depth=0",
        "-e",
        "console.log({ a: { b: 1 } });",
      ],
      { cwd: tmpdir(), stdout: "pipe", stderr: "pipe" },
    );
    expect(d0.stdout.toString().replace(/\s+/g, " ").trim()).toBe(
      "{ a: { b: 1, }, }",
    );

    // Measured on 1.4.5: record/recordEnd/screenshot stay silent returning undefined, while
    // takeHeapSnapshot dumps a JSC Inspector heap snapshot to stdout even without an inspector.
    const silent = run(
      "console.log(JSON.stringify([console.record?.(), console.recordEnd?.(), console.screenshot?.()].map((v) => typeof v)));",
    );
    expect(silent.stdout.trim()).toBe('["undefined","undefined","undefined"]');
    const snap = run(
      "const ret = (console as unknown as { takeHeapSnapshot: () => unknown }).takeHeapSnapshot(); if (ret !== undefined) throw new Error('expected undefined');",
    );
    expect(snap.exitCode).toBe(0);
    expect(snap.stdout).toContain("version: 3");
    expect(snap.stdout).toContain('type: "Inspector"');
    expect(snap.stdout).toContain("nodeClassNames:");
  });

  test("formatting directives: %o/%O/%c, extra args, missing args, and literal %%", () => {
    // MDN lists %s, %d/%i, %f, %o, %O and %c. %j and literal %% are Bun/Node extensions.
    expect(
      run('console.log("%s %d %i %f", "s", 42.9, 42.9, 42.9)').stdout,
    ).toBe("s 42 42 42.9\n");
    expect(run('console.log("%o", { a: 1 })').stdout).toContain("a: 1");
    expect(run('console.log("%O", { a: 1 })').stdout).toContain("a: 1");
    // %c consumes the CSS argument; Bun prints the rest unstyled (no ANSI in a pipe).
    expect(run('console.log("%c styled", "color:red")')).toEqual({
      stdout: " styled\n",
      stderr: "",
      exitCode: 0,
    });
    // Extra arguments are appended; missing arguments leave the directive literal.
    expect(run('console.log("only %s", "a", "b")').stdout).toBe("only a b\n");
    expect(run('console.log("need %s %d")').stdout).toBe("need %s %d\n");
    expect(run('console.log("100%% done")').stdout).toBe("100%% done\n");
  });

  test("default labels: count()/time() use default; unknown timeEnd is silent", () => {
    expect(
      run(
        "console.count(); console.count(); console.countReset(); console.count()",
      ).stdout,
    ).toBe("default: 1\ndefault: 2\ndefault: 1\n");
    const timed = run("console.time(); console.timeEnd()");
    expect(timed.stdout).toBe("");
    expect(timed.stderr).toMatch(/^\[\d+\.\d+ms\] default\n$/);
    expect(run('console.timeEnd("unknown")')).toEqual({
      stdout: "",
      stderr: "",
      exitCode: 0,
    });
  });

  test("group nesting, no-label groups, and assert's default/format messages", () => {
    expect(
      run(
        'console.group("a"); console.group("b"); console.log("x"); console.groupEnd(); console.log("y"); console.groupEnd(); console.log("z")',
      ).stdout,
    ).toBe("a\n  b\n    x\n  y\nz\n");
    expect(
      run('console.group(); console.log("x"); console.groupEnd()').stdout,
    ).toBe("  x\n");
    expect(
      run(
        'console.group("a"); console.groupCollapsed("b"); console.log("x"); console.groupEnd(); console.groupEnd()',
      ).stdout,
    ).toBe("a\n  b\n  x\n");
    expect(run("console.assert(false)").stderr).toBe("Assertion failed\n");
    expect(run('console.assert(false, "n=%d", 7)').stderr).toBe("n=7\n");
  });

  test("console.table: columns selection and object input", () => {
    const columns = run('console.table([{a:1,b:2},{a:3,b:4}], ["a"])').stdout;
    expect(columns).toContain("a");
    expect(columns).not.toContain(" b ");
    const object = run("console.table({x:1,y:2})").stdout;
    expect(object).toContain("Values");
    expect(object).toContain("x");
  });

  // The next four tests mine Bun's own console suites (test/js/{web,node,bun}/console)
  // for behaviours beyond the MDN surface, re-measured on the 1.4.5 pin.
  test("console.Console identity and _stdout/_stderr own properties", () => {
    const probed = run(
      [
        'const { Console } = require("node:console");',
        'const d = Object.getOwnPropertyDescriptor(console, "_stdout");',
        "console.log(JSON.stringify({",
        "  instanceOfConsole: console instanceof Console,",
        "  stdoutEq: console._stdout === process.stdout,",
        "  stderrEq: console._stderr === process.stderr,",
        "  writable: d?.writable, enumerable: d?.enumerable, configurable: d?.configurable,",
        "}));",
      ].join("\n"),
    );
    expect(JSON.parse(probed.stdout.trim())).toEqual({
      instanceOfConsole: true,
      stdoutEq: true,
      stderrEq: true,
      writable: true,
      enumerable: false,
      configurable: true,
    });
  });

  test("console.dir BigInt depth equals number depth; empty-label timeEnd; long-array cutoff", () => {
    const depths = run(
      "let o: any = {}, c = o; for (let i = 0; i < 6; i++) { c.n = {}; c = c.n; } for (const depth of [7n, 7, -1n, -1]) { console.dir(o, { depth: depth as any, colors: false }); console.log('--'); }",
    );
    const [big7, num7, bigNeg, numNeg] = depths.stdout.split("--\n");
    expect(big7).toBe(num7);
    expect(bigNeg).toBe(numNeg);
    // console.dir tolerates a negative depth (Bun.inspect throws TypeError).
    expect(bigNeg).toContain("[Object ...]");

    const empty = run('console.time(""); console.timeEnd("")');
    expect(empty.stdout).toBe("");
    expect(empty.stderr).toMatch(/^\[\d+\.\d+ms\]\n$/);

    const long = run("console.log(Array(1000).fill(0))");
    expect(long.stdout).toContain("... 900 more items");
  });

  test("console.table iterators, invalid properties, generator and getter/custom-inspect single calls", () => {
    // On 1.4.5 Map#entries() renders columns 0/1 (Bun main's test expects the newer
    // '(iteration index)' + Values snapshot); record the pin's actual output.
    const entries = run(
      'console.table(new Map([["a",1],["b",2]]).entries())',
    ).stdout;
    expect(entries).toContain("a");
    expect(entries).toContain("1");
    expect(entries).not.toContain("iteration index");

    const setValues = run("console.table(new Set([7, 8]).values())").stdout;
    expect(setValues).toContain("Values");
    expect(setValues).toContain("7");

    const invalid = run(
      'try { console.table({}, "invalid"); } catch (e) { console.log("THROW", e.name, e.message); }',
    );
    expect(invalid.stdout).toContain("THROW TypeError");
    expect(invalid.stdout).toContain("properties");

    const generator = run(
      [
        "let yields = 0;",
        "function* rows() { yields++; yield { a: 1 }; yield { a: 2 }; }",
        "console.table(rows());",
        'console.log("yields=" + yields);',
      ].join("\n"),
    );
    expect(generator.stdout).toContain("a");
    expect(generator.stdout).toContain("yields=1");

    const getter = run(
      [
        "let calls = 0; const data: any = {};",
        'Object.defineProperty(data, "a", { get: () => ++calls, enumerable: true });',
        "console.table(data);",
        'console.log("calls=" + calls);',
      ].join("\n"),
    );
    expect(getter.stdout).toContain("Values");
    expect(getter.stdout).toContain("calls=1");

    const customInspect = run(
      [
        "let calls = 0;",
        'console.table([{ x: { [Bun.inspect.custom]() { return "C" + ++calls; } } }]);',
        'console.log("calls=" + calls);',
      ].join("\n"),
    );
    expect(customInspect.stdout).toContain("C1");
    expect(customInspect.stdout).toContain("calls=1");
  });

  test("1.4.5 console.table vs Console#table object cells; recursive logging does not hang", () => {
    const globalTable = run("console.table([{a:{x:1}, b:2}])");
    expect(globalTable.stdout).toContain("{ x: 1 }");
    expect(globalTable.stderr).toBe("");

    // Measured trap on 1.4.5: the node:console Console#table path throws for an object cell
    // (the global console.table renders it). Bun main's Console#table object-cell test is newer.
    const customTable = run(
      [
        'const { Console } = require("node:console");',
        "const c = new Console({ stdout: process.stdout, stderr: process.stderr });",
        'try { c.table([{ a: { x: 1 } }]); console.error("no throw"); } catch (e) { console.error("THROW", e.name, e.message); }',
      ].join("\n"),
    );
    expect(customTable.stderr).toContain("THROW TypeError");

    // A getter that logs while console.log inspects must not recurse forever.
    const recursive = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        'class MyMap extends Map { get size() { console.log("inside size"); return 0; } } console.log("map:", new MyMap()); console.log("done");',
      ],
      { stdout: "pipe", stderr: "pipe", timeout: 5_000 },
    );
    expect(recursive.exitCode).toBe(0);
    expect(recursive.stdout.toString()).toContain("map: inside size");
    expect(recursive.stdout.toString()).toContain("done");
  });
});
