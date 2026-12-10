import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetArtifactCache } from "../lib/artifact_cache.ts";
import { startServer } from "../services/sportsdesk_webview_server.ts";

/**
 * `/api/live-wagers` defaults to the live feed (#70): unset `source` means `live`, which needs a
 * portal session and answers 503 without one. A test that means the paste or the capture has to
 * name `source=auto` — the documented fallback — instead of relying on the old default.
 */
function withSource(path: string, source: "auto" | "live" | "file"): string {
  return `${path}${path.includes("?") ? "&" : "?"}source=${source}`;
}

describe("GET /api/live-wagers", () => {
  // The sanitized partial fixture, served from a temp dir: a developer's gitignored
  // data/bet-ticker.json or local data/live-wagers.json would otherwise win the selection and
  // change every answer here.
  let dir: string;
  let server: ReturnType<typeof startServer>;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "live-wagers-paste-"));
    await Bun.write(
      join(dir, "live-wagers.json"),
      Bun.file(join(import.meta.dir, "fixtures/live-wagers.partial.json")),
    );
    server = startServer({
      port: 0,
      hostname: "127.0.0.1",
      development: false,
      wagerListDir: dir,
    });
  });

  afterAll(() => {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });

  // These tests are about the paste and the capture, not the live feed.
  const get = (path: string) =>
    fetch(`${server.url}${withSource(path, "auto")}`);

  test("serves every row of the paste", async () => {
    const res = await get("api/live-wagers");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      summary: { count: number };
      wagers: unknown[];
    };
    expect(body.wagers.length).toBe(body.summary.count);
    expect(body.summary.count).toBeGreaterThan(0);
  });

  test("reports the whole list alongside any filtered view", async () => {
    const body = (await (await get("api/live-wagers?writer=alert")).json()) as {
      all: { count: number };
      summary: { count: number };
    };
    expect(body.all.count).toBeGreaterThan(body.summary.count);
  });

  test("filters by writer and type without inventing values", async () => {
    const base = (await (await get("api/live-wagers")).json()) as {
      wagers: Array<{ writer: string; wagerType: string }>;
    };
    const writer = base.wagers[0]?.writer;
    expect(writer).toBeDefined();
    const filtered = (await (
      await get(`api/live-wagers?writer=${writer}`)
    ).json()) as {
      wagers: Array<{ writer: string }>;
      summary: { count: number };
    };
    expect(filtered.wagers.every((w) => w.writer === writer)).toBe(true);
    expect(filtered.summary.count).toBe(filtered.wagers.length);

    const none = (await (await get("api/live-wagers?type=NOPE")).json()) as {
      summary: { count: number };
    };
    expect(none.summary.count).toBe(0);
  });

  test("states where the rows came from and whether the list is complete", async () => {
    const res = await get("api/live-wagers");
    const body = (await res.json()) as {
      provenance?: {
        source: string;
        observedAt: string | null;
        captureNote: string | null;
        partial: boolean;
      };
    };

    // Never absent: a count without provenance reads as "the ticker showed this many".
    expect(body.provenance).toBeDefined();
    expect(typeof body.provenance?.source).toBe("string");
    expect(body.provenance?.source.length).toBeGreaterThan(0);
    expect(typeof body.provenance?.partial).toBe("boolean");

    // The committed salvage says it is a subset, both in the flag and in its own note.
    expect(body.provenance?.partial).toBe(true);
    expect(body.provenance?.captureNote ?? "").toContain("subset");
    expect(body.provenance?.observedAt).toBeNull();
  });

  test("an unset source is the live feed, not the paste", async () => {
    const res = await fetch(`${server.url}api/live-wagers`);
    // Tests carry no portal session, so the live read refuses rather than quietly serving the
    // paste as if it were live; with a session it would answer 200 from the live feed. Either
    // way the mode says live, which is the part of #70 this test pins.
    expect([200, 503]).toContain(res.status);
    const body = (await res.json()) as { live?: { mode?: string } };
    expect(body.live?.mode).toBe("live");
  });

  test("source=file reads the paste and never the live feed", async () => {
    const res = await fetch(
      `${server.url}${withSource("api/live-wagers", "file")}`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { live?: { mode?: string } };
    expect(body.live?.mode).toBe("file");
  });

  test("an unknown source is refused with 400", async () => {
    const res = await fetch(`${server.url}api/live-wagers?source=bogus`);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toContain("source must be auto, live or file");
  });
});

describe("GET /api/live-wagers source selection", () => {
  const row = (wagerNumber: number) => ({
    WagerNumber: wagerNumber,
    TicketWriter: "GSLIVE",
    WagerType: "S",
  });
  const list = (observedAt: string | null, ...numbers: number[]) => ({
    source: "test",
    observedAt,
    LIST: numbers.map(row),
  });

  type Body = {
    error?: string;
    wagers?: Array<{ wagerNumber: number }>;
    provenance?: { observedAt: string | null };
    freshness?: {
      asOf: string;
      asOfFrom: string;
      ageSeconds?: number;
      stale: boolean;
    };
    skipped?: Array<{ path: string; reason: string }>;
  };

  let dir: string;
  let server: ReturnType<typeof startServer>;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "live-wagers-"));
    server = startServer({
      port: 0,
      hostname: "127.0.0.1",
      development: false,
      wagerListDir: dir,
    });
  });

  afterAll(() => {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
    resetArtifactCache();
  });

  // Explicit monotonic mtime per write prevents coarse-tick mtime collisions across
  // same-length JSON rewrites in `cachedJsonFile`.
  let nextMtimeMs = Date.parse("2026-11-01T12:00:00Z");

  const reset = () => {
    rmSync(join(dir, "bet-ticker.json"), { force: true });
    rmSync(join(dir, "live-wagers.json"), { force: true });
    resetArtifactCache();
  };
  const write = async (name: string, body: unknown, mtime?: Date) => {
    const filePath = join(dir, name);
    await Bun.write(
      filePath,
      typeof body === "string" ? body : JSON.stringify(body),
    );
    const ts = mtime ?? new Date((nextMtimeMs += 1000));
    utimesSync(filePath, ts, ts);
  };
  const get = async (path = "api/live-wagers") => {
    const res = await fetch(`${server.url}${withSource(path, "auto")}`);
    return { status: res.status, body: (await res.json()) as Body };
  };

  test("both absent answers 404 with nothing skipped", async () => {
    reset();
    const { status, body } = await get();
    expect(status).toBe(404);
    expect(body.skipped).toEqual([]);
  });

  test("a newer paste beats an older capture", async () => {
    reset();
    await write("bet-ticker.json", list("2026-11-01T10:00:00Z", 1));
    await write("live-wagers.json", list("2026-11-01T12:00:00Z", 2));
    const { status, body } = await get();
    expect(status).toBe(200);
    expect(body.wagers?.map((w) => w.wagerNumber)).toEqual([2]);
    expect(body.skipped).toEqual([
      {
        path: "data/bet-ticker.json",
        reason: "older than data/live-wagers.json",
      },
    ]);
  });

  test("equal observation times prefer the capture", async () => {
    const tiedAt = "2026-11-01T12:00:00Z";
    const tiedMtime = new Date(tiedAt);

    reset();
    await write("bet-ticker.json", list(tiedAt, 1), tiedMtime);
    await write("live-wagers.json", list(tiedAt, 2), tiedMtime);
    const tied = await get();
    expect(tied.body.wagers?.map((w) => w.wagerNumber)).toEqual([1]);
    expect(tied.body.skipped).toEqual([
      {
        path: "data/live-wagers.json",
        reason: "older than data/bet-ticker.json",
      },
    ]);

    // Even when the paste file has a newer mtime, equal recorded observation times still prefer the capture.
    reset();
    await write("bet-ticker.json", list(tiedAt, 1), tiedMtime);
    await write(
      "live-wagers.json",
      list(tiedAt, 2),
      new Date(tiedMtime.getTime() + 60_000),
    );
    const pasteNewerMtime = await get();
    expect(pasteNewerMtime.body.wagers?.map((w) => w.wagerNumber)).toEqual([1]);

    // Equal mtimes on undated files also prefer the capture.
    reset();
    await write("bet-ticker.json", list(null, 1), tiedMtime);
    await write("live-wagers.json", list(null, 2), tiedMtime);
    const undatedTie = await get();
    expect(undatedTie.body.wagers?.map((w) => w.wagerNumber)).toEqual([1]);
  });

  test("a capture without a LIST array falls back to the paste", async () => {
    reset();
    await write("bet-ticker.json", { source: "test", rows: [row(1)] });
    await write("live-wagers.json", list(null, 2));
    const { status, body } = await get();
    expect(status).toBe(200);
    expect(body.wagers?.map((w) => w.wagerNumber)).toEqual([2]);
    expect(body.skipped).toEqual([
      { path: "data/bet-ticker.json", reason: "no LIST array" },
    ]);
  });

  test("invalid JSON falls back instead of answering 500", async () => {
    reset();
    await write("bet-ticker.json", "{ not json");
    await write("live-wagers.json", list(null, 2));
    const { status, body } = await get();
    expect(status).toBe(200);
    expect(body.wagers?.map((w) => w.wagerNumber)).toEqual([2]);
    expect(body.skipped).toEqual([
      { path: "data/bet-ticker.json", reason: "invalid JSON" },
    ]);

    // With nothing valid left, the 404 still says why.
    rmSync(join(dir, "live-wagers.json"));
    const missing = await get();
    expect(missing.status).toBe(404);
    expect(missing.body.skipped).toEqual([
      { path: "data/bet-ticker.json", reason: "invalid JSON" },
    ]);
  });

  test("an old file is stale, dated by its mtime when it records no time", async () => {
    reset();
    const twoHoursAgo = new Date(Date.now() - 2 * 3600 * 1000);
    await write("live-wagers.json", list(null, 2), twoHoursAgo);
    const { body } = await get();
    expect(body.freshness?.asOfFrom).toBe("file-mtime");
    expect(body.freshness?.stale).toBe(true);
    expect(Date.parse(body.freshness?.asOf ?? "")).toBeLessThanOrEqual(
      Date.now() - 7200 * 1000,
    );
  });

  test("a fresh capture is not stale, dated by its own observedAt", async () => {
    reset();
    const observedAt = new Date(Date.now() - 60 * 1000).toISOString();
    await write("bet-ticker.json", list(observedAt, 1));
    const { body } = await get();
    expect(body.freshness?.asOfFrom).toBe("artifact");
    expect(body.freshness?.asOf).toBe(observedAt);
    expect(body.freshness?.stale).toBe(false);
  });

  test("an undated paste with a fresh mtime does not shadow a dated capture", async () => {
    reset();
    const halfHourAgo = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    await write("bet-ticker.json", list(halfHourAgo, 1));
    // What a checkout does to a local artifact: no observedAt, mtime now.
    await write("live-wagers.json", list(null, 2), new Date());
    const { body } = await get();
    expect(body.wagers?.map((w) => w.wagerNumber)).toEqual([1]);
    expect(body.skipped).toEqual([
      {
        path: "data/live-wagers.json",
        reason: "older than data/bet-ticker.json",
      },
    ]);
  });

  test("a future observedAt is not believed", async () => {
    reset();
    const halfHourAgo = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    await write("bet-ticker.json", list(halfHourAgo, 1));
    await write("live-wagers.json", list("2099-01-01T00:00:00Z", 2));
    const { body } = await get();
    expect(body.wagers?.map((w) => w.wagerNumber)).toEqual([1]);

    rmSync(join(dir, "bet-ticker.json"));
    const alone = await get();
    expect(alone.body.wagers?.map((w) => w.wagerNumber)).toEqual([2]);
    expect(alone.body.freshness?.asOfFrom).toBe("file-mtime");
  });

  test("the cached body carries no per-second age", async () => {
    reset();
    await write("live-wagers.json", list(null, 2));
    const { body } = await get();
    expect(body.freshness?.ageSeconds).toBeUndefined();
    expect(typeof body.freshness?.asOf).toBe("string");
  });
});

describe("GET /api/live-wagers deterministic flags", () => {
  // Four periods of one event from one customer: the one shape period_correlation names.
  const periods = ["1st Quarter", "2nd Quarter", "3rd Quarter", "4th Quarter"];
  const rows = periods.map((period, index) => ({
    WagerNumber: 930000001 + index,
    AgentID: "RULEAGENT",
    AgentLogin: "RULEAGENT",
    CustomerID: "RULECUST",
    Login: "RULECUST",
    WagerType: "S",
    AmountWagered: 100,
    ToWinAmount: 90,
    VolumeAmount: 100,
    TicketWriter: "Internet",
    InsertDateTime: `2026-11-04 21:${15 + index}:00.000`,
    ShortDesc: `S.G999999001\r\nBasketball - Lakers vs Kings / ${period} / Total / Over 55 -110&#x0D;\n`,
    VIP: "0",
  }));

  let dir: string;
  let server: ReturnType<typeof startServer>;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "live-wagers-flags-"));
    await Bun.write(
      join(dir, "live-wagers.json"),
      JSON.stringify({
        status: 1,
        accountInfo: { Language: "ENGLISH" },
        LIST: rows,
      }),
    );
    server = startServer({
      port: 0,
      hostname: "127.0.0.1",
      development: false,
      wagerListDir: dir,
    });
  });

  afterAll(() => {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });

  const get = () =>
    fetch(`${server.url}${withSource("api/live-wagers", "auto")}`);

  test("runs the deterministic rules over the same rows the ticker shows", async () => {
    const res = await get();
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      wagers: unknown[];
      flags: Array<{
        rule: string;
        severity: string;
        evidence: Record<string, unknown>;
        wagerNumbers: string[];
      }>;
      byRule: Record<string, number>;
    };
    expect(body.wagers).toHaveLength(4);
    expect(body.flags).toHaveLength(1);
    expect(body.byRule.period_correlation).toBe(1);
    expect(body.flags[0]?.rule).toBe("period_correlation");
    expect(body.flags[0]?.severity).toBe("warning");
    expect(body.flags[0]?.wagerNumbers).toEqual([
      "930000001",
      "930000002",
      "930000003",
      "930000004",
    ]);
  });

  test("the flags payload carries hashed references, never identifiers", async () => {
    const body = (await (await get()).json()) as {
      flags: Array<{ evidence: Record<string, unknown> }>;
    };
    const payload = JSON.stringify(body.flags);
    expect(payload).not.toContain("RULECUST");
    expect(payload).not.toContain("RULEAGENT");
    expect(payload).not.toContain("CustomerID");
    expect(payload).not.toContain("Login");
    expect(String(body.flags[0]?.evidence.customerRef)).toStartWith(
      "customer:",
    );
  });

  test("filters flags with the rows they describe", async () => {
    const body = (await (
      await fetch(
        `${server.url}${withSource("api/live-wagers?type=NOPE", "auto")}`,
      )
    ).json()) as {
      wagers: unknown[];
      flags: unknown[];
      byRule: Record<string, number>;
    };
    expect(body.wagers).toHaveLength(0);
    expect(body.flags).toHaveLength(0);
    expect(body.byRule).toEqual({});
  });
});
