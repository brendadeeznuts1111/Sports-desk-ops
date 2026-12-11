import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as ts from "typescript";
import { BoardKeyTable } from "../lib/board_match_core.ts";
import { DodGateFailureError } from "../lib/bridge_and_channel_router.ts";
import { eventId } from "../design/domain-branded-types.ts";
import {
  BOARD_KEY_ABSENT,
  BOARD_ROW_UNINDEXED,
  createBoardProbeIndex,
  probeBoardKey,
  rebuildBoardProbeIndex,
  type BoardProbeIndex,
} from "../src/lib/board_probe_table.ts";
import {
  createXmlOddsFeedColumnStore,
  hydrateXmlOddsFeedIntoSoA,
  type XmlOddsFeedColumnStore,
} from "../src/lib/xml_feed_spine_hydrator.ts";

const ROOT = join(import.meta.dir, "..");

function storeOf(
  rows: ReadonlyArray<readonly [number, number, number]>,
): XmlOddsFeedColumnStore {
  const store = createXmlOddsFeedColumnStore(rows.length);
  rows.forEach(([event, market, line], row) => {
    store.eventId32Col[row] = event;
    store.packedComboKey15Col[row] = market;
    store.lineHundredthsI32Col[row] = line;
  });
  store.count = rows.length;
  return store;
}

function rowsOf(index: BoardProbeIndex, key: number): number[] {
  const start = index.keyRowStart[key]!;
  return Array.from(
    index.keyRows.subarray(start, start + index.keyRowCount[key]!),
  );
}

describe("createBoardProbeIndex", () => {
  test("sizes slots to nextPow2(max(1024, 2 * maxRows)) with stride 2", () => {
    for (const [maxRows, slots] of [
      [0, 1024],
      [10, 1024],
      [512, 1024],
      [513, 2048],
      [5000, 16384],
    ] as const) {
      const index = createBoardProbeIndex(maxRows);
      expect(index.slotMask + 1).toBe(slots);
      expect(index.slotWords32.length).toBe(slots * 2);
      expect(index.keyMarket15).toBeInstanceOf(Uint16Array);
      expect(index.keyRows.length).toBe(maxRows);
    }
  });

  test("rejects a bad size with DodGateFailureError", () => {
    expect(() => createBoardProbeIndex(-1)).toThrow(DodGateFailureError);
    expect(() => createBoardProbeIndex(1.5)).toThrow(DodGateFailureError);
  });
});

describe("rebuildBoardProbeIndex + probeBoardKey", () => {
  test("one key per (event, market); alternate lines share a CSR range in document order", () => {
    const store = storeOf([
      [100, 7, 350],
      [100, 8, 4150],
      [100, 7, 400],
      [200, 7, 250],
      [100, 7, 450],
    ]);
    const index = createBoardProbeIndex(8);
    rebuildBoardProbeIndex(index, store);
    expect(index.keyCount).toBe(3);
    expect(index.duplicateKeyCount).toBe(2);
    expect(index.missingEventIdCount).toBe(0);
    expect(index.indexedRowCount).toBe(5);
    const spread = probeBoardKey(index, 100, 7);
    expect(rowsOf(index, spread)).toEqual([0, 2, 4]);
    expect(rowsOf(index, probeBoardKey(index, 100, 8))).toEqual([1]);
    expect(rowsOf(index, probeBoardKey(index, 200, 7))).toEqual([3]);
    expect(probeBoardKey(index, 200, 8)).toBe(BOARD_KEY_ABSENT);
    expect(probeBoardKey(index, 300, 7)).toBe(BOARD_KEY_ABSENT);
    expect(Array.from(index.rowKeyIndex.subarray(0, 5))).toEqual([
      spread,
      probeBoardKey(index, 100, 8),
      spread,
      probeBoardKey(index, 200, 7),
      spread,
    ]);
  });

  test("an EventId probes like its raw column value, and the market key is masked to 15 bits", () => {
    const store = storeOf([[0xffff_fff0, 0x7fff, 100]]);
    const index = createBoardProbeIndex(1);
    rebuildBoardProbeIndex(index, store);
    expect(probeBoardKey(index, eventId(0xffff_fff0), 0x7fff)).toBe(0);
    expect(probeBoardKey(index, 0xffff_fff0, 0xffff)).toBe(0);
  });

  test("keys that collide on a slot probe linearly and stay distinct", () => {
    const index = createBoardProbeIndex(16);
    const mask = index.slotMask;
    const target = BoardKeyTable.hash(1, 5) & mask;
    const colliding: number[] = [1];
    for (let event = 2; colliding.length < 4; event++) {
      if ((BoardKeyTable.hash(event, 5) & mask) === target)
        colliding.push(event);
    }
    const store = storeOf(colliding.map((event, i) => [event, 5, i] as const));
    rebuildBoardProbeIndex(index, store);
    expect(index.keyCount).toBe(4);
    colliding.forEach((event, row) => {
      expect(rowsOf(index, probeBoardKey(index, event, 5))).toEqual([row]);
    });
    // Same event under another market is a different key even when the slot collides.
    expect(probeBoardKey(index, colliding[0]!, 6)).toBe(BOARD_KEY_ABSENT);
  });

  test("rows without an event id are counted, not indexed", () => {
    const store = storeOf([
      [0, 7, 100],
      [100, 7, 200],
      [0, 8, 300],
    ]);
    const index = createBoardProbeIndex(4);
    rebuildBoardProbeIndex(index, store);
    expect(index.missingEventIdCount).toBe(2);
    expect(index.keyCount).toBe(1);
    expect(index.indexedRowCount).toBe(1);
    expect(index.rowKeyIndex[0]).toBe(BOARD_ROW_UNINDEXED);
    expect(probeBoardKey(index, 0, 7)).toBe(BOARD_KEY_ABSENT);
  });

  test("a store larger than maxRows throws and the index never grows", () => {
    const index = createBoardProbeIndex(2);
    const slotsBefore = index.slotWords32;
    expect(() =>
      rebuildBoardProbeIndex(
        index,
        storeOf([
          [1, 1, 0],
          [2, 1, 0],
          [3, 1, 0],
        ]),
      ),
    ).toThrow(DodGateFailureError);
    expect(index.slotWords32).toBe(slotsBefore);
    expect(index.keyRows.length).toBe(2);
  });

  test("a rebuild replaces the previous board entirely", () => {
    const index = createBoardProbeIndex(4);
    rebuildBoardProbeIndex(
      index,
      storeOf([
        [1, 1, 0],
        [2, 1, 0],
      ]),
    );
    rebuildBoardProbeIndex(index, storeOf([[3, 1, 0]]));
    expect(index.keyCount).toBe(1);
    expect(probeBoardKey(index, 1, 1)).toBe(BOARD_KEY_ABSENT);
    expect(probeBoardKey(index, 3, 1)).toBe(0);
    expect(index.sourceRowCount).toBe(1);
  });

  test("a full board stays at or below 50% load and every key resolves", () => {
    const maxRows = 4096;
    const store = createXmlOddsFeedColumnStore(maxRows);
    for (let row = 0; row < maxRows; row++) {
      store.eventId32Col[row] = 1 + row * 7919;
      store.packedComboKey15Col[row] = row & 0x7fff;
    }
    store.count = maxRows;
    const index = createBoardProbeIndex(maxRows);
    rebuildBoardProbeIndex(index, store);
    expect(index.keyCount).toBe(maxRows);
    expect(index.keyCount / (index.slotMask + 1)).toBeLessThanOrEqual(0.5);
    for (let row = 0; row < maxRows; row++) {
      expect(
        probeBoardKey(
          index,
          store.eventId32Col[row]!,
          store.packedComboKey15Col[row]!,
        ),
      ).toBe(index.rowKeyIndex[row]!);
    }
  });

  test("indexes a store hydrated from XML", () => {
    const store = createXmlOddsFeedColumnStore(4);
    hydrateXmlOddsFeedIntoSoA(
      new TextEncoder().encode(
        '<feed><event id="11" sport="FOOTBALL" subSport="NFL" line="-3.5"/><event id="11" sport="FOOTBALL" subSport="NFL" line="-4.5"/><event sport="FOOTBALL" line="1.5"/></feed>',
      ),
      store,
      () => 1,
    );
    const index = createBoardProbeIndex(4);
    rebuildBoardProbeIndex(index, store);
    expect(index.keyCount).toBe(1);
    expect(index.duplicateKeyCount).toBe(1);
    expect(index.missingEventIdCount).toBe(1);
    expect(
      rowsOf(index, probeBoardKey(index, 11, store.packedComboKey15Col[0]!)),
    ).toEqual([0, 1]);
  });
});

describe("Tier-0 purity", () => {
  /** Calls permitted inside probe and per-row loops: integer helpers and typed-array reads only. */
  const ALLOWED_CALLS = new Set([
    "BoardKeyTable.hash",
    "probeBoardKey",
    "isXmlOddsLineUnknown",
    "pushDelta",
    "lineOf",
    "Math.min",
  ]);

  function violations(sf: ts.SourceFile, node: ts.Node): string[] {
    const found: string[] = [];
    const visit = (n: ts.Node): void => {
      if (ts.isNewExpression(n)) found.push(`new ${n.expression.getText(sf)}`);
      else if (ts.isObjectLiteralExpression(n)) found.push("object literal");
      else if (ts.isArrayLiteralExpression(n)) found.push("array literal");
      else if (
        ts.isTemplateExpression(n) ||
        ts.isNoSubstitutionTemplateLiteral(n)
      )
        found.push("template string");
      else if (ts.isStringLiteral(n)) found.push(`string ${n.text}`);
      else if (ts.isArrowFunction(n) || ts.isFunctionExpression(n))
        found.push("closure");
      else if (ts.isSpreadElement(n)) found.push("spread");
      else if (ts.isCallExpression(n)) {
        const callee = n.expression.getText(sf);
        if (!ALLOWED_CALLS.has(callee)) found.push(`call ${callee}`);
      }
      ts.forEachChild(n, visit);
    };
    visit(node);
    return found;
  }

  function functionsOf(path: string): {
    readonly sf: ts.SourceFile;
    readonly fns: ReadonlyMap<string, ts.FunctionDeclaration>;
  } {
    const source = readFileSync(join(ROOT, path), "utf8");
    const sf = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
    const fns = new Map<string, ts.FunctionDeclaration>();
    sf.forEachChild((node) => {
      if (ts.isFunctionDeclaration(node) && node.name)
        fns.set(node.name.text, node);
    });
    return { sf, fns };
  }

  function loopsOf(node: ts.Node): ts.IterationStatement[] {
    const loops: ts.IterationStatement[] = [];
    const visit = (n: ts.Node): void => {
      if (ts.isForStatement(n)) loops.push(n);
      ts.forEachChild(n, visit);
    };
    visit(node);
    return loops;
  }

  test("probeBoardKey allocates nothing", () => {
    const { sf, fns } = functionsOf("src/lib/board_probe_table.ts");
    expect(violations(sf, fns.get("probeBoardKey")!.body!)).toEqual([]);
  });

  test("rebuild and diff per-row loops allocate nothing", () => {
    for (const [path, name] of [
      ["src/lib/board_probe_table.ts", "rebuildBoardProbeIndex"],
      ["src/lib/board_delta.ts", "diffBoardSnapshots"],
      ["src/lib/board_delta.ts", "pushDelta"],
    ] as const) {
      const { sf, fns } = functionsOf(path);
      const fn = fns.get(name)!;
      const loops = loopsOf(fn.body!);
      const targets =
        name === "pushDelta" ? [fn.body!] : loops.map((loop) => loop.statement);
      expect(targets.length).toBeGreaterThan(0);
      for (const target of targets)
        expect([name, violations(sf, target)]).toEqual([name, []]);
    }
  });
});
