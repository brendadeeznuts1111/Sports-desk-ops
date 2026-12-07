/**
 * @file tests/bun_fetch_iteration_contract.test.ts
 * @description Functional contract for Headers iteration, in-memory Response body streaming,
 * and strict code-generation policy. The benchmark companion is bench/http/headers-and-body.ts.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function scratch(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function buildHeaders(): Headers {
  const headers = new Headers();
  headers.set("content-type", "text/plain");
  for (let index = 0; index < 13; index++) {
    headers.set(`x-${index}`, `v${index}`);
  }
  return headers;
}

function spawn(
  cwd: string,
  args: readonly string[],
): { out: string; err: string; code: number | null } {
  const result = Bun.spawnSync([process.execPath, ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    out: result.stdout.toString(),
    err: result.stderr.toString(),
    code: result.exitCode,
  };
}

async function readBody(response: Response): Promise<Uint8Array> {
  const reader = response.body!.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    length += value.byteLength;
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

describe("Headers iteration", () => {
  test("for...of, entries, keys, values, forEach and fromEntries agree", () => {
    const headers = buildHeaders();
    const entries = [...headers];
    expect([...headers.entries()]).toEqual(entries);
    expect([...headers.keys()]).toEqual(entries.map(([name]) => name));
    expect([...headers.values()]).toEqual(entries.map(([, value]) => value));

    const forEach: Array<[string, string]> = [];
    headers.forEach((value, name) => forEach.push([name, value]));
    expect(forEach).toEqual(entries);
    expect(Object.fromEntries(headers)).toEqual(Object.fromEntries(entries));
  });
});

describe("in-memory Response body", () => {
  test.each([100, 4 * 1024, 16 * 1024, 64 * 1024, 1024 * 1024])(
    "reader returns the exact %i-byte body",
    async (size) => {
      const text = "x".repeat(size);
      const bytes = await readBody(new Response(text));
      expect(bytes.byteLength).toBe(size);
      expect(new TextDecoder().decode(bytes)).toBe(text);
    },
  );
});

describe("--disallow-code-generation-from-strings=strict", () => {
  test("runs on-disk code without --compile, blocks it inside a compiled executable", () => {
    const dir = scratch("bun-strict-");
    const plugin = join(dir, "plugin.js");
    const data = join(dir, "data.json");
    writeFileSync(
      join(dir, "script.ts"),
      `const plugin = ${JSON.stringify(plugin)};\n` +
        `const data = ${JSON.stringify(data)};\n` +
        "await Bun.write(plugin, \"console.log('plugin ran')\");\n" +
        "await Bun.write(data, JSON.stringify({ ok: true }));\n" +
        'try { await import(plugin); console.log("PLUGIN_OK"); } catch (error) { console.log("PLUGIN_ERR", error.name, error.message); }\n' +
        'try { const mod = await import(data, { with: { type: "json" } }); console.log("JSON_OK", JSON.stringify(mod.default)); } catch (error) { console.log("JSON_ERR", error.name, error.message); }\n' +
        'try { const mod = await import("data:application/json,%7B%22a%22%3A1%7D", { with: { type: "json" } }); console.log("DATA_OK", JSON.stringify(mod.default)); } catch (error) { console.log("DATA_ERR", error.name, error.message); }\n',
    );

    const plain = spawn(dir, [
      "--disallow-code-generation-from-strings=strict",
      "script.ts",
    ]);
    expect(plain.code).toBe(0);
    expect(plain.out).toContain("plugin ran");
    expect(plain.out).toContain("PLUGIN_OK");
    expect(plain.out).toContain('JSON_OK {"ok":true}');
    expect(plain.out).toContain('DATA_OK {"a":1}');

    const executable = join(
      dir,
      process.platform === "win32" ? "probe.exe" : "probe",
    );
    const build = spawn(dir, [
      "build",
      "--compile",
      "--compile-exec-argv=--disallow-code-generation-from-strings=strict",
      "script.ts",
      `--outfile=${executable}`,
    ]);
    expect(build.code, build.err).toBe(0);
    const compiled = Bun.spawnSync([executable], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = compiled.stdout.toString();
    expect(compiled.exitCode).toBe(0);
    expect(out).not.toContain("plugin ran");
    expect(out).toContain("PLUGIN_ERR EvalError");
    expect(out).toContain('JSON_OK {"ok":true}');
    expect(out).toContain('DATA_OK {"a":1}');
  }, 15_000);
});
