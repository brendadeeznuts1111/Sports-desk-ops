import { countLines } from "../lib/text_count.ts";
import { describe, expect, test } from "bun:test";

import {
  CliInspectCard,
  type CliInspectContext,
  cliInspectOptions,
  cliInspectOptionsFor,
  defineInspect,
  inspectReport,
  inspectTableRows,
  isCliInspectable,
  parseInspectFlags,
} from "../lib/cli_inspect.ts";

const ANSI = "\x1b[";

describe("cliInspectOptions", () => {
  test("sets every Bun.inspect option", () => {
    expect(Object.keys(cliInspectOptions({ isTTY: false }, {})).sort()).toEqual(
      ["colors", "compact", "depth", "sorted"],
    );
  });

  test("colours a terminal only", () => {
    expect(cliInspectOptions({ isTTY: true }, {}).colors).toBe(true);
    expect(cliInspectOptions({ isTTY: false }, {}).colors).toBe(false);
    expect(cliInspectOptions({}, {}).colors).toBe(false);
  });

  test("NO_COLOR turns colour off on a terminal; an empty NO_COLOR does not", () => {
    expect(cliInspectOptions({ isTTY: true }, { NO_COLOR: "1" }).colors).toBe(
      false,
    );
    expect(cliInspectOptions({ isTTY: true }, { NO_COLOR: "" }).colors).toBe(
      true,
    );
  });
});

describe("BunInspectOptions.colors", () => {
  const baseEnv = (): Record<string, string> => {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (
        value !== undefined &&
        key !== "NO_COLOR" &&
        key !== "FORCE_COLOR" &&
        key !== "CLICOLOR" &&
        key !== "CLICOLOR_FORCE"
      ) {
        env[key] = value;
      }
    }
    return env;
  };

  const render = (
    want: boolean,
    extra: Record<string, string> = {},
  ): string => {
    const script =
      'process.stdout.write(Bun.inspect({ a: 1, b: "x" }, { colors: process.env.WANT_COLOR === "1" }))';
    const result = Bun.spawnSync(
      [process.execPath, "--no-env-file", "-e", script],
      {
        env: { ...baseEnv(), WANT_COLOR: want ? "1" : "0", ...extra },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(result.exitCode).toBe(0);
    return result.stdout.toString();
  };

  test("colors:true forces ANSI when piped, even under NO_COLOR", () => {
    expect(render(true)).toContain("\x1b[");
    expect(render(true, { NO_COLOR: "1" })).toContain("\x1b[");
    expect(render(true, { FORCE_COLOR: "0" })).toContain("\x1b[");
  });

  test("colors:false suppresses ANSI even under FORCE_COLOR", () => {
    expect(render(false)).not.toContain("\x1b[");
    expect(render(false, { FORCE_COLOR: "1" })).not.toContain("\x1b[");
  });
});

describe("BunInspectOptions — compact, depth, sorted", () => {
  const value = { b: 1, a: { nested: { deep: 2 } }, arr: [1, 2, 3] };

  test("compact:true is one line; compact:false keeps the multiline layout", () => {
    expect(Bun.inspect(value, { compact: true })).not.toContain("\n");
    expect(Bun.inspect(value, { compact: false })).toContain("\n  b: 1");
  });

  test("depth:0 collapses nested objects; a negative depth throws", () => {
    expect(Bun.inspect(value, { depth: 0 })).toContain("[Object ...]");
    expect(Bun.inspect(value, { depth: 1 })).toContain("nested: [Object ...]");
    expect(() => Bun.inspect(value, { depth: -1 })).toThrow(TypeError);
  });

  test("sorted:true orders keys instead of preserving insertion order", () => {
    const output = Bun.inspect(value, { sorted: true });
    expect(output.indexOf("a:")).toBeLessThan(output.indexOf("b:"));
  });
});

describe("inspectReport", () => {
  const report = { b: 1, a: { nested: { deeper: ["x"] } }, note: null };

  test("keeps the report's key order and prints one key per line", () => {
    const text = inspectReport(report, cliInspectOptions({ isTTY: false }, {}));
    expect(text.indexOf("b: 1")).toBeLessThan(text.indexOf("a: {"));
    expect(countLines(text)).toBeGreaterThan(3);
    expect(text).toContain('deeper: [ "x" ]');
    expect(text).not.toContain(ANSI);
  });

  test("large arrays are bounded in operator reports", () => {
    const text = inspectReport(
      { rows: Array.from({ length: 1000 }, (_, index) => index) },
      cliInspectOptions({ isTTY: false }, {}),
    );
    expect(text).toContain("... 900 more items");
    expect(text.length).toBeLessThan(1_000);
  });

  test("colours when the options say so", () => {
    expect(
      inspectReport(report, cliInspectOptions({ isTTY: true }, {})),
    ).toContain(ANSI);
  });
});

describe("CliInspectCard", () => {
  class Card extends CliInspectCard {
    readonly inspectLabel = "card(label)";
    inspectBody(options: CliInspectContext): string {
      return `card(body, colors=${options.colors})`;
    }
  }

  test("a full inspection renders the body; depth 0 renders the label", () => {
    const card = new Card();
    expect(Bun.inspect(card)).toBe("card(body, colors=false)");
    expect(Bun.inspect(card, { depth: 0 })).toBe("card(label)");
  });

  test("a nested card at depth 0 is a label, not a table dump", () => {
    const text = Bun.inspect({ report: new Card() }, { depth: 1 });
    expect(text).toContain("card(label)");
    expect(text).not.toContain("card(body");
  });

  test("the callback gets Bun's three-field context, not util.InspectContext", () => {
    let seen: Record<string, unknown> | null = null;
    class Recorder extends CliInspectCard {
      readonly inspectLabel = "recorder";
      inspectBody(options: CliInspectContext): string {
        seen = { ...options };
        return "recorded";
      }
    }
    const nodeOnlyInputs = {
      depth: null,
      compact: 3,
    } as unknown as NonNullable<Parameters<typeof Bun.inspect>[1]>;
    Bun.inspect(new Recorder(), nodeOnlyInputs);
    expect(seen).not.toBeNull();
    expect(Object.keys(seen ?? {}).sort()).toEqual([
      "colors",
      "depth",
      "stylize",
    ]);
    expect(seen).toMatchObject({ colors: false, depth: 8 });
    const captured = seen as Record<string, unknown> | null;
    expect(captured).not.toBeNull();
    expect(typeof captured?.stylize).toBe("function");
  });

  test("opts.depth is the resolved max; the first argument is remaining depth", () => {
    const calls: Array<[current: number, max: number]> = [];
    class Recorder {
      [Bun.inspect.custom](depth: number, options: CliInspectContext): string {
        calls.push([depth, options.depth]);
        return "recorder";
      }
    }
    Bun.inspect(new Recorder());
    Bun.inspect({ x: new Recorder() });
    Bun.inspect({ x: { y: new Recorder() } });
    Bun.inspect(new Recorder(), { depth: 3 });
    Bun.inspect({ x: new Recorder() }, { depth: 3 });
    Bun.inspect(new Recorder(), {
      depth: null,
    } as unknown as NonNullable<Parameters<typeof Bun.inspect>[1]>);
    Bun.inspect({ x: new Recorder() }, { depth: Infinity });
    expect(calls).toEqual([
      [8, 8],
      [7, 8],
      [6, 8],
      [3, 3],
      [2, 3],
      [8, 8],
      [65534, 65535],
    ]);
  });

  test("Buffer's native inspect ignores colors; a replacement hook still sees them", () => {
    const buf = Buffer.from("x");
    expect(Bun.inspect(buf, { colors: true })).toBe("<Buffer 78>");
    expect(Bun.inspect({ a: 1 }, { colors: true })).toContain("\x1b[");

    const builtIn = (
      Buffer.prototype as unknown as {
        [Bun.inspect.custom]: (
          depth: number,
          opts: Record<string, unknown>,
        ) => string;
      }
    )[Bun.inspect.custom];
    expect(builtIn.call(buf, 0, {})).toBe("<Buffer 78>");

    let keys: string[] = [];
    let colors: boolean | undefined;
    const wrapped = Buffer.from("x");
    Object.defineProperty(wrapped, Bun.inspect.custom, {
      configurable: true,
      value(_depth: number, options: CliInspectContext) {
        keys = Object.keys(options);
        colors = options.colors;
        return "wrapped";
      },
    });
    expect(Bun.inspect(wrapped, { colors: true })).toBe("wrapped");
    expect(keys.sort()).toEqual(["colors", "depth", "stylize"]);
    expect(colors).toBe(true);
  });

  test("custom inspect hooks never annotate the callback with input options", async () => {
    const offenders: string[] = [];
    const glob = new Bun.Glob("lib/**/*.ts");
    for await (const rel of glob.scan({ cwd: process.cwd() })) {
      if (rel === "lib/cli_inspect.ts") continue; // owns the input/callback distinction
      const lines = (await Bun.file(rel).text()).split("\n");
      for (let index = 0; index < lines.length; index++) {
        const line = lines[index] ?? "";
        if (!line.includes("[Bun.inspect.custom]")) continue;
        if (/^\s*(?:\*|\/\/)/.test(line)) continue; // prose, not a hook signature
        const window = lines.slice(index, index + 8).join("\n");
        if (/BunInspectOptions|Parameters<typeof Bun\.inspect>/.test(window)) {
          offenders.push(`${rel}:${index + 1}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  test("defineInspect infers the Bun-only callback context", () => {
    class Report {
      readonly [Bun.inspect.custom] = defineInspect(
        (_depth, options) => `report:${options.colors}`,
      );
    }
    expect(Bun.inspect(new Report())).toBe("report:false");
    expect(Bun.inspect(new Report(), { colors: true })).toBe("report:true");
  });

  test("the context is what Bun passes, not the caller's options", () => {
    // Measured on 1.4.5: exactly `{ stylize, depth, colors }`; `depth` is max_depth.
    // `sorted`/`compact` are inputs to Bun.inspect and are never forwarded.
    let seen: Record<string, unknown> | null = null;
    class Recorder extends CliInspectCard {
      readonly inspectLabel = "recorder";
      inspectBody(options: CliInspectContext): string {
        seen = { ...options };
        return "recorded";
      }
    }
    Bun.inspect(new Recorder(), { depth: 4, sorted: true, compact: true });
    expect(seen).not.toBeNull();
    const keys = Object.keys(seen ?? {}).sort();
    expect(keys).toContain("colors");
    expect(keys).toContain("depth");
    expect(keys).not.toContain("sorted");
    expect(keys).not.toContain("compact");
  });
});

describe("isCliInspectable", () => {
  class Card extends CliInspectCard {
    readonly inspectLabel = "card";
    inspectBody(): string {
      return "card";
    }
  }

  test("recognises a custom-inspect target", () => {
    expect(isCliInspectable(new Card())).toBe(true);
  });

  test("rejects values that would dump their fields", () => {
    for (const value of [null, undefined, 1, "x", {}, [], () => "x"]) {
      expect(isCliInspectable(value)).toBe(false);
    }
  });

  test("a plain object carrying the hook counts, a class is not required", () => {
    const handRolled = {
      [Bun.inspect.custom]: () => "hand-rolled",
    };
    expect(isCliInspectable(handRolled)).toBe(true);
  });
});

describe("parseInspectFlags", () => {
  test("collects every flag and leaves the command's own args", () => {
    const { flags, rest } = parseInspectFlags([
      "winners",
      "--limit",
      "5",
      "--inspect-depth=2",
      "--inspect-sorted",
      "--inspect-compact",
      "--inspect-color=always",
    ]);
    expect(flags).toEqual({
      depth: 2,
      sorted: true,
      compact: true,
      color: "always",
    });
    expect(rest).toEqual(["winners", "--limit", "5"]);
  });

  test("--inspect-no-compact turns compaction off explicitly", () => {
    expect(parseInspectFlags(["--inspect-no-compact"]).flags).toEqual({
      compact: false,
    });
  });

  test("a malformed value throws instead of falling back", () => {
    for (const bad of [
      "--inspect-depth=9",
      "--inspect-depth=-1",
      "--inspect-depth=1.5",
      "--inspect-depth=",
      "--inspect-color=sometimes",
      "--inspect-unknown",
    ]) {
      expect(() => parseInspectFlags([bad])).toThrow(/--inspect/);
    }
  });
});

describe("cliInspectOptionsFor", () => {
  test("auto follows the terminal and NO_COLOR", () => {
    expect(cliInspectOptionsFor({}, { isTTY: true }, {}).colors).toBe(true);
    expect(cliInspectOptionsFor({}, { isTTY: false }, {}).colors).toBe(false);
    expect(
      cliInspectOptionsFor({}, { isTTY: true }, { NO_COLOR: "1" }).colors,
    ).toBe(false);
  });

  test("explicit modes win over the terminal, and always is the NO_COLOR escape hatch", () => {
    expect(
      cliInspectOptionsFor({ color: "never" }, { isTTY: true }, {}).colors,
    ).toBe(false);
    expect(
      cliInspectOptionsFor({ color: "always" }, { isTTY: false }, {}).colors,
    ).toBe(true);
    expect(
      cliInspectOptionsFor({ color: "auto" }, { isTTY: true }, {}).colors,
    ).toBe(true);
  });

  test("depth, sorted and compact come from the flags with stable defaults", () => {
    expect(cliInspectOptionsFor({}, { isTTY: false }, {})).toEqual({
      colors: false,
      depth: 4,
      sorted: false,
      compact: false,
    });
    expect(
      cliInspectOptionsFor(
        { depth: 1, sorted: true, compact: true },
        { isTTY: false },
        {},
      ),
    ).toEqual({ colors: false, depth: 1, sorted: true, compact: true });
  });
});

describe("inspectTableRows", () => {
  const rows = [
    { id: 1, name: "alpha", note: "first" },
    { id: 2, name: "wider-name", note: "second" },
  ];

  test("renders the requested columns in order", () => {
    const text = inspectTableRows(rows, ["id", "name"], {
      colors: false,
      depth: 4,
      sorted: false,
      compact: false,
    });
    expect(text).toContain("id");
    expect(text).toContain("name");
    expect(text).not.toContain("note");
    expect(text.indexOf("id")).toBeLessThan(text.indexOf("name"));
  });

  test("an empty report states that instead of drawing a header", () => {
    expect(inspectTableRows([], ["id"])).toBe("(no rows)");
  });

  test("colour follows the options", () => {
    const plain = inspectTableRows(rows, ["id"], {
      colors: false,
      depth: 4,
      sorted: false,
      compact: false,
    });
    const colored = inspectTableRows(rows, ["id"], {
      colors: true,
      depth: 4,
      sorted: false,
      compact: false,
    });
    expect(plain).not.toContain("\x1b[");
    expect(colored).toContain("\x1b[");
  });
});
