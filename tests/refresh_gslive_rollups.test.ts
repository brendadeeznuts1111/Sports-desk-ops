import { test, expect } from "bun:test";
import { refreshGsliveRollups } from "../scripts/refresh_gslive_rollups.ts";
import { sha256Hex } from "../lib/shared_primitives.ts";

const pointer = "gslive-tally/latest.json";
const states = "wagers-by-state/latest.json";
function reports() {
  const generatedAt = "2020-01-01T06:00:00.000Z";
  const store = new Map<string, Uint8Array>();
  const bytes = (obj: unknown) => new TextEncoder().encode(JSON.stringify(obj));
  store.set(
    pointer,
    bytes({
      schemaVersion: 1,
      key: "gslive-tally/2020-01-01/rollup.json",
      generatedAt,
    }),
  );
  store.set(
    states,
    bytes({
      kind: "gslive-wagers",
      schemaVersion: 2,
      generatedAt,
      capturedAt: generatedAt,
    }),
  );
  const writes: string[] = [];
  const client: Parameters<typeof refreshGsliveRollups>[0] = {
    bucket: "sportsdesk-ops-reports",
    async getObject(key) {
      const body = store.get(key);
      return body
        ? { status: 200, etag: sha256Hex(body), body }
        : { status: 404, body: null, etag: null };
    },
    async writeWithMetadata(key, data, options) {
      const current = store.get(key);
      if (current) expect(options?.ifMatch).toBe(sha256Hex(current));
      else expect(options?.ifNoneMatch).toBe("*");
      const body =
        typeof data === "string" ? new TextEncoder().encode(data) : data;
      expect(options?.metadata?.["body-sha256"]).toBe(sha256Hex(body));
      expect(new TextDecoder().decode(body)).not.toContain("fixture-customer");
      writes.push(key);
      store.set(key, body);
      return body.length;
    },
  };
  return { client, writes, store };
}
function wagers(logTime = Date.now() - 60000) {
  return Array.from({ length: 6 }, (_, i) => ({
    betGroupId: String(100 + i),
    ticketNumber: String(900001 + i),
    type: "0",
    partnerID: "118",
    state: "1",
    displaySportId: "8",
    period: "m",
    bet: "100",
    betGroupToWin: "50",
    result: null,
    betGroupResult: null,
    betDetails: JSON.stringify({ f: "2.86" }),
    isFreePlay: null,
    logTime,
    customerId: "fixture-customer",
  }));
}

test("recovery validates both full windows before publishing verified aggregates", async () => {
  const { client, writes, store } = reports();
  const windows: number[] = [];
  const query: Parameters<typeof refreshGsliveRollups>[1] = async (p) => {
    expect(p.action).toBe("getBetReport");
    expect(p.dateFilterBy).toBe("logTime");
    windows.push((p.to - p.from) / 86400);
    return wagers();
  };
  const preview = await refreshGsliveRollups(client, query, false);
  expect(preview.objects.every((item) => !item.verified)).toBe(true);
  expect(windows).toEqual([1, 7]);
  expect(writes).toEqual([]);
  const receipt = await refreshGsliveRollups(client, query, true);
  expect(receipt.objects.every((item) => item.verified)).toBe(true);
  const daily = JSON.parse(new TextDecoder().decode(store.get(pointer))).key;
  expect(writes).toEqual([daily, pointer, states]);
  expect(receipt.openRows).toBe(6);
  const summary = JSON.parse(new TextDecoder().decode(store.get(states)));
  expect(summary.totals).toMatchObject({ wagerRisk: 600, legToWin: 300 });
  expect(summary.states).toMatchObject([{ state: "pending", wagers: 6 }]);
});

test("recovery excludes mixed and zero-result groups and keeps FreePlay out of cash exposure", async () => {
  const { client, store } = reports();
  const rows = wagers();
  const mixed = { ...rows[0]!, betGroupId: "202", type: "1" };
  const receipt = await refreshGsliveRollups(
    client,
    async () => [
      ...rows,
      mixed,
      { ...mixed, state: "2", betGroupResult: "10.00" },
      { ...rows[1]!, betGroupId: "203", betGroupResult: "0.000" },
      { ...rows[2]!, betGroupId: "204", isFreePlay: "1" },
    ],
    true,
  );
  expect(receipt.openRows).toBe(7);
  const daily = JSON.parse(new TextDecoder().decode(store.get(pointer))).key;
  const tally = JSON.parse(new TextDecoder().decode(store.get(daily)));
  expect(tally.totals.openExposureCents).toBe(60_000);
  expect(tally.totals.settledNetCents).toBe(0);
});

test("same-day refresh accepts safe numeric wire fields without weakening key checks", async () => {
  const { client, writes } = reports();
  const numeric = wagers().map((row) => ({
    ...row,
    betGroupId: Number(row.betGroupId),
    ticketNumber: Number(row.ticketNumber),
    type: 0,
  }));
  await refreshGsliveRollups(client, async () => numeric, true);
  await Bun.sleep(4);
  await refreshGsliveRollups(client, async () => numeric, true);
  expect(writes).toHaveLength(6);
  await Bun.sleep(4);
  await expect(
    refreshGsliveRollups(
      client,
      async () =>
        numeric.map((row, i) => (i === 0 ? { ...row, betGroupId: 1.5 } : row)),
      true,
    ),
  ).rejects.toThrow();
  expect(writes).toHaveLength(6);
});

test("expired session, missing data or stale events leave both reports intact", async () => {
  const { client, writes } = reports();
  await expect(
    refreshGsliveRollups(
      client,
      async () => {
        throw new Error("HTTP 401");
      },
      true,
    ),
  ).rejects.toThrow("401");
  await expect(
    refreshGsliveRollups(client, async () => [], true),
  ).rejects.toThrow("CAPTURE");
  const old = wagers(Date.now() - 10 * 86400000);
  await expect(
    refreshGsliveRollups(client, async () => old, true),
  ).rejects.toThrow("OPEN_WINDOW");
  await expect(
    refreshGsliveRollups(
      client,
      async (p) => (p.to - p.from === 86400 ? wagers() : old),
      true,
    ),
  ).rejects.toThrow("STATE_WINDOW");
  expect(writes).toEqual([]);
});

test("a confirmed zero requires two nonempty, current placement reports with no open wagers in the day", async () => {
  const { client, writes } = reports();
  const closed = wagers().map((r) => ({ ...r, state: "2" }));
  const older = wagers(Date.now() - 7200000).map((r) => ({ ...r, state: "2" }));
  await expect(
    refreshGsliveRollups(
      client,
      async (p) => (p.to - p.from === 86400 ? closed : wagers()),
      true,
    ),
  ).rejects.toThrow("UNCONFIRMED_ZERO");
  await expect(
    refreshGsliveRollups(client, async () => older, true),
  ).rejects.toThrow("UNCONFIRMED_ZERO");
  expect(writes).toHaveLength(0);
  const report = await refreshGsliveRollups(client, async () => closed, true);
  expect(report.openRows).toBe(0);
  expect(report.stateRows).toBe(closed.length);
  expect(writes).toHaveLength(3);
});

test("failed daily readback never advances the tally pointer", async () => {
  const { client, writes, store } = reports();
  const save = client.writeWithMetadata;
  client.writeWithMetadata = async (key, data, opts) => {
    const size = await save(key, data, opts);
    store.set(key, new Uint8Array(1));
    return size;
  };
  await expect(
    refreshGsliveRollups(client, async () => wagers(), true),
  ).rejects.toThrow("READBACK");
  expect(writes).toHaveLength(1);
  expect(writes).not.toContain(pointer);
});

test("zero in the placement day permits older open wagers in the seven-day report", async () => {
  const { client, writes } = reports();
  const closed = wagers().map((row) => ({ ...row, state: "2" }));
  const oldOpen = wagers(Date.now() - 2 * 86400000);
  await expect(
    refreshGsliveRollups(
      client,
      async (payload) =>
        payload.to - payload.from === 86400 ? closed : [...closed, ...oldOpen],
      true,
    ),
  ).resolves.toMatchObject({ openRows: 0 });
  expect(writes).toHaveLength(3);
});

test("out-of-window open rows and future source observations cannot publish", async () => {
  for (const stamp of [Date.now() - 86400000 - 10000, Date.now() + 60000]) {
    const { client, writes } = reports();
    await expect(
      refreshGsliveRollups(
        client,
        async () => [...wagers(), ...wagers(stamp)],
        true,
      ),
    ).rejects.toThrow("OPEN_WINDOW");
    expect(writes).toHaveLength(0);
  }
});

test("missing or stale wider report cannot confirm a quiet current report", async () => {
  const closed = wagers().map((row) => ({ ...row, state: "2" }));
  for (const wider of [
    [],
    wagers(Date.now() - 7200000).map((row) => ({ ...row, state: "2" })),
  ]) {
    const { client, writes } = reports();
    await expect(
      refreshGsliveRollups(
        client,
        async (payload) =>
          payload.to - payload.from === 86400 ? closed : wider,
        true,
      ),
    ).rejects.toThrow();
    expect(writes).toHaveLength(0);
  }
});
