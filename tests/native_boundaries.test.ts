// tests/native_boundaries.test.ts
import { describe, expect, test } from "bun:test";

const read = (p: string) => Bun.file(p).text();

function moduleSpecifiers(src: string): string[] {
  return [
    ...src.matchAll(
      /(?:^|\n)[ \t]*(?:import|export)[ \t][^;]*?\bfrom[ \t]+["\x27]([^"\x27]+)["\x27]/g,
    ),
  ].map((match) => match[1] ?? "");
}

describe("Bun-native boundaries", () => {
  test("betTickerRowsToTsv stays browser-pure (no bun/node imports)", async () => {
    const src = await read("packages/ui/src/bet_ticker_view.ts");
    for (const forbidden of [
      'from "bun"',
      "from 'bun'",
      "node:fs",
      "node:path",
      "Bun.write",
    ]) {
      expect(src).not.toContain(forbidden);
    }
  });

  test("SSOT uses compiled TOML import, not runtime parse", async () => {
    const loader = await read("packages/contracts/src/tokens.loader.js");
    expect(loader).toContain('with { type: "toml" }');
    expect(loader).not.toMatch(/Bun\.(YAML|TOML|JSONC)\.parse/);
  });

  test("loadCapture handles only JSON and HTML", async () => {
    const src = await read("lib/bet_ticker_html.ts");
    expect(src).toContain("Bun.file(path).text()");
    expect(src).not.toMatch(/Bun\.(YAML|TOML|JSONC)\.parse/);
  });

  test("capture fixture payloads are .json or .html (README documentation allowed)", async () => {
    const glob = new Bun.Glob("**/*");
    const files: string[] = [];
    for await (const f of glob.scan("tests/fixtures/captures")) {
      files.push(f);
    }
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      // README.md documents the blob-live-bets capture and is not a capture payload.
      if (/(^|\/)README\.md$/.test(f)) continue;
      expect(f).toMatch(/\.(json|html?)$/i);
    }
  });
  test("CLI human tables stay on Bun.inspect.table; machine JSON stays JSON.stringify", async () => {
    const src = await read("cli/sportsdesk_ticket_cli.ts");
    expect(src).toContain("Bun.inspect.table(");
    expect(src).toContain("JSON.stringify(");
    expect(src).not.toContain("console.table");
  });

  test("ticket capture readers use Bun.file, not node:fs", async () => {
    for (const path of [
      "cli/sportsdesk_ticket_cli.ts",
      "lib/bet_ticker_html.ts",
    ]) {
      const src = await read(path);
      expect(src).toContain("Bun.file(");
      expect(src).not.toMatch(/readFileSync|from ["']node:fs["']/);
    }
  });

  test("BetTicker TSV goes to the clipboard, not a file write", async () => {
    const src = await read("packages/ui/src/panels/BetTickerTabPanel.tsx");
    expect(src).toContain("copyText(betTickerRowsToTsv(");
    expect(src).not.toContain("Bun.write");
    expect(src).not.toContain('from "bun"');
  });
  test("bun:bundle Registry augmentation matches the Feature SSOT", async () => {
    const dts = await read("types/bundle.d.ts");
    expect(dts).toContain('declare module "bun:bundle"');
    expect(dts).toMatch(/interface Registry\s*\{[\s\S]*?features:\s*Feature;/);
    expect(dts).toContain('from "./features.ts"');

    const reexport = await read("types/features.ts");
    expect(reexport).toContain("@sportsdesk-ops/contracts/features");

    const ssot = await read("packages/contracts/src/features.ts");
    const match = /export const FEATURES = \[([\s\S]*?)\] as const;/.exec(ssot);
    expect(match).not.toBeNull();
    const flags = [...(match?.[1] ?? "").matchAll(/"([^"]+)"/g)].map(
      (m) => m[1],
    );
    expect(flags).toEqual([
      "DEBUG",
      "PROD",
      "TEST",
      "ANALYTICS",
      "EXPERIMENTAL",
    ]);
    expect(new Set(flags).size).toBe(flags.length);
  });

  test("bun:bundle imports are confined to the feature-flag allowlist", async () => {
    const glob = new Bun.Glob("**/*.{ts,tsx,mjs,js}");
    const found: string[] = [];
    for (const root of [
      "cli",
      "lib",
      "packages",
      "scripts",
      "examples",
      "services",
      "src",
    ]) {
      for await (const file of glob.scan(root)) {
        const rel = root + "/" + file.replaceAll("\\", "/");
        if (rel.includes("/node_modules/") || rel.includes("/dist/")) continue;
        const src = await read(rel);
        if (moduleSpecifiers(src).includes("bun:bundle")) found.push(rel);
      }
    }
    expect(found.sort()).toEqual([
      "examples/feature_flags/risk_engine.ts",
      "lib/bun_reference_probe.ts",
      "lib/feature_flag_type_tests.ts",
      "packages/ui/src/runtime_flags.ts",
    ]);
  });

  test("browser UI imports no node: builtins and only the allowed bun:bundle flag module", async () => {
    const glob = new Bun.Glob("**/*.{ts,tsx}");
    const found: string[] = [];
    for await (const file of glob.scan("packages/ui/src")) {
      const rel = "packages/ui/src/" + file.replaceAll("\\", "/");
      const src = await read(rel);
      for (const spec of moduleSpecifiers(src)) {
        if (
          spec === "bun" ||
          spec.startsWith("bun:") ||
          spec.startsWith("node:")
        ) {
          found.push(rel + " -> " + spec);
        }
      }
    }
    expect(found).toEqual(["packages/ui/src/runtime_flags.ts -> bun:bundle"]);
  });

  test("ticket readers keep Bun globals and node imports on the allowed boundary", async () => {
    const cli = await read("cli/sportsdesk_ticket_cli.ts");
    const html = await read("lib/bet_ticker_html.ts");
    const view = await read("packages/ui/src/bet_ticker_view.ts");
    const isBuiltin = (s: string) =>
      s === "bun" || s.startsWith("bun:") || s.startsWith("node:");
    expect(moduleSpecifiers(cli).filter(isBuiltin)).toEqual(["node:util"]);
    expect(moduleSpecifiers(html).filter(isBuiltin)).toEqual([]);
    expect(moduleSpecifiers(view).filter(isBuiltin)).toEqual([]);
  });
  test("Registry augmentation is in the typecheck graph and has negative type tests", async () => {
    const tsconfig = JSON.parse(await read("tsconfig.json")) as {
      include?: string[];
      exclude?: string[];
    };
    expect(tsconfig.include).toContain("**/*.ts");
    expect(tsconfig.exclude ?? []).not.toContain("types/bundle.d.ts");
    expect(tsconfig.exclude ?? []).not.toContain(
      "tests/bundle_types.test-d.ts",
    );

    for (const configPath of [
      "packages/ui/tsconfig.json",
      "src/dashboard/tsconfig.json",
    ]) {
      const workspace = JSON.parse(await read(configPath)) as {
        include?: string[];
      };
      expect(workspace.include).toContain("../../types/bundle.d.ts");
    }

    const typeTest = await read("tests/bundle_types.test-d.ts");
    expect(typeTest).toContain(
      'expectTypeOf(feature("DEBUG") ? true : false).toEqualTypeOf<boolean>();',
    );
    expect(typeTest).toContain('@ts-expect-error - "DBUG" is a typo');
    expect(typeTest).toContain('if (feature("DBUG"))');
    expect(typeTest).toContain('if (feature("UNKNOWN"))');
  });
});
