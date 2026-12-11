import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as ts from "typescript";
import {
  BOARD_EMPTY_ROW,
  BoardKeyTable,
  BoardMatchCore,
  BoardMatchCoreError,
  GRADE_LOSS,
  GRADE_PUSH,
  GRADE_UNKNOWN,
  GRADE_WIN,
} from "../lib/board_match_core.ts";

const SOURCE_PATH = join(import.meta.dir, "..", "lib", "board_match_core.ts");

function errorCode(fn: () => unknown): string | null {
  try {
    fn();
  } catch (error) {
    return error instanceof BoardMatchCoreError
      ? error.code
      : "not-board-error";
  }
  return null;
}

function bits(flags: Uint32Array, count: number): number[] {
  const out: number[] = [];
  for (let row = 0; row < count; row++) {
    if (BoardMatchCore.isBitSet(flags, row)) out.push(row);
  }
  return out;
}

describe("BoardKeyTable", () => {
  test("sizes to a power of two at no more than 50% load", () => {
    for (const [entries, slots] of [
      [0, 2],
      [1, 2],
      [2, 4],
      [3, 8],
      [1000, 2048],
      [1024, 2048],
      [1025, 4096],
    ] as const) {
      const table = BoardKeyTable.create(entries);
      expect(table.mask + 1).toBe(slots);
      expect(table.keys.length).toBe(slots * 2);
      expect(table.rows.length).toBe(slots);
      expect(table.maxSize).toBe(slots / 2);
      expect(table.maxSize).toBeGreaterThanOrEqual(entries);
      expect(
        Array.from(table.rows).every((row) => row === BOARD_EMPTY_ROW),
      ).toBe(true);
    }
  });

  test("finds what it stored, including the (0, 0) key, and misses what it did not", () => {
    const table = BoardKeyTable.create(4);
    BoardKeyTable.insert(table, 0, 0, 0);
    BoardKeyTable.insert(table, 7, 3, 1);
    BoardKeyTable.insert(table, 0xffff_ffff, 0xffff_ffff, 2);
    expect(BoardKeyTable.find(table, 0, 0)).toBe(0);
    expect(BoardKeyTable.find(table, 7, 3)).toBe(1);
    expect(BoardKeyTable.find(table, 0xffff_ffff, 0xffff_ffff)).toBe(2);
    expect(BoardKeyTable.find(table, 3, 7)).toBe(BOARD_EMPTY_ROW);
    expect(BoardKeyTable.find(table, 7, 4)).toBe(BOARD_EMPTY_ROW);
    expect(table.size).toBe(3);
  });

  test("keys are unsigned 32-bit words: -1 and 0xffffffff are the same key", () => {
    const table = BoardKeyTable.create(1);
    BoardKeyTable.insert(table, -1, 5, 0);
    expect(BoardKeyTable.find(table, 0xffff_ffff, 5)).toBe(0);
  });

  test("fails closed on a duplicate key, past 50% load, and on bad sizes or rows", () => {
    const table = BoardKeyTable.create(2);
    BoardKeyTable.insert(table, 1, 1, 0);
    expect(errorCode(() => BoardKeyTable.insert(table, 1, 1, 9))).toBe(
      "ERR_BOARD_DUPLICATE_KEY",
    );
    BoardKeyTable.insert(table, 2, 2, 1);
    expect(table.size).toBe(table.maxSize);
    expect(errorCode(() => BoardKeyTable.insert(table, 3, 3, 2))).toBe(
      "ERR_BOARD_TABLE_FULL",
    );
    expect(BoardKeyTable.find(table, 3, 3)).toBe(BOARD_EMPTY_ROW);
    expect(errorCode(() => BoardKeyTable.create(-1))).toBe(
      "ERR_BOARD_TABLE_CAPACITY",
    );
    expect(errorCode(() => BoardKeyTable.create(1.5))).toBe(
      "ERR_BOARD_TABLE_CAPACITY",
    );
    expect(errorCode(() => BoardKeyTable.create(2 ** 30))).toBe(
      "ERR_BOARD_TABLE_CAPACITY",
    );
    const other = BoardKeyTable.create(2);
    expect(errorCode(() => BoardKeyTable.insert(other, 1, 1, -1))).toBe(
      "ERR_BOARD_TABLE_CAPACITY",
    );
  });

  test("ten thousand random keys all resolve through linear probing", () => {
    const count = 10_000;
    const events = new Uint32Array(count);
    const markets = new Uint32Array(count);
    let seed = 0x1234_5678;
    const next = () => {
      seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
      return seed;
    };
    for (let row = 0; row < count; row++) {
      events[row] = next();
      markets[row] = row;
    }
    const table = BoardKeyTable.fromColumns(events, markets, count);
    expect(table.size).toBe(count);
    expect(table.size).toBeLessThanOrEqual(table.maxSize);
    for (let row = 0; row < count; row++) {
      expect(BoardKeyTable.find(table, events[row]!, markets[row]!)).toBe(row);
    }
    expect(BoardKeyTable.find(table, events[0]!, count + 1)).toBe(
      BOARD_EMPTY_ROW,
    );
  });

  test("fromColumns rejects short columns and duplicate rows", () => {
    expect(
      errorCode(() =>
        BoardKeyTable.fromColumns(new Uint32Array(1), new Uint32Array(2), 2),
      ),
    ).toBe("ERR_BOARD_COLUMN_LENGTH");
    expect(
      errorCode(() =>
        BoardKeyTable.fromColumns(
          new Uint32Array([4, 4]),
          new Uint32Array([9, 9]),
          2,
        ),
      ),
    ).toBe("ERR_BOARD_DUPLICATE_KEY");
  });
});

describe("BoardKeyTable.fnv1a64Into", () => {
  const encoder = new TextEncoder();
  const reference = (bytes: Uint8Array): bigint => {
    let hash = 0xcbf29ce484222325n;
    for (const byte of bytes) {
      hash ^= BigInt(byte);
      hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
    }
    return hash;
  };
  const words = (bytes: Uint8Array, start = 0, end = bytes.length): bigint => {
    const out = new Uint32Array(4);
    BoardKeyTable.fnv1a64Into(bytes, start, end, out, 2);
    expect(out[0]).toBe(0);
    expect(out[1]).toBe(0);
    return (BigInt(out[3]!) << 32n) | BigInt(out[2]!);
  };

  test("matches the published FNV-1a 64 vectors", () => {
    expect(words(encoder.encode(""))).toBe(0xcbf29ce484222325n);
    expect(words(encoder.encode("a"))).toBe(0xaf63dc4c8601ec8cn);
    expect(words(encoder.encode("foobar"))).toBe(0x85944171f73967e8n);
  });

  test("matches a BigInt reference over arbitrary bytes and sub-ranges", () => {
    const bytes = new Uint8Array(512);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 131 + 7) & 0xff;
    for (const [start, end] of [
      [0, 512],
      [3, 4],
      [17, 300],
      [255, 256],
    ] as const) {
      expect(words(bytes, start, end)).toBe(
        reference(bytes.subarray(start, end)),
      );
    }
  });
});

describe("BoardMatchCore grading", () => {
  test("totals: over/under win, lose and push on integer hundredths", () => {
    const lines = new Int32Array([4150, 4150, 4150, 4200, 4150, 4150]);
    const totals = new Int32Array([4200, 4100, 4200, 4200, 4100, 4200]);
    const sides = new Int8Array([1, 1, -1, 1, -1, 0]);
    const out = new Uint8Array(6);
    BoardMatchCore.gradeTotalsInto(lines, totals, sides, undefined, out, 6);
    expect(Array.from(out)).toEqual([
      GRADE_WIN,
      GRADE_LOSS,
      GRADE_LOSS,
      GRADE_PUSH,
      GRADE_WIN,
      GRADE_UNKNOWN,
    ]);
  });

  test("spreads: margin + line decides cover, loss or push", () => {
    const lines = new Int32Array([-350, -350, 300, -300, 350]);
    const margins = new Int32Array([400, 300, -200, 300, -400]);
    const out = new Uint8Array(5);
    BoardMatchCore.gradeSpreadsInto(lines, margins, undefined, out, 5);
    expect(Array.from(out)).toEqual([
      GRADE_WIN,
      GRADE_LOSS,
      GRADE_WIN,
      GRADE_PUSH,
      GRADE_LOSS,
    ]);
  });

  test("a row whose line unit is unknown grades unknown, never against the 0 sentinel", () => {
    const unknown = new Uint32Array(1);
    BoardMatchCore.setBit(unknown, 1);
    const out = new Uint8Array(2);
    BoardMatchCore.gradeSpreadsInto(
      new Int32Array([-350, 0]),
      new Int32Array([400, 100]),
      unknown,
      out,
      2,
    );
    expect(Array.from(out)).toEqual([GRADE_WIN, GRADE_UNKNOWN]);
    BoardMatchCore.gradeTotalsInto(
      new Int32Array([4150, 0]),
      new Int32Array([4200, 100]),
      new Int8Array([1, 1]),
      unknown,
      out,
      2,
    );
    expect(Array.from(out)).toEqual([GRADE_WIN, GRADE_UNKNOWN]);
  });

  test("short columns fail closed instead of reading past the slice", () => {
    expect(
      errorCode(() =>
        BoardMatchCore.gradeSpreadsInto(
          new Int32Array(2),
          new Int32Array(1),
          undefined,
          new Uint8Array(2),
          2,
        ),
      ),
    ).toBe("ERR_BOARD_COLUMN_LENGTH");
  });
});

describe("BoardMatchCore line moves and price alerts", () => {
  const previousEvents = new Uint32Array([100, 100, 200, 300]);
  const previousMarkets = new Uint32Array([1, 2, 1, 1]);
  const previousLines = new Int32Array([-350, 4150, 250, 700]);
  const previousUnknown = new Uint32Array(1);
  BoardMatchCore.setBit(previousUnknown, 3);
  const previous = BoardKeyTable.fromColumns(
    previousEvents,
    previousMarkets,
    4,
  );

  test("reports per-key deltas and flags moves at or past the threshold", () => {
    const events = new Uint32Array([100, 100, 200, 300, 400]);
    const markets = new Uint32Array([1, 2, 1, 1, 1]);
    const lines = new Int32Array([-300, 4100, 250, 650, 100]);
    const deltas = new Int32Array(5);
    const moved = new Uint32Array(1);
    const count = BoardMatchCore.lineMovesInto(
      previous,
      previousLines,
      previousUnknown,
      events,
      markets,
      lines,
      undefined,
      5,
      50,
      deltas,
      moved,
    );
    expect(Array.from(deltas)).toEqual([50, -50, 0, 0, 0]);
    expect(count).toBe(2);
    expect(bits(moved, 5)).toEqual([0, 1]);
  });

  test("an unknown current line is skipped and a sub-threshold delta is not flagged", () => {
    const unknown = new Uint32Array(1);
    BoardMatchCore.setBit(unknown, 0);
    const deltas = new Int32Array(2);
    const moved = new Uint32Array(1);
    const count = BoardMatchCore.lineMovesInto(
      previous,
      previousLines,
      undefined,
      new Uint32Array([100, 100]),
      new Uint32Array([1, 2]),
      new Int32Array([-100, 4140]),
      unknown,
      2,
      50,
      deltas,
      moved,
    );
    expect(Array.from(deltas)).toEqual([0, -10]);
    expect(count).toBe(0);
    expect(bits(moved, 2)).toEqual([]);
  });

  test("price alerts fire at or past their threshold in their direction only", () => {
    const alerts = BoardKeyTable.fromColumns(
      new Uint32Array([100, 200]),
      new Uint32Array([1, 1]),
      2,
    );
    const thresholds = new Int32Array([-105, 150]);
    const directions = new Int8Array([1, -1]);
    const fired = new Uint32Array(1);
    const count = BoardMatchCore.priceAlertsInto(
      alerts,
      thresholds,
      directions,
      new Uint32Array([100, 100, 200, 200, 300]),
      new Uint32Array([1, 1, 1, 1, 1]),
      new Int32Array([-105, -110, 160, 150, -500]),
      5,
      fired,
    );
    expect(count).toBe(2);
    expect(bits(fired, 5)).toEqual([0, 3]);
  });
});

describe("hot path purity", () => {
  const source = readFileSync(SOURCE_PATH, "utf8");
  const sf = ts.createSourceFile(
    SOURCE_PATH,
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  /** Methods that run per probe or per row, checked in full. */
  const HOT_METHODS = new Set([
    "hash",
    "find",
    "isBitSet",
    "setBit",
    "fnv1a64Into",
  ]);
  /** Methods whose per-row loop bodies are checked (their length guards run once per call). */
  const LOOP_METHODS = new Set([
    "gradeTotalsInto",
    "gradeSpreadsInto",
    "lineMovesInto",
    "priceAlertsInto",
  ]);
  const ALLOWED_CALLS = new Set([
    "Math.imul",
    "BoardKeyTable.hash",
    "BoardKeyTable.find",
    "BoardMatchCore.isBitSet",
    "BoardMatchCore.setBit",
  ]);

  function violations(node: ts.Node): string[] {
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

  const methods = new Map<string, ts.MethodDeclaration>();
  sf.forEachChild((node) => {
    if (!ts.isClassDeclaration(node)) return;
    for (const member of node.members) {
      if (ts.isMethodDeclaration(member) && ts.isIdentifier(member.name)) {
        methods.set(member.name.text, member);
      }
    }
  });

  test("per-probe methods allocate nothing and call only integer helpers", () => {
    for (const name of HOT_METHODS) {
      const method = methods.get(name);
      expect(method).toBeDefined();
      expect([name, violations(method!.body!)]).toEqual([name, []]);
    }
  });

  test("per-row loop bodies allocate nothing", () => {
    for (const name of LOOP_METHODS) {
      const method = methods.get(name);
      expect(method).toBeDefined();
      const loops: ts.ForStatement[] = [];
      const collect = (n: ts.Node): void => {
        if (ts.isForStatement(n)) loops.push(n);
        ts.forEachChild(n, collect);
      };
      collect(method!.body!);
      expect(loops.length).toBeGreaterThan(0);
      for (const loop of loops) {
        expect([name, violations(loop.statement)]).toEqual([name, []]);
      }
    }
  });

  test("the module is pure: no imports, no Map/Set, no Bun or Node APIs", () => {
    expect(sf.statements.some((s) => ts.isImportDeclaration(s))).toBe(false);
    expect(source).not.toMatch(/\bnew\s+(Map|Set|WeakMap|WeakSet)\b/);
    expect(source).not.toMatch(/\bBun\.|\bprocess\.|\brequire\(/);
  });
});
