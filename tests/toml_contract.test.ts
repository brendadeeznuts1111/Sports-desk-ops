import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { stripNullishForToml, toTomlDocument } from "../lib/toml_safe.ts";
import { findTemporal } from "../scripts/validate_dashboard_config.ts";

/**
 * The `Bun.TOML` behaviours the config adapters depend on.
 *
 * Reference: https://bun.com/reference/bun/TOML (fetched 2026-11-14, measured on
 * Bun 1.4.4). Every case below is a trap a refactor can fall into: passing a
 * `Bun.file()` Blob to `parse`, accepting an out-of-range integer, or writing a
 * config that `stringify` cannot round-trip.
 */

const SLAB = resolve(process.cwd(), "config/slab.toml");
const TEST_TIMINGS_TOML = "config/test-timings.toml";

describe("Bun.TOML contract", () => {
  test("a file-backed Blob throws: loaders must pass text, not Bun.file()", async () => {
    // audit:bun-failclosed-ignore BUN-PARSE-FILE-HANDLE -- intentional negative test
    expect(() => Bun.TOML.parse(Bun.file(SLAB))).toThrow(/File blob/);

    const text = await Bun.file(SLAB).text();
    expect(() => Bun.TOML.parse(text)).not.toThrow();
    // A Blob holding bytes is fine; only a file-backed Blob is refused.
    // audit:bun-failclosed-ignore BUN-PARSE-NON-STRING -- in-memory Blob is accepted
    expect(() => Bun.TOML.parse(new Blob([text]))).not.toThrow();
  });

  test("an S3 file-backed Blob throws like Bun.file() instead of parsing as empty", () => {
    const s3 = new Bun.S3Client({
      accessKeyId: "contract-test",
      secretAccessKey: "contract-test",
      endpoint: "http://127.0.0.1:1",
      bucket: "contract-test",
    });
    // The old behaviour was `{}` for TOML / null for YAML, which a loader could
    // mistake for a legitimately empty config. Both now fail like Bun.file().
    // audit:bun-failclosed-ignore BUN-PARSE-FILE-HANDLE -- intentional negative test
    expect(() => Bun.TOML.parse(s3.file("config/slab.toml"))).toThrow(
      TypeError,
    );
    // audit:bun-failclosed-ignore BUN-PARSE-FILE-HANDLE -- intentional negative test
    expect(() => Bun.YAML.parse(s3.file("config/slab.yaml"))).toThrow(
      TypeError,
    );
  });

  test("integers outside the safe range throw at parse", () => {
    // 2^53 and INT64_MAX cannot be represented losslessly as JS numbers; the
    // parse fails instead of rounding, which is why slab sentinels stay within
    // ±(2^53 - 1) and BigInt64 sentinels live as strings outside TOML.
    expect(() => Bun.TOML.parse("x = 9007199254740992")).toThrow(/losslessly/);
    expect(() => Bun.TOML.parse("x = 9223372036854775807")).toThrow(
      /losslessly/,
    );
    expect(Bun.TOML.parse("x = 9007199254740991")).toEqual({
      x: 9007199254740991,
    });
  });

  test("an unquoted date parses to Temporal, which the config validators reject", () => {
    const parsed = Bun.TOML.parse("d = 2026-11-14") as { d: unknown };
    expect(Object.prototype.toString.call(parsed.d)).toBe(
      "[object Temporal.PlainDate]",
    );
    // Quoting it keeps a string; this is the date contract every validator asserts.
    expect(Bun.TOML.parse('d = "2026-11-14"')).toEqual({ d: "2026-11-14" });
  });

  test("stringify matches the reference example and round-trips the slab config", () => {
    expect(Bun.TOML.stringify({ name: "app", server: { port: 8080 } })).toBe(
      'name = "app"\n\n[server]\nport = 8080\n',
    );

    const once = Bun.TOML.parse(readFileSync(SLAB, "utf8"));
    const twice = Bun.TOML.parse(Bun.TOML.stringify(once));
    expect(twice).toEqual(once);
  });

  test("strict mode rejects unquoted strings, missing newlines and redefined keys", () => {
    // Release note: Bun.TOML (and bunfig.toml) are strict. These three shapes
    // are SyntaxErrors, not lenient repairs.
    expect(() => Bun.TOML.parse("a = hello")).toThrow(/Strings must be quoted/);
    expect(() => Bun.TOML.parse("a = 1 b = 2")).toThrow(/Expected a newline/);
    expect(() => Bun.TOML.parse("a = 1\na = 2")).toThrow(/Cannot redefine key/);
    // The well-formed pair, one key per line, parses.
    expect(Bun.TOML.parse("a = 1\nb = 2")).toEqual({ a: 1, b: 2 });
  });

  test("every tracked TOML file parses under strict mode", async () => {
    const listed = Bun.spawnSync(["git", "ls-files", "*.toml"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(listed.exitCode).toBe(0);
    const files = listed.stdout
      .toString()
      .split("\n")
      .map((line) => line.trim())
      .filter((file) => file !== "" && !file.startsWith("node_modules/"));
    expect(files.length).toBeGreaterThan(0);

    const failures: string[] = [];
    for (const file of files) {
      const text = await Bun.file(resolve(process.cwd(), file)).text();
      try {
        const parsed = Bun.TOML.parse(text);
        if (file === TEST_TIMINGS_TOML) {
          // Generated perf manifest (`bun test --timings` input): its duration values are
          // epoch-relative Temporal.Instant literals by design (scripts/sync_test_timings.ts) —
          // the TOML docs confirm unquoted date-times parse to Temporal.Instant. Assert they ARE
          // Instants instead of rejecting the one Temporal-bearing TOML in the repo.
          const entries =
            (parsed as { files?: Record<string, unknown> }).files ?? {};
          for (const [name, value] of Object.entries(entries)) {
            if (!(value instanceof Temporal.Instant)) {
              failures.push(`${file}: ${name} is not Temporal.Instant`);
            }
          }
          continue;
        }
        // Unquoted dates parse cleanly but become Temporal values, which crash
        // browser bundles and fail the config validators. Keep every committed
        // TOML Temporal-free.
        const temporal = findTemporal(parsed);
        if (temporal.length > 0) {
          failures.push(`${file}: ${temporal.join(", ")}`);
        }
      } catch (error) {
        failures.push(
          `${file}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    expect(failures).toEqual([]);
  });

  test.skipIf(!existsSync(resolve(process.cwd(), TEST_TIMINGS_TOML)))(
    "config/test-timings.toml stores durations as epoch-relative Temporal.Instant literals",
    async () => {
      const parsed = Bun.TOML.parse(
        await Bun.file(resolve(process.cwd(), TEST_TIMINGS_TOML)).text(),
      ) as { version: number; files: Record<string, unknown> };
      const json = (await Bun.file(
        resolve(process.cwd(), "config/test-timings.json"),
      ).json()) as { version: number; files: Record<string, number> };
      expect(parsed.version).toBe(1);
      const entries = Object.entries(parsed.files);
      expect(entries.length).toBeGreaterThan(0);
      for (const [file, value] of entries) {
        if (!(value instanceof Temporal.Instant)) {
          throw new Error(`${file} should parse to Temporal.Instant`);
        }
        const ms = (value as Temporal.Instant).epochMilliseconds;
        expect(ms).toBeGreaterThanOrEqual(0);
        expect(ms).toBeLessThan(24 * 60 * 60 * 1000);
        const expectedMs = json.files[file];
        if (expectedMs === undefined)
          throw new Error(`${file} missing from test-timings.json`);
        expect(ms).toBe(expectedMs);
      }
      expect(Object.keys(json.files).sort()).toEqual(
        entries.map(([file]) => file).sort(),
      );
    },
  );

  test("Bun.TOML.stringify: scalar keys first, then [table] and [[array-of-tables]] (docs example)", () => {
    expect(
      Bun.TOML.stringify({
        name: "app",
        server: { host: "localhost", port: 8080 },
        points: [{ x: 1 }, { x: 2 }],
      }),
    ).toBe(
      'name = "app"\n\n[server]\nhost = "localhost"\nport = 8080\n\n[[points]]\nx = 1\n\n[[points]]\nx = 2\n',
    );
    // Scalars are emitted first even when a table appears earlier in the object; the remaining
    // non-scalar entries keep insertion order (tables and array-of-tables interleaved).
    expect(
      Bun.TOML.stringify({
        table: { a: 1 },
        points: [{ x: 1 }],
        name: "app",
        flag: true,
        num: 1,
      }),
    ).toBe(
      'name = "app"\nflag = true\nnum = 1\n\n[table]\na = 1\n\n[[points]]\nx = 1\n',
    );
    // stringify(parse(doc)) keeps the TOML date/time types.
    const parsed = Bun.TOML.parse(
      "i = 2026-11-14T01:02:03Z\npd = 2026-11-14\npt = 01:02:03\npdt = 2026-11-14T01:02:03\n",
    ) as Record<string, unknown>;
    const round = Bun.TOML.parse(Bun.TOML.stringify(parsed)) as Record<
      string,
      unknown
    >;
    expect(round.i instanceof Temporal.Instant).toBe(true);
    expect(round.pd instanceof Temporal.PlainDate).toBe(true);
    expect(round.pt instanceof Temporal.PlainTime).toBe(true);
    expect(round.pdt instanceof Temporal.PlainDateTime).toBe(true);
  });

  test("Bun.TOML.stringify: Temporal/Date forms, annotation drop, skip rules and throw set", () => {
    // Temporal → TOML literals; ZonedDateTime drops its zone annotation; Date → UTC offset date-time.
    expect(
      Bun.TOML.stringify({
        i: Temporal.Instant.from("2026-11-14T01:02:03Z"),
        pdt: Temporal.PlainDateTime.from("2026-11-14T01:02:03"),
        pd: Temporal.PlainDate.from("2026-11-14"),
        pt: Temporal.PlainTime.from("01:02:03"),
      }),
    ).toBe(
      "i = 2026-11-14T01:02:03Z\npdt = 2026-11-14T01:02:03\npd = 2026-11-14\npt = 01:02:03\n",
    );
    expect(
      Bun.TOML.stringify({
        z: Temporal.ZonedDateTime.from(
          "2026-11-14T01:02:03-06:00[America/Chicago]",
        ),
      }),
    ).toBe("z = 2026-11-14T01:02:03-06:00\n");
    expect(
      Bun.TOML.stringify({ d: new Date("2026-11-14T01:02:03.456Z") }),
    ).toBe("d = 2026-11-14T01:02:03.456Z\n");

    // undefined / function / symbol properties are skipped; same top-level values → undefined.
    expect(
      Bun.TOML.stringify({ a: undefined, b: 1, f: () => 1, s: Symbol("x") }),
    ).toBe("b = 1\n");
    expect(Bun.TOML.stringify(undefined)).toBeUndefined();
    expect(Bun.TOML.stringify(() => 1)).toBeUndefined();
    expect(Bun.TOML.stringify(Symbol("s"))).toBeUndefined();

    // replacer / space are accepted for signature parity but ignored.
    expect(Bun.TOML.stringify({ a: 1 }, null, 2)).toBe("a = 1\n");
    expect(Bun.TOML.stringify({ a: 1 }, null, "\t")).toBe("a = 1\n");

    // TOML cannot represent: null, BigInt, array holes/undefined/functions, circular, invalid Date,
    // out-of-range dates, and Temporal types that have no TOML form.
    expect(() => Bun.TOML.stringify({ a: null })).toThrow(
      /cannot represent null/,
    );
    expect(() => Bun.TOML.stringify({ a: 1n })).toThrow(/BigInt/);
    expect(() => Bun.TOML.stringify({ a: [1, undefined, 2] })).toThrow(
      /undefined in an array/,
    );
    expect(() => Bun.TOML.stringify({ a: [1, () => 1] })).toThrow(
      /function in an array/,
    );
    expect(() => Bun.TOML.stringify({ a: new Date(Number.NaN) })).toThrow(
      /invalid Date/,
    );
    expect(() =>
      Bun.TOML.stringify({ a: Temporal.PlainYearMonth.from("2026-11") }),
    ).toThrow(/PlainYearMonth/);
    expect(() =>
      Bun.TOML.stringify({ a: Temporal.PlainMonthDay.from("11-14") }),
    ).toThrow(/PlainMonthDay/);
    expect(() =>
      Bun.TOML.stringify({ a: Temporal.Duration.from({ hours: 1 }) }),
    ).toThrow(/Duration/);
    // Docs: date values outside years 0000–9999 throw. The in-range boundaries serialize; the
    // extended-year literal "+010000-01-01" is just one out-of-range example (not a docs term).
    expect(
      Bun.TOML.stringify({ a: Temporal.PlainDate.from("0000-01-01") }),
    ).toBe("a = 0000-01-01\n");
    expect(
      Bun.TOML.stringify({ a: Temporal.PlainDate.from("9999-12-31") }),
    ).toBe("a = 9999-12-31\n");
    expect(() =>
      Bun.TOML.stringify({ a: Temporal.PlainDate.from("+010000-01-01") }),
    ).toThrow(/outside years 0000-9999/);
    const circular: Record<string, unknown> = { a: 1 };
    circular.self = circular;
    expect(() => Bun.TOML.stringify(circular)).toThrow(/circular/i);
    expect(() => Bun.TOML.stringify(42 as never)).toThrow(/top level/);
    expect(() => Bun.TOML.stringify([] as never)).toThrow(/top level/);
  });

  test("Temporal is defined by default and compares by value", () => {
    // Bun >= 1.4.0: `Temporal` and `Date.prototype.toTemporalInstant` exist, and
    // deepEqual/toEqual compare Temporal objects by value rather than by class.
    expect(typeof Temporal).toBe("object");
    expect(typeof Temporal.PlainDate).toBe("function");
    expect(typeof Date.prototype.toTemporalInstant).toBe("function");

    expect(
      Bun.deepEquals(
        Temporal.PlainDate.from("2020-01-01"),
        Temporal.PlainDate.from("1999-12-31"),
      ),
    ).toBe(false);
    expect(
      Bun.deepEquals(
        Temporal.PlainDate.from("2020-01-01"),
        Temporal.PlainDate.from("2020-01-01"),
      ),
    ).toBe(true);
    // toEqual follows the same value semantics; before 1.4.0 any two instances
    // of one class compared equal, which would have hidden this difference.
    expect(Temporal.PlainDate.from("2020-01-01")).not.toEqual(
      Temporal.PlainDate.from("1999-12-31"),
    );

    // The dates a TOML document yields are distinguishable the same way.
    const first = Bun.TOML.parse("d = 2020-01-01") as { d: unknown };
    const second = Bun.TOML.parse("d = 1999-12-31") as { d: unknown };
    expect(Bun.deepEquals(first.d, second.d)).toBe(false);
    expect(first.d).not.toEqual(second.d);
  });

  test("BUN_JSC_useTemporal=0 removes the global", () => {
    const run = Bun.spawnSync(["bun", "-e", "console.log(typeof Temporal)"], {
      env: { ...process.env, BUN_JSC_useTemporal: "0" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(run.exitCode).toBe(0);
    expect(run.stdout.toString().trim()).toBe("undefined");
  });

  test("TOML-safe projection: null/undefined fields and array holes are dropped, header kept", () => {
    expect(
      stripNullishForToml({
        a: null,
        b: undefined,
        c: 1,
        d: [null, 2],
        e: { f: null, g: "x" },
      }),
    ).toEqual({
      c: 1,
      d: [2],
      e: { g: "x" },
    });
    const toml = toTomlDocument(
      {
        name: "app",
        server: { port: 8080 },
        points: [{ x: 1 }],
        skipped: null,
      },
      { header: "generated by desk:doctor" },
    );
    expect(toml.startsWith("# generated by desk:doctor\n")).toBe(true);
    expect(toml.endsWith("\n")).toBe(true);
    expect(toml).not.toContain("skipped");
    expect(Bun.TOML.parse(toml)).toEqual({
      name: "app",
      server: { port: 8080 },
      points: [{ x: 1 }],
    });
    expect(() => toTomlDocument([1, 2])).toThrow(/top level/);
    expect(() => toTomlDocument("scalar")).toThrow(/top level/);

    // Date and TOML-representable Temporal values must survive stripNullishForToml instead of
    // collapsing to `{}` via Object.entries().
    const dt = new Date("2026-12-15T20:00:00Z");
    const inst = Temporal.Instant.from("2026-12-15T20:00:00Z");
    const pdt = Temporal.PlainDateTime.from("2026-12-15T14:00:00");
    const pd = Temporal.PlainDate.from("2026-12-15");
    const pt = Temporal.PlainTime.from("14:00:00");
    const zdt = Temporal.ZonedDateTime.from(
      "2026-12-15T14:00:00-06:00[America/Chicago]",
    );
    const projected = stripNullishForToml({
      dt,
      inst,
      pdt,
      pd,
      pt,
      zdt,
      drop: null,
    });
    expect(projected).toEqual({ dt, inst, pdt, pd, pt, zdt });
    const round = Bun.TOML.parse(toTomlDocument(projected)) as Record<
      string,
      unknown
    >;
    expect(round.dt instanceof Temporal.Instant).toBe(true);
    expect(round.inst instanceof Temporal.Instant).toBe(true);
    expect(round.pdt instanceof Temporal.PlainDateTime).toBe(true);
    expect(round.pd instanceof Temporal.PlainDate).toBe(true);
    expect(round.pt instanceof Temporal.PlainTime).toBe(true);
    expect(round.zdt instanceof Temporal.Instant).toBe(true);
  });

  test("stringify refuses values TOML cannot represent", () => {
    expect(() => Bun.TOML.stringify({ x: null })).toThrow(
      /cannot represent null/,
    );
    expect(() => Bun.TOML.stringify({ x: 1n })).toThrow(/BigInt/);
    expect(() =>
      Bun.TOML.stringify({ a: 1 }, (() => 2) as unknown as null),
    ).toThrow(/replacer/);
    // Function properties are skipped; a table with nothing left serializes empty.
    expect(Bun.TOML.stringify({ noop: () => {} })).toBe("");
  });
});
