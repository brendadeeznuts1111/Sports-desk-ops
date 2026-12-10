import { describe, expect, test } from "bun:test";
import {
  argvFlagValue,
  flagValue,
  hasFlag,
  parseCliArgs,
  splitJsonFlag,
  wantsHelp,
} from "../lib/cli_args.ts";

const VALUE_FLAGS = ["--ops", "--body", "--prefix"];

describe("cli args", () => {
  test("separates values, switches and positionals", () => {
    const args = parseCliArgs(
      ["--ops", "Pending,getGrading", "--dry-run", "file.md"],
      {
        valueFlags: VALUE_FLAGS,
      },
    );
    expect(flagValue(args, "--ops", "")).toBe("Pending,getGrading");
    expect(hasFlag(args, "--dry-run")).toBe(true);
    expect(args.positionals).toEqual(["file.md"]);
  });

  test("supports --name=value, including values with =", () => {
    const args = parseCliArgs(["--body=a=1&b=2", "--prefix=/cloud/api/Report"]);
    expect(flagValue(args, "--body", "")).toBe("a=1&b=2");
    expect(flagValue(args, "--prefix", "")).toBe("/cloud/api/Report");
  });

  test("a switch followed by another flag does not swallow it", () => {
    const args = parseCliArgs(["--dry-run", "--ops", "Pending"], {
      valueFlags: VALUE_FLAGS,
    });
    expect(hasFlag(args, "--dry-run")).toBe(true);
    expect(flagValue(args, "--ops", "")).toBe("Pending");
  });

  test("a declared value flag consumes the next token even without a leading dash", () => {
    const args = parseCliArgs(["--ops", "Pending"], {
      valueFlags: VALUE_FLAGS,
    });
    expect(flagValue(args, "--ops", "")).toBe("Pending");
  });

  test("repeated flags keep the last value and expose all of them", () => {
    const args = parseCliArgs(["--ops", "a", "--ops", "b"], {
      valueFlags: VALUE_FLAGS,
    });
    expect(flagValue(args, "--ops", "")).toBe("b");
    expect(args.values.get("--ops")).toEqual(["a", "b"]);
  });

  test("-- ends flag parsing", () => {
    const args = parseCliArgs(["--dry-run", "--", "--not-a-flag"]);
    expect(args.positionals).toEqual(["--not-a-flag"]);
  });

  test("help is recognised in both spellings", () => {
    expect(wantsHelp(parseCliArgs(["--help"]))).toBe(true);
    expect(wantsHelp(parseCliArgs(["-h"]))).toBe(true);
    expect(wantsHelp(parseCliArgs([]))).toBe(false);
  });

  test("an undeclared flag never consumes the token after it", () => {
    const args = parseCliArgs(["--unknown", "value"]);
    expect(hasFlag(args, "--unknown")).toBe(true);
    expect(args.positionals).toEqual(["value"]);
  });

  test("a declared flag with no following token is a switch", () => {
    const args = parseCliArgs(["--ops"], { valueFlags: VALUE_FLAGS });
    expect(flagValue(args, "--ops", "default")).toBe("default");
    expect(hasFlag(args, "--ops")).toBe(true);
  });
});

describe("argvFlagValue", () => {
  test("returns the token after the first listed name that is present", () => {
    const args = ["--out", "a.json", "-o", "b.json"];
    expect(argvFlagValue(args, ["--out", "-o"], "x")).toBe("a.json");
    expect(argvFlagValue(args, ["-o", "--out"], "x")).toBe("b.json");
  });

  test("takes the next token even when it looks like a flag", () => {
    expect(argvFlagValue(["--out", "--json"], ["--out"], "x")).toBe("--json");
  });

  test("falls back when the name is absent or has no following token", () => {
    expect(argvFlagValue(["--json"], ["--out"], "fallback")).toBe("fallback");
    expect(argvFlagValue(["--out"], ["--out"], "fallback")).toBe("fallback");
  });
});

describe("splitJsonFlag", () => {
  test("removes every --json wherever it appears and keeps the rest in order", () => {
    expect(
      splitJsonFlag(["--json", "derive", "--side", "desk", "--json"]),
    ).toEqual({
      rest: ["derive", "--side", "desk"],
      opts: { json: true },
    });
  });

  test("leaves json false and argv intact when the flag is absent", () => {
    expect(splitJsonFlag(["ingest", "--db", "x.sqlite", "--jsonl"])).toEqual({
      rest: ["ingest", "--db", "x.sqlite", "--jsonl"],
      opts: { json: false },
    });
    expect(splitJsonFlag([])).toEqual({ rest: [], opts: { json: false } });
  });
});
