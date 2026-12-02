/**
 * @file tests/style_primitives_layout.test.ts
 * @description Round 4 panel migration onto `sd.primitive.style-primitives`:
 * `textTone()` / `flexRow()` / `flexColumn()` are value-identical to the inline bags they
 * replaced, and the migrated panels may not grow those duplicated bags back.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import {
  flexColumn,
  flexRow,
  textTone,
} from "../packages/ui/src/style_primitives.ts";

const root = resolve(import.meta.dir, "..");

/** Files migrated in Round 4, with the minimum primitive call sites each now carries. */
const MIGRATED: Record<string, number> = {
  "packages/ui/src/panels/R2PipelineTabPanel.tsx": 48,
  "packages/ui/src/panels/TicketInspectorPanel.tsx": 37,
  "packages/ui/src/panels/CustomersTabPanel.tsx": 19,
  "packages/ui/src/panels/AlertsTabPanel.tsx": 15,
  "packages/ui/src/panels/BetTickerTabPanel.tsx": 15,
  "packages/ui/src/panels/LiveWagersTabPanel.tsx": 15,
  "packages/ui/src/panels/ShiftHandoffModal.tsx": 14,
  "packages/ui/src/App.tsx": 2,
};

describe("layout/text primitives", () => {
  it("textTone() emits the token colour and only the given size/weight", () => {
    expect(textTone("--sd-text-muted")).toEqual({
      color: "var(--sd-text-muted)",
    });
    expect(textTone("--sd-text-muted", "11px")).toEqual({
      color: "var(--sd-text-muted)",
      fontSize: "11px",
    });
    expect(textTone("--sd-state-accent", undefined, 700)).toEqual({
      color: "var(--sd-state-accent)",
      fontWeight: 700,
    });
    expect(textTone("--sd-state-accent", "20px", 700)).toEqual({
      color: "var(--sd-state-accent)",
      fontSize: "20px",
      fontWeight: 700,
    });
  });

  it("flexRow() / flexColumn() emit exactly the replaced declarations", () => {
    expect(flexRow("8px")).toEqual({ display: "flex", gap: "8px" });
    expect(flexRow("6px", { center: true })).toEqual({
      display: "flex",
      alignItems: "center",
      gap: "6px",
    });
    expect(flexRow("8px", { wrap: true, center: true })).toEqual({
      display: "flex",
      alignItems: "center",
      flexWrap: "wrap",
      gap: "8px",
    });
    expect(flexColumn("20px")).toEqual({
      display: "flex",
      flexDirection: "column",
      gap: "20px",
    });
  });
});

/** Inline `style={{...}}` literals a primitive now expresses (the Round 4 codemod's patterns). */
function replaceableInlineBags(file: string): string[] {
  const src = readFileSync(resolve(root, file), "utf8");
  const sf = ts.createSourceFile(
    file,
    src,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const hits: string[] = [];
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
      const obj: Record<string, string> = {};
      let literal = o.properties.length > 0;
      for (const p of o.properties) {
        if (
          ts.isPropertyAssignment(p) &&
          ts.isIdentifier(p.name) &&
          (ts.isStringLiteral(p.initializer) ||
            ts.isNumericLiteral(p.initializer))
        )
          obj[p.name.text] = p.initializer.text;
        else literal = false;
      }
      const keys = Object.keys(obj).sort().join(",");
      const tokenColour = /^var\(--sd-[\w-]+\)$/u.test(obj.color ?? "");
      const isText =
        tokenColour &&
        [
          "color",
          "color,fontSize",
          "color,fontWeight",
          "color,fontSize,fontWeight",
        ].includes(keys);
      const isRow =
        obj.display === "flex" &&
        (obj.alignItems ?? "center") === "center" &&
        (obj.flexWrap ?? "wrap") === "wrap" &&
        [
          "display,gap",
          "alignItems,display,gap",
          "display,flexWrap,gap",
          "alignItems,display,flexWrap,gap",
        ].includes(keys);
      const isColumn =
        keys === "display,flexDirection,gap" && obj.flexDirection === "column";
      if (literal && (isText || isRow || isColumn))
        hits.push(
          `${file}:${sf.getLineAndCharacterOfPosition(o.getStart(sf)).line + 1}`,
        );
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return hits;
}

describe("migrated panels reuse sd.primitive.style-primitives", () => {
  for (const [file, min] of Object.entries(MIGRATED)) {
    it(`${file.replace("packages/ui/src/", "")}: no inline bag a primitive expresses; ≥${min} primitive calls`, () => {
      expect(replaceableInlineBags(file)).toEqual([]);
      const src = readFileSync(resolve(root, file), "utf8");
      expect(src).toMatch(/from "\.\.?\/(?:\.\.\/)?style_primitives\.ts"/u);
      const calls = [...src.matchAll(/\b(?:textTone|flexRow|flexColumn)\(/gu)]
        .length;
      expect(calls).toBeGreaterThanOrEqual(min);
    });
  }

  it("ShiftHandoffModal defines its KPI card and label once and uses them for all six cards", () => {
    const src = readFileSync(
      resolve(root, "packages/ui/src/panels/ShiftHandoffModal.tsx"),
      "utf8",
    );
    expect(src.match(/style=\{KPI_CARD\}/gu)).toHaveLength(6);
    expect(src.match(/style=\{KPI_LABEL\}/gu)).toHaveLength(6);
    expect(src.match(/var\(--sd-palette-ink-487\)/gu)).toHaveLength(1);
  });
});
