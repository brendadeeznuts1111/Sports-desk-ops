/**
 * @file tests/ui_inline_style_dupes.test.ts
 * @description Round 5 of `sd.primitive.style-primitives` across all of `packages/ui`:
 * - the new primitives emit exactly the declarations they replaced;
 * - no literal inline `style={{...}}` bag that a primitive expresses is left anywhere;
 * - package-wide ratchet on inline style objects / duplicate groups / duplicated sites;
 * - static display copy with product names lives only in `presentation_copy.ts`.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { UI_COPY } from "../packages/ui/src/presentation_copy.ts";
import {
  alignText,
  flexRow,
  monoText,
  plainLink,
  scrollX,
  scrollY,
  textSize,
  textWeight,
} from "../packages/ui/src/style_primitives.ts";

const root = resolve(import.meta.dir, "..");
const UI_FILES = [
  ...new Bun.Glob("packages/ui/src/**/*.tsx").scanSync(root),
].sort();

/**
 * Ceilings after Round 5 (upstream main before it: 750 objects, 86 groups, 268 sites).
 * Lower them when you remove more duplicates; never raise them.
 */
const CEILING = { objects: 472, groups: 18, sites: 38 } as const;

interface Bag {
  readonly site: string;
  readonly key: string;
  readonly literal: Record<string, string | number> | null;
}

function inlineBags(file: string): Bag[] {
  const sf = ts.createSourceFile(
    file,
    readFileSync(resolve(root, file), "utf8"),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const bags: Bag[] = [];
  const visit = (n: ts.Node): void => {
    if (
      ts.isJsxAttribute(n) &&
      n.name.getText(sf) === "style" &&
      n.initializer !== undefined &&
      ts.isJsxExpression(n.initializer) &&
      n.initializer.expression !== undefined &&
      ts.isObjectLiteralExpression(n.initializer.expression)
    ) {
      const o = n.initializer.expression;
      let literal: Record<string, string | number> | null =
        o.properties.length > 0 ? {} : null;
      for (const p of o.properties) {
        if (
          literal !== null &&
          ts.isPropertyAssignment(p) &&
          ts.isIdentifier(p.name) &&
          (ts.isStringLiteral(p.initializer) ||
            ts.isNumericLiteral(p.initializer))
        )
          literal[p.name.text] = ts.isNumericLiteral(p.initializer)
            ? Number(p.initializer.text)
            : p.initializer.text;
        else literal = null;
      }
      bags.push({
        site: `${file}:${sf.getLineAndCharacterOfPosition(o.getStart(sf)).line + 1}`,
        key: o.properties
          .map((p) => p.getText(sf).replace(/\s+/gu, " "))
          .sort()
          .join("; "),
        literal,
      });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return bags;
}

/** True when a primitive expresses this literal bag exactly (the Round 4 + 5 codemod shapes). */
function primitiveExpresses(o: Record<string, string | number>): boolean {
  const keys = Object.keys(o);
  const only = (allowed: readonly string[]): boolean =>
    keys.every((k) => allowed.includes(k));
  const tokenColour = /^var\(--sd-[\w-]+\)$/u.test(String(o.color ?? ""));
  const sizeOk = o.fontSize === undefined || typeof o.fontSize === "string";
  const weightOk =
    o.fontWeight === undefined || typeof o.fontWeight === "number";
  const text = tokenColour && sizeOk && weightOk;
  return (
    (text && only(["color", "fontSize", "fontWeight"])) ||
    (text &&
      o.textDecoration === "none" &&
      only(["color", "fontSize", "fontWeight", "textDecoration"])) ||
    (tokenColour &&
      sizeOk &&
      o.fontFamily === "var(--sd-font-mono)" &&
      only(["color", "fontFamily", "fontSize"])) ||
    ((o.display === "flex" || o.display === "inline-flex") &&
      typeof o.gap === "string" &&
      (o.alignItems ?? "center") === "center" &&
      (o.flexWrap ?? "wrap") === "wrap" &&
      (o.justifyContent ?? "space-between") === "space-between" &&
      only(["display", "gap", "alignItems", "flexWrap", "justifyContent"])) ||
    (o.display === "flex" &&
      o.flexDirection === "column" &&
      typeof o.gap === "string" &&
      only(["display", "flexDirection", "gap"])) ||
    (typeof o.fontSize === "string" &&
      weightOk &&
      only(["fontSize", "fontWeight"])) ||
    (typeof o.fontWeight === "number" && only(["fontWeight"])) ||
    (["left", "center", "right"].includes(String(o.textAlign)) &&
      only(["textAlign"])) ||
    (o.overflowX === "auto" && only(["overflowX"])) ||
    (o.overflowY === "auto" &&
      typeof o.maxHeight === "string" &&
      only(["overflowY", "maxHeight"]))
  );
}

const ALL_BAGS = UI_FILES.flatMap(inlineBags);

describe("Round 5 style primitives", () => {
  it("emit exactly the declarations they replace", () => {
    expect(monoText("--sd-text-muted")).toEqual({
      color: "var(--sd-text-muted)",
      fontFamily: "var(--sd-font-mono)",
    });
    expect(monoText("--sd-text-muted", "11px")).toEqual({
      color: "var(--sd-text-muted)",
      fontFamily: "var(--sd-font-mono)",
      fontSize: "11px",
    });
    expect(plainLink("--sd-state-accent")).toEqual({
      color: "var(--sd-state-accent)",
      textDecoration: "none",
    });
    expect(plainLink("--sd-state-accent", undefined, 600)).toEqual({
      color: "var(--sd-state-accent)",
      fontWeight: 600,
      textDecoration: "none",
    });
    expect(textSize("13px")).toEqual({ fontSize: "13px" });
    expect(textSize("16px", 700)).toEqual({
      fontSize: "16px",
      fontWeight: 700,
    });
    expect(textWeight(600)).toEqual({ fontWeight: 600 });
    expect(alignText("right")).toEqual({ textAlign: "right" });
    expect(scrollX()).toEqual({ overflowX: "auto" });
    expect(scrollY("240px")).toEqual({ maxHeight: "240px", overflowY: "auto" });
    expect(flexRow("8px", { inline: true, center: true })).toEqual({
      display: "inline-flex",
      alignItems: "center",
      gap: "8px",
    });
    expect(
      flexRow("10px", { wrap: true, center: true, between: true }),
    ).toEqual({
      display: "flex",
      alignItems: "center",
      flexWrap: "wrap",
      gap: "10px",
      justifyContent: "space-between",
    });
  });

  it("primitives stay token-only (no raw hex, no rgba())", () => {
    const src = readFileSync(
      resolve(root, "packages/ui/src/style_primitives.ts"),
      "utf8",
    ).replace(/\/\*[\s\S]*?\*\//gu, "");
    expect(src.match(/#[0-9a-f]{3,8}\b/giu)).toBeNull();
    expect(src.match(/\brgba?\(\s*\d/gu)).toBeNull();
  });
});

describe("packages/ui inline style bags", () => {
  it("no literal inline bag that a primitive expresses remains in any UI file", () => {
    const left = ALL_BAGS.filter(
      (b) => b.literal !== null && primitiveExpresses(b.literal),
    ).map((b) => `${b.site} { ${b.key} }`);
    expect(left).toEqual([]);
  });

  it(`ratchet: ≤${CEILING.objects} inline style objects, ≤${CEILING.groups} duplicate groups, ≤${CEILING.sites} duplicated sites`, () => {
    const groups = new Map<string, string[]>();
    for (const b of ALL_BAGS)
      (groups.get(b.key) ?? groups.set(b.key, []).get(b.key)!).push(b.site);
    const dup = [...groups.values()].filter((s) => s.length > 1);
    const sites = dup.reduce((n, s) => n + s.length, 0);
    expect(UI_FILES.length).toBeGreaterThan(30);
    expect(ALL_BAGS.length).toBeLessThanOrEqual(CEILING.objects);
    expect(dup.length).toBeLessThanOrEqual(CEILING.groups);
    expect(sites).toBeLessThanOrEqual(CEILING.sites);
  });

  it("byte-identical bags repeated in one file are defined once as a module constant", () => {
    const perFile = new Map<string, number>();
    for (const b of ALL_BAGS) {
      const k = `${b.site.slice(0, b.site.lastIndexOf(":"))}|${b.key}`;
      perFile.set(k, (perFile.get(k) ?? 0) + 1);
    }
    // Only bags that close over render-time values may repeat within a file.
    const repeated = [...perFile]
      .filter(([, n]) => n > 1)
      .map(([k]) => k.replace("packages/ui/src/", ""));
    expect(repeated).toEqual([
      'panels/BetTickerTabPanel.tsx|backgroundColor: active ? tint("--sd-state-accent", 14) : undefined; cursor: "pointer"',
      "panels/TicketInspectorPanel.tsx|color: clvEdgeTone(wager.clvCents); fontWeight: 700",
    ]);
  });
});

describe("presentation copy (packages/ui/src/presentation_copy.ts)", () => {
  const values = Object.entries(UI_COPY);

  it("is a frozen, string-only map", () => {
    expect(Object.isFrozen(UI_COPY)).toBe(true);
    expect(values.length).toBeGreaterThan(0);
    for (const [, v] of values) expect(typeof v).toBe("string");
  });

  it("each string lives only in the copy map and every entry is used", () => {
    const sources = UI_FILES.map(
      (f) => [f, readFileSync(resolve(root, f), "utf8")] as const,
    );
    for (const [key, value] of values) {
      const inline = sources
        .filter(([, s]) => s.includes(value))
        .map(([f]) => f);
      expect({ key, inline }).toEqual({ key, inline: [] });
      const used = sources.filter(([, s]) =>
        s.includes(`UI_COPY.${key}`),
      ).length;
      expect({ key, used: used > 0 }).toEqual({ key, used: true });
    }
  });

  it("keeps the exact current display strings (no renames in this slice)", () => {
    expect(UI_COPY.headerTitle).toBe("⚡ SportsDesk & Fantasy402 Operations");
    expect(UI_COPY.agentInspectorLinkTitle).toBe(
      "Open SportsDesk Agent Inspector",
    );
    expect(UI_COPY.buildMatrixInspectLinkLabel).toBe(
      "📁 Inspect in BookDeskOps ↗",
    );
  });
});
