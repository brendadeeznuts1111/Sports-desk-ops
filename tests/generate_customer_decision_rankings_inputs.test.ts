import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RankingInputShapeError,
  loadSuspectedBotDetail,
} from "../scripts/generate_customer_decision_rankings.ts";

const dir = mkdtempSync(join(tmpdir(), "ranking-inputs-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("generator bot-detail coverage (#220)", () => {
  test("a missing file is a declared missing input, not an empty list", async () => {
    const path = join(dir, "absent.json");
    const result = await loadSuspectedBotDetail(path);
    expect(result.rows).toEqual([]);
    expect(result.missing).toEqual({
      role: "suspectedBotDetail",
      path,
      reason: "FILE_NOT_FOUND",
    });
  });

  test("a file without detailRows or LIST fails loudly", async () => {
    const path = join(dir, "malformed.json");
    await Bun.write(path, JSON.stringify({ rows: [] }));
    await expect(loadSuspectedBotDetail(path)).rejects.toThrow(
      RankingInputShapeError,
    );
  });

  test("an empty array is recorded as zero usable rows", async () => {
    const path = join(dir, "empty.json");
    await Bun.write(path, JSON.stringify({ detailRows: [] }));
    const result = await loadSuspectedBotDetail(path);
    expect(result.missing?.reason).toBe("ZERO_USABLE_ROWS");
  });

  test("detailRows and LIST both load with no missing input", async () => {
    const a = join(dir, "detail.json");
    const b = join(dir, "list.json");
    await Bun.write(a, JSON.stringify({ detailRows: [{ CustomerID: "X1" }] }));
    await Bun.write(b, JSON.stringify({ LIST: [{ CustomerID: "X2" }] }));
    expect((await loadSuspectedBotDetail(a)).rows).toHaveLength(1);
    expect((await loadSuspectedBotDetail(b)).missing).toBeNull();
  });
});
