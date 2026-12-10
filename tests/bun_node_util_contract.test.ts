/**
 * @file tests/bun_node_util_contract.test.ts
 * @description Re-measures the `node:util` reference page on the pinned runtime.
 * Measured 2026-12-04 on Bun 1.4.5+a7733435c. The page's implementation note is stale:
 * it says call-site and system-error helpers are missing; they exist, while `diff` and the
 * transferable AbortSignal helpers are the actual gaps.
 */

import { describe, expect, test } from "bun:test";
import * as util from "node:util";

/** Read a documented export without asserting the whole module has a looser type. */
function exported(name: string): unknown {
  return Reflect.get(util, name);
}

describe("node:util — surface", () => {
  test("the documented functions that exist are callable", () => {
    for (const name of [
      "aborted",
      "callbackify",
      "convertProcessSignalToExitCode",
      "debuglog",
      "format",
      "formatWithOptions",
      "getCallSites",
      "getSystemErrorMap",
      "getSystemErrorMessage",
      "getSystemErrorName",
      "inherits",
      "inspect",
      "isDeepStrictEqual",
      "parseArgs",
      "parseEnv",
      "promisify",
      "setTraceSigInt",
      "stripVTControlCharacters",
      "styleText",
      "toUSVString",
    ]) {
      expect(typeof exported(name)).toBe("function");
    }
  });

  test("diff and the transferable AbortSignal helpers are the missing functions", () => {
    expect(exported("diff")).toBeUndefined();
    expect(exported("transferableAbortController")).toBeUndefined();
    expect(exported("transferableAbortSignal")).toBeUndefined();
  });

  test("MIMEType, MIMEParams, TextEncoder, TextDecoder, types and custom symbols exist", () => {
    expect(typeof util.MIMEType).toBe("function");
    expect(typeof util.MIMEParams).toBe("function");
    expect(typeof util.TextEncoder).toBe("function");
    expect(typeof util.TextDecoder).toBe("function");
    expect(typeof util.types).toBe("object");
    expect(typeof util.inspect.custom).toBe("symbol");
    expect(typeof util.promisify.custom).toBe("symbol");
  });
});

describe("node:util — measured behavior", () => {
  test("aborted needs a resource object, unlike the page's single-signal example", async () => {
    const controller = new AbortController();
    expect(() =>
      (util.aborted as unknown as (signal: AbortSignal) => unknown)(
        controller.signal,
      ),
    ).toThrow(/resource/);

    const waiting = util.aborted(controller.signal, {});
    controller.abort();
    await expect(waiting).resolves.toBeUndefined();

    const already = new AbortController();
    already.abort();
    await expect(util.aborted(already.signal, {})).resolves.toBeUndefined();
  });

  test("system error helpers take negative errno values", () => {
    expect(util.getSystemErrorName(-2)).toBe("ENOENT");
    expect(util.getSystemErrorMessage(-2)).toBe("no such file or directory");
    expect(util.getSystemErrorMap()).toBeInstanceOf(Map);
    expect(util.getSystemErrorMap().size).toBeGreaterThan(0);
    expect(() => util.getSystemErrorName(2)).toThrow(RangeError);
    expect(util.convertProcessSignalToExitCode("SIGINT")).toBe(130);
  });

  test("format, formatWithOptions and isDeepStrictEqual follow the documented shape", () => {
    expect(util.format("%s:%d:%j", "x", 3, { a: 1 })).toBe('x:3:{"a":1}');
    expect(util.formatWithOptions({ colors: false }, "%s", "x")).toBe("x");
    expect(util.isDeepStrictEqual({ a: [1] }, { a: [1] })).toBe(true);
  });

  test("parseArgs and parseEnv return the expected structures", () => {
    const parsed = util.parseArgs({
      args: ["--n", "5", "tail"],
      options: { n: { type: "string" } },
      allowPositionals: true,
    });
    expect(parsed.values).toEqual({ n: "5" });
    expect(parsed.positionals).toEqual(["tail"]);

    expect(util.parseEnv('A=1\nexport B=two\nC="x y"\n')).toEqual({
      A: "1",
      B: "two",
      C: "x y",
    });
  });

  test("MIMEType and MIMEParams parse and serialise", () => {
    const type = new util.MIMEType("text/html; charset=utf-8");
    expect(type.type).toBe("text");
    expect(type.subtype).toBe("html");
    expect(type.essence).toBe("text/html");
    expect(type.params.get("charset")).toBe("utf-8");
    expect(type.toString()).toBe("text/html;charset=utf-8");

    const params = new util.MIMEParams();
    params.set("a", "b");
    expect(params.get("a")).toBe("b");
    expect(params.toString()).toBe("a=b");
  });

  test("inspect custom and the encoder/type helpers are wired", () => {
    expect(util.inspect({ [util.inspect.custom]: () => "custom" })).toBe(
      "custom",
    );
    expect(new util.TextEncoder().encode("hi")).toHaveLength(2);
    expect(new util.TextDecoder().decode(new Uint8Array([104, 105]))).toBe(
      "hi",
    );
    expect(util.types.isDate(new Date())).toBe(true);
  });

  test("styleText is plain when piped and ANSI when validation is disabled", () => {
    expect(util.styleText("red", "x")).toBe("x");
    expect(util.styleText("red", "x", { validateStream: false })).toBe(
      "\u001b[31mx\u001b[39m",
    );
    expect(util.stripVTControlCharacters("\u001b[31mx\u001b[0m")).toBe("x");
  });

  test("callbackify, promisify and inherits round-trip", async () => {
    const asyncFn = async (value: number): Promise<number> => value + 1;
    await new Promise<void>((resolve) => {
      util.callbackify(asyncFn)(1, (error, value) => {
        expect(error).toBeNull();
        expect(value).toBe(2);
        resolve();
      });
    });

    const promised = util.promisify(
      (
        value: number,
        callback: (error: Error | null, result?: number) => void,
      ) => callback(null, value + 2),
    ) as (value: number) => Promise<number>;
    await expect(promised(5)).resolves.toBe(7);

    class Base {}
    class Derived extends Base {}
    util.inherits(Derived, Base);
    expect(Reflect.get(Derived, "super_")).toBe(Base);
  });

  test("getCallSites returns caller frames", () => {
    const sites = util.getCallSites();
    expect(Array.isArray(sites)).toBe(true);
    expect(sites.length).toBeGreaterThan(0);
    expect(sites[0]).toHaveProperty("scriptName");
    expect(sites[0]).toHaveProperty("lineNumber");
  });
});
