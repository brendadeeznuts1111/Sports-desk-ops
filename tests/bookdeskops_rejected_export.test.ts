import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BookdeskopsCli } from "../cli/bookdeskops_cli.ts";
import {
  buildF402TickerSnapshot,
  projectF402TickerDelta,
} from "../lib/f402_bet_ticker_delta.ts";
import { parseF402TickerRow, type F402TickerRow } from "../lib/f402_ingest.ts";
import {
  BET_TICKER_KEY,
  LIVE_WAGERS_KEY,
  RejectedWagerExport,
  WagerSnapshotError,
  WagerSnapshotSource,
  WagerSnapshotStore,
} from "../lib/wager_snapshot_store.ts";

// Real captured getBetTicker feed (7 rows, 2026-11-01, commit 5531699a). The bet-ticker snapshot
// is derived from those same rows by the production Bridge 3a builder, so nothing is invented.
const LIVE_FIXTURE = join(
  import.meta.dir,
  "fixtures/live-wagers-list-sample.json",
);
const LIVE_TEXT = await Bun.file(LIVE_FIXTURE).text();
const LIVE_ROW_KEYS = [
  "AgentID",
  "AgentLogin",
  "AmountWagered",
  "CustomerID",
  "InsertDateTime",
  "Login",
  "ShortDesc",
  "TicketWriter",
  "ToWinAmount",
  "VIP",
  "VolumeAmount",
  "WagerNumber",
  "WagerType",
];

function tickerSnapshotText(): string {
  const list = (JSON.parse(LIVE_TEXT) as { LIST: unknown[] }).LIST;
  const rows = list
    .map(parseF402TickerRow)
    .filter((row): row is F402TickerRow => row !== null);
  const event = projectF402TickerDelta([], rows, "2026-11-01T22:20:00.000Z");
  return JSON.stringify(buildF402TickerSnapshot(event, rows.length));
}

let dir = "";
const EXPORT_118 = [
  "rejected",
  "export",
  "--partner",
  "118",
  "--from",
  "2026-12-09",
  "--to",
  "2026-12-16",
  "--format",
  "jsonl",
];

async function runCli(args: readonly string[]) {
  let stdout = "";
  let stderr = "";
  const code = await BookdeskopsCli.run(args, {
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  });
  return { code, stdout, stderr };
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "rejected-export-"));
  await mkdir(join(dir, "live-wagers"));
  await mkdir(join(dir, "f402-bet-ticker"));
  await Bun.write(join(dir, LIVE_WAGERS_KEY), LIVE_TEXT);
  await Bun.write(join(dir, BET_TICKER_KEY), tickerSnapshotText());
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("wager snapshot store", () => {
  test("loads the real ticker rows into the sqlite wagers table without inventing partner or state", async () => {
    const db = WagerSnapshotStore.open();
    WagerSnapshotStore.load(db, await WagerSnapshotSource.readFromDir(dir));
    const counts = db
      .query<{ total: bigint; partners: bigint; states: bigint }, []>(
        "SELECT COUNT(*) AS total, COUNT(partner_id) AS partners, COUNT(state) AS states FROM wagers",
      )
      .get();
    expect(
      [counts?.total, counts?.partners, counts?.states].map(Number),
    ).toEqual([7, 0, 0]);
    const columns = WagerSnapshotStore.columns(db);
    expect(columns.map((c) => [c.key, c.rowCount])).toEqual([
      [BET_TICKER_KEY, 0],
      [LIVE_WAGERS_KEY, 7],
    ]);
    expect(columns[1]!.rowKeys).toEqual(LIVE_ROW_KEYS);
    expect(columns[0]!.topLevel).toContain("byChannel");
    expect(columns[0]!.topLevel).not.toContain("LIST");
    db.close();
  });

  test("maps F402 WagerStatus codes and never maps one to rejected", () => {
    const base = JSON.parse(LIVE_TEXT).LIST[0] as Record<string, unknown>;
    expect(
      ["W", "L", "X", "P"].map((code) =>
        WagerSnapshotStore.stateOf({ ...base, WagerStatus: code }),
      ),
    ).toEqual(["won", "lost", "cancelled_or_pushed", "pending"]);
  });
});

describe("bookdeskops rejected export", () => {
  test("--partner 118 fails explicitly because no snapshot carries a partner field", async () => {
    const result = await runCli([...EXPORT_118, "--snapshot-dir", dir]);
    expect(result.code).toBe(5);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("ERR_PARTNER_FIELD_UNAVAILABLE");
    expect(result.stderr).toContain("never inferred from customerId");
    expect(result.stderr).toContain(LIVE_ROW_KEYS.join(", "));
  });

  test.each([
    [["--state", "accepted"], "unsupported filter --state", 2],
    [["--customer", "WC9001"], "unsupported filter --customer", 2],
    [["--agent=ADAM"], "unsupported filter --agent", 2],
  ])("rejects unsupported filter %p", async (extra, message, code) => {
    const result = await runCli([
      ...EXPORT_118,
      ...extra,
      "--snapshot-dir",
      dir,
    ]);
    expect(result.code).toBe(code);
    expect(result.stderr).toContain("ERR_UNSUPPORTED_FILTER");
    expect(result.stderr).toContain(message);
    expect(result.stdout).toBe("");
  });

  test("rejects unsupported formats and malformed dates before reading any snapshot", async () => {
    const swap = (flag: string, value: string) => {
      const args = [...EXPORT_118];
      args[args.indexOf(flag) + 1] = value;
      return [...args, "--snapshot-dir", join(dir, "absent")];
    };
    expect((await runCli(swap("--format", "csv"))).stderr).toContain(
      "unsupported --format csv",
    );
    expect((await runCli(swap("--from", "2026-02-30"))).stderr).toContain(
      "ERR_INVALID_FILTER",
    );
    expect((await runCli(swap("--from", "2026-12-17"))).stderr).toContain(
      "is after --to",
    );
    expect(
      (await runCli(["rejected", "export", "--partner", "118"])).stderr,
    ).toContain("missing required --from, --to, --format");
  });

  test("missing snapshot files fail with ERR_SNAPSHOT_MISSING", async () => {
    const result = await runCli([
      ...EXPORT_118,
      "--snapshot-dir",
      join(dir, "absent"),
    ]);
    expect(result.code).toBe(4);
    expect(result.stderr).toContain("ERR_SNAPSHOT_MISSING");
  });

  test("columns lists what each snapshot carries", async () => {
    const result = await runCli(["rejected", "columns", "--snapshot-dir", dir]);
    expect(result.code).toBe(0);
    const columns = JSON.parse(result.stdout) as {
      key: string;
      rowKeys: string[];
    }[];
    expect(columns.find((c) => c.key === LIVE_WAGERS_KEY)?.rowKeys).toEqual(
      LIVE_ROW_KEYS,
    );
  });

  test("the export query validates its own inputs", () => {
    expect(() =>
      RejectedWagerExport.validate({
        partner: " ",
        from: "2026-12-09",
        to: "2026-12-16",
      }),
    ).toThrow(WagerSnapshotError);
  });
});

describe("R2 pull through Bun.S3Client", () => {
  test("missing credentials fail explicitly", async () => {
    const error = await WagerSnapshotSource.pullFromR2({
      env: {},
      secrets: null,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WagerSnapshotError);
    expect((error as WagerSnapshotError).code).toBe(
      "ERR_R2_CREDENTIALS_MISSING",
    );
  });

  test("reads both keys with GET only and maps NoSuchKey to ERR_SNAPSHOT_MISSING", async () => {
    const bodies = new Map([
      ["/sportsdesk-ops-reports/" + LIVE_WAGERS_KEY, LIVE_TEXT],
      ["/sportsdesk-ops-reports/" + BET_TICKER_KEY, tickerSnapshotText()],
    ]);
    const methods: string[] = [];
    using server = Bun.serve({
      port: 0,
      fetch(request) {
        methods.push(request.method);
        const body = bodies.get(new URL(request.url).pathname);
        return body === undefined
          ? new Response(
              '<?xml version="1.0"?><Error><Code>NoSuchKey</Code><Message>missing</Message></Error>',
              { status: 404, headers: { "content-type": "application/xml" } },
            )
          : new Response(body, {
              headers: { "content-type": "application/json" },
            });
      },
    });
    const env = {
      R2_ACCESS_KEY_ID: "test-access-key",
      R2_SECRET_ACCESS_KEY: "test-secret-key",
      S3_ENDPOINT: server.url.origin,
      R2_BUCKET_NAME: "sportsdesk-ops-reports",
    };
    const snapshots = await WagerSnapshotSource.pullFromR2({
      env,
      secrets: null,
    });
    expect(snapshots.map((s) => s.origin)).toEqual([
      "r2://sportsdesk-ops-reports/" + LIVE_WAGERS_KEY,
      "r2://sportsdesk-ops-reports/" + BET_TICKER_KEY,
    ]);
    expect(new Set(methods)).toEqual(new Set(["GET"]));
    const missing = await WagerSnapshotSource.pullFromR2({
      env,
      secrets: null,
      bucket: "other-bucket",
    }).catch((e: unknown) => e);
    expect((missing as WagerSnapshotError).code).toBe("ERR_SNAPSHOT_MISSING");
  });
});
