/**
 * @file tests/dashboard_styles_registry.test.ts
 * @description `packages/ui/src/dashboard_styles.ts` regenerated on
 * `packages/ui/src/style_primitives.ts` (registry: `sd.style.dashboard-styles`,
 * `sd.primitive.style-primitives`):
 * - dark parity: every static bag and every function branch resolves to exactly the
 *   colours/values PR #548 shipped (golden fixture captured from 0a46b285);
 * - zero raw hex/rgba/hsl, every var() is a generated --sd-* token, and every themable
 *   role follows the light theme; palette-direct references are an explicit allowlist;
 * - zero duplicate style bags; shared surfaces come from SURFACES;
 * - rgba() literals elsewhere in packages/ui may only go down (ratchet).
 */
import { describe, expect, it } from "bun:test";
import { Glob } from "bun";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { styles } from "../packages/ui/src/dashboard_styles.ts";
import {
  SURFACES,
  TONES,
  surface,
  tint,
  toggleChip,
  toneChip,
} from "../packages/ui/src/style_primitives.ts";
import {
  CANONICAL_TOKENS,
  LIGHT_THEME_OVERRIDES,
  TOKEN_ALIASES,
} from "../packages/ui/src/tokens.registry.generated.ts";
import {
  darkRootTokens,
  resolveDarkStyles,
  resolveDarkValue,
  STYLE_FUNCTION_ARGS,
} from "./helpers/dark_style_resolver.ts";

const root = resolve(import.meta.dir, "..");
const read = (p: string) => readFileSync(resolve(root, p), "utf8");
const CSS = read("src/dashboard/tokens.generated.css");
const DARK = darkRootTokens(CSS);
const SOURCES = [
  "packages/ui/src/dashboard_styles.ts",
  "packages/ui/src/style_primitives.ts",
] as const;
const stripComments = (src: string) =>
  src
    .replace(/\/\*[\s\S]*?\*\//gu, "")
    .replace(/(^|[^:"'`\\])\/\/.*$/gmu, "$1");

type Bag = Record<string, string | number | undefined>;
const staticEntries = Object.entries(styles).filter(
  ([, v]) => typeof v !== "function",
) as [string, Bag][];
/** Every bag the module can produce: static entries + each function branch. */
const allBags = (): [string, Bag][] => [
  ...staticEntries,
  ...Object.entries(styles)
    .filter(([, v]) => typeof v === "function")
    .flatMap(([k, fn]) =>
      (STYLE_FUNCTION_ARGS[k] ?? []).map(
        (args, i) =>
          [`${k}#${i}`, (fn as (...a: unknown[]) => Bag)(...args)] as [
            string,
            Bag,
          ],
      ),
    ),
];
const varsIn = (v: string) =>
  [...v.matchAll(/var\((--[\w-]+)/gu)].map((m) => m[1]!);
/** Caller-supplied sample args are not part of the module's own palette. */
const SAMPLE_ARG_VARS = new Set(
  JSON.stringify(STYLE_FUNCTION_ARGS)
    .match(/--sd-[\w-]+/gu)
    ?.filter((t) => !read(SOURCES[0]).includes(t)) ?? [],
);

describe("dashboard_styles: dark parity with PR #548", () => {
  it("every static bag and function branch resolves to the #548 dark output", () => {
    const golden = JSON.parse(
      read("tests/fixtures/dashboard_styles_dark_resolved.json"),
    );
    expect(resolveDarkStyles(styles, DARK)).toEqual(golden);
  });

  it("every function has representative args covering its branches", () => {
    const fns = Object.entries(styles)
      .filter(([, v]) => typeof v === "function")
      .map(([k]) => k)
      .sort();
    expect(fns).toEqual(Object.keys(STYLE_FUNCTION_ARGS).sort());
  });

  it("tint() is exactly the rgba() it replaces", () => {
    expect(resolveDarkValue(tint("--sd-state-accent", 16), DARK)).toBe(
      "rgba(56, 189, 248, 0.16)",
    );
    expect(resolveDarkValue(tint("--sd-palette-black", 50), DARK)).toBe(
      "rgba(0, 0, 0, 0.5)",
    );
  });
});

describe("dashboard_styles: tokens only, theme-following", () => {
  it("sources contain no raw hex, rgb(a) or hsl(a) colours", () => {
    for (const p of SOURCES) {
      const code = stripComments(read(p));
      expect(code.match(/#[0-9a-f]{3,8}\b/giu)).toBeNull();
      expect(code.match(/\b(?:rgba?|hsla?)\(/gu)).toBeNull();
    }
  });

  it("every var() the module emits is a generated --sd-* token", () => {
    const unknown = new Set<string>();
    for (const [, bag] of allBags()) {
      for (const v of Object.values(bag)) {
        if (typeof v !== "string") continue;
        for (const name of varsIn(v)) {
          if (!name.startsWith("--sd-") || !DARK.has(name)) unknown.add(name);
        }
      }
    }
    expect([...unknown]).toEqual([]);
  });

  it("non-palette colour tokens all follow the light theme; palette-direct uses are an explicit allowlist", () => {
    const themed = new Set(LIGHT_THEME_OVERRIDES.map((o) => o.token));
    const target = new Map(TOKEN_ALIASES.map((a) => [a.alias, a.target]));
    const isColour = (n: string) =>
      resolveDarkValue(`var(${n})`, DARK).startsWith("rgba(");
    const used = new Set<string>();
    for (const [, bag] of allBags()) {
      for (const v of Object.values(bag)) {
        if (typeof v === "string") for (const n of varsIn(v)) used.add(n);
      }
    }
    const roles = [...used].filter(
      (n) => !n.startsWith("--sd-palette-") && !SAMPLE_ARG_VARS.has(n),
    );
    const unthemed = roles.filter(
      (n) => isColour(n) && !themed.has(n) && !themed.has(target.get(n) ?? ""),
    );
    expect(unthemed).toEqual([]);
    expect(roles.filter(isColour).length).toBeGreaterThanOrEqual(19);
    // Deliberately theme-invariant: terminal chrome, shadows/glows and tone fills.
    expect(
      [...used].filter((n) => n.startsWith("--sd-palette-")).sort(),
    ).toEqual(
      [
        "--sd-palette-black",
        "--sd-palette-cyan-glow",
        "--sd-palette-green-500",
        "--sd-palette-ink-254",
        "--sd-palette-ink-338",
        "--sd-palette-ink-374",
        "--sd-palette-ink-412",
        "--sd-palette-ink-436",
        "--sd-palette-ink-631",
        "--sd-palette-red-500",
        "--sd-palette-slate-600",
        "--sd-palette-slate-950",
        "--sd-palette-white",
      ].sort(),
    );
  });
});

describe("dashboard_styles: no duplicate style bags", () => {
  it("byte-identical static bags are one shared definition", () => {
    const dupes: string[] = [];
    for (let i = 0; i < staticEntries.length; i++) {
      for (let j = i + 1; j < staticEntries.length; j++) {
        const [a, x] = staticEntries[i]!;
        const [b, y] = staticEntries[j]!;
        if (x !== y && Bun.deepEquals(x, y)) dupes.push(`${a} = ${b}`);
      }
    }
    expect(dupes).toEqual([]);
    expect(styles.tablePanel).toBe(styles.tableCard);
    expect(styles.kpiSub).toBe(styles.custSub);
  });

  it("a background/border/radius combination shared by bags is a registry surface", () => {
    const allowed = new Set(
      Object.keys(SURFACES).map((k) => {
        const s = surface(k as keyof typeof SURFACES);
        return `${s.backgroundColor}|${s.border}|${s.borderRadius}`;
      }),
    );
    const seen = new Map<string, Bag[]>();
    for (const [, bag] of staticEntries) {
      if (!bag.backgroundColor || !bag.border || !bag.borderRadius) continue;
      const key = `${bag.backgroundColor}|${bag.border}|${bag.borderRadius}`;
      seen.set(key, [...(seen.get(key) ?? []), bag]);
    }
    const adHoc = [...seen].filter(
      ([key, bags]) => new Set(bags).size > 1 && !allowed.has(key),
    );
    expect(adHoc.map(([k]) => k)).toEqual([]);
  });

  it("primitives compose the expected token-only styles", () => {
    expect(toneChip("danger", 20, 30)).toEqual({
      color: "var(--sd-risk-exposure)",
      backgroundColor:
        "color-mix(in srgb, var(--sd-palette-red-500) 20%, transparent)",
      border:
        "1px solid color-mix(in srgb, var(--sd-palette-red-500) 30%, transparent)",
    });
    expect(toggleChip(false)).toEqual({
      backgroundColor: "var(--sd-surface-backdrop)",
      color: "var(--sd-text-muted)",
      border: "1px solid var(--sd-border-subtle)",
    });
  });
});

describe("dashboard_styles: registry alignment", () => {
  const registry = JSON.parse(read("design/registry.json")) as {
    components: { id: string; source: string; disposition: string }[];
  };
  const byId = new Map(registry.components.map((c) => [c.id, c]));

  it("both modules are registered with their sources", () => {
    expect(byId.get("sd.primitive.style-primitives")).toMatchObject({
      source: "packages/ui/src/style_primitives.ts",
      disposition: "reuse",
    });
    expect(byId.get("sd.style.dashboard-styles")?.source).toBe(
      "packages/ui/src/dashboard_styles.ts",
    );
  });

  it("every token named by SURFACES and TONES is generated", () => {
    const generated = new Set([
      ...CANONICAL_TOKENS.map((t) => t.token),
      ...TOKEN_ALIASES.map((a) => a.alias),
    ]);
    const named = [
      ...Object.values(SURFACES).flatMap((s) => [s.bg, s.border]),
      ...Object.values(TONES).flatMap((t) => [t.fg, t.fill]),
    ];
    expect(named.filter((n) => !generated.has(n) && !DARK.has(n))).toEqual([]);
  });
});

/** rgba()/hsl() literals per file in packages/ui/src: may only go down. */
const RGBA_BASELINE: Record<string, number> = {
  "packages/ui/src/App.tsx": 48,
  "packages/ui/src/ErrorBoundary.tsx": 7,
  "packages/ui/src/ansi.tsx": 6,
  "packages/ui/src/hydration.ts": 12,
  "packages/ui/src/panels/AgentInspectorModal.tsx": 4,
  "packages/ui/src/panels/AlertAuditDetail.tsx": 1,
  "packages/ui/src/panels/AlertsTabPanel.tsx": 18,
  "packages/ui/src/panels/BetTickerTabPanel.tsx": 12,
  "packages/ui/src/panels/BuildMatrixDrawer.tsx": 6,
  "packages/ui/src/panels/CustomersTabPanel.tsx": 36,
  "packages/ui/src/panels/GsliveGameLogSection.tsx": 16,
  "packages/ui/src/panels/LiveWagersTabPanel.tsx": 21,
  "packages/ui/src/panels/R2PipelineTabPanel.tsx": 37,
  "packages/ui/src/panels/RankingsTabPanel.tsx": 5,
  "packages/ui/src/panels/ReverseDnsForensicsCard.tsx": 4,
  "packages/ui/src/panels/ShiftHandoffModal.tsx": 6,
  "packages/ui/src/panels/SurveillanceTabPanel.tsx": 18,
  "packages/ui/src/panels/TerminalTabPanel.tsx": 14,
  "packages/ui/src/panels/ThresholdsPanel.tsx": 12,
  "packages/ui/src/panels/TicketInspectorPanel.tsx": 7,
  "packages/ui/src/panels/WireContractChip.tsx": 5,
};

describe("packages/ui rgba ratchet", () => {
  it("no file gains rgba()/hsl() literals (new code uses tint() of a token)", async () => {
    const over: string[] = [];
    for await (const f of new Glob("packages/ui/src/**/*.{ts,tsx}").scan(
      root,
    )) {
      const n = [...read(f).matchAll(/\b(?:rgba?|hsla?)\(\s*\d/gu)].length;
      if (n > (RGBA_BASELINE[f] ?? 0))
        over.push(`${f}: ${n} > ${RGBA_BASELINE[f] ?? 0}`);
    }
    expect(over).toEqual([]);
  });
});
