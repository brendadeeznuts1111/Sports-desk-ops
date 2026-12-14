import { IncidentRaster } from "./incident_raster.ts";
import type { IncidentSnapshot } from "./incident_snapshot.ts";

const ink = 0x091421,
  panel = 0x122335,
  rule = 0x253b50,
  muted = 0x9ab4cb,
  white = 0xf2f7fa,
  accent = 0x49ebbd,
  amber = 0xffc26e;
const heat = [
  0x22384b, 0x164e59, 0x116d70, 0x149185, 0x27b798, 0x58e6b8, 0xbcf7bb,
];
function dollars(value: number | null) {
  return value === null
    ? "N/A"
    : value.toLocaleString("en-US", { style: "currency", currency: "USD" });
}
function bps(value: number | null) {
  return value === null ? "N/A" : String(value) + " BP";
}
function fit(s: string, maxWidth: number, preferred: number) {
  return Math.max(
    1,
    Math.min(preferred, Math.floor(maxWidth / (6 * s.length))),
  );
}

export class IncidentCharts {
  constructor(readonly snapshot: IncidentSnapshot) {}
  private spark(r: IncidentRaster, x: number, y: number, w: number, h: number) {
    const s = this.snapshot,
      values = s.series;
    const amount = s.seriesUnit === "liability-cents";
    r.text(
      x,
      y,
      amount
        ? "LIABILITY  /  USD"
        : s.source === "ticker-shadow"
          ? "SHADOW RECORDS  /  5 MIN"
          : "RECORDED ALERTS  /  5 MIN",
      2,
      muted,
    );
    const hi = Math.max(...values),
      lo = Math.min(...values);
    const label = (n: number) => (amount ? dollars(n / 100) : String(n));
    const axis = label(lo) + " TO " + label(hi);
    r.text(x, y + h - 14, axis, fit(axis, w, 2), accent);
    const top = y + 34,
      bottom = y + h - 36;
    for (let i = 0; i <= 3; i++)
      r.rect(x, top + (i * (bottom - top)) / 3, w, 1, rule);
    const py = (v: number) =>
      bottom - (hi === lo ? 0.5 : (v - lo) / (hi - lo)) * (bottom - top);
    const step = (w - 8) / (values.length - 1);
    for (let i = 1; i < values.length; i++) {
      const xx = x + 4 + i * step;
      r.line(xx - step, py(values[i - 1]!), xx, py(values[i]!), accent);
    }
    r.rect(x + w - 8, py(values[values.length - 1]!) - 4, 8, 8, white);
  }
  private matrix(
    r: IncidentRaster,
    x: number,
    y: number,
    w: number,
    h: number,
  ) {
    const s = this.snapshot,
      share = s.heatmapUnit === "venue-share-bps";
    const max = share ? 10000 : Math.max(...s.heatmap.flatMap((v) => v.values));
    r.text(
      x,
      y,
      share
        ? "VENUE EXPOSURE  /  POOL SHARE"
        : s.source === "ticker-shadow"
          ? "SHADOW BY TIER  /  5 MIN"
          : "ALERTS BY TIER  /  5 MIN",
      2,
      muted,
    );
    const step = (w - 158) / 12;
    const rowHeight = (h - 58) / s.heatmap.length;
    for (const [row, entry] of s.heatmap.entries()) {
      const yy = y + 30 + row * rowHeight;
      r.text(x, yy + rowHeight / 2 - 8, entry.label, 2, white);
      for (const [i, value] of entry.values.entries()) {
        const level =
          value === 0
            ? 0
            : Math.max(1, Math.ceil((value / max) * (heat.length - 1)));
        r.rect(x + 158 + i * step, yy, step - 4, rowHeight - 4, heat[level]!);
      }
    }
    r.text(x, y + h - 14, share ? "OLDEST TO NEWEST" : "LAST HOUR", 2, muted);
    const scale = share ? "0 - 100%" : "0 - " + String(max);
    const pos = x + w - scale.length * 12;
    r.text(pos, y + h - 14, scale, 2, white);
    for (let i = 0; i < heat.length; i++)
      r.rect(pos - 112 + i * 14, y + h - 13, 12, 12, heat[i]!);
  }
  sparkline() {
    const r = new IncidentRaster(600, 204, ink);
    this.spark(r, 24, 22, 552, 160);
    return r.image();
  }
  heatmap() {
    const r = new IncidentRaster(720, 278, ink);
    this.matrix(r, 26, 24, 668, 230);
    return r.image();
  }
  depth() {
    const levels = this.snapshot.depth;
    if (!levels) return null;
    const max = Math.max(1, ...levels.map((v) => v.size));
    const r = new IncidentRaster(720, 72 + levels.length * 38, ink);
    r.text(24, 20, "L2 DEPTH  /  RELATIVE TO LARGEST LEVEL", 2, muted);
    for (const [i, entry] of levels.entries()) {
      const y = 60 + i * 38;
      r.text(24, y, entry.venue, 2, white);
      r.rect(172, y, 290, 14, rule);
      r.rect(172, y, (290 * entry.size) / max, 14, accent);
      r.text(490, y, String(entry.size), 2, white);
    }
    return r.image();
  }
  card() {
    const s = this.snapshot,
      r = new IncidentRaster(1200, 630, ink);
    r.rect(0, 0, 1200, 6, accent);
    for (const [i, n] of [10, 20, 14, 26].entries())
      r.rect(40 + i * 8, 54 - n, 5, n, accent);
    r.text(
      90,
      33,
      s.source === "synthetic"
        ? "INCIDENT  /  DEMO"
        : s.source === "ticker-shadow"
          ? "TICKER SHADOW  /  NO SEND"
          : "INCIDENT  /  ALERT LEDGER",
      3,
      accent,
    );
    r.text(625, 36, "REF " + s.deliverySha256.slice(0, 12), 2, muted);
    const clock = s.observedAt.slice(0, 19).replace("T", " ") + " UTC";
    r.text(1160 - clock.length * 12, 36, clock, 2, muted);
    r.rect(40, 79, 1120, 1, rule);
    const ticket = s.ticket ? "TICKET #" + s.ticket : "ALERT SUMMARY";
    r.text(40, 109, ticket, fit(ticket, 550, 5), white);
    const state = s.tier + " / " + s.status;
    r.text(1160 - state.length * 12, 120, state, 2, amber);
    const rot = "ROT " + (s.rotation ?? "N/A");
    r.rect(609, 106, 150, 38, rule);
    r.text(621, 118, rot, 2, white);
    const money = (v: number | null) => (v === null ? "N/A" : dollars(v / 100));
    const metrics = s.verification
      ? ([
          ["STAKE", dollars(s.stakeUsd)],
          ["TO WIN", dollars(s.toWinUsd)],
          ["TICKER UNIT", s.verification.tickerUnit.toUpperCase()],
          ["TIER CAP", dollars(s.verification.capUsd)],
        ] as const)
      : ([
          ["STAKE", dollars(s.stakeUsd)],
          ["NET LIABILITY", money(s.liabilityCents)],
          ["GAP", money(s.gapCents)],
          ["HEDGE", s.hedge ?? "N/A"],
        ] as const);
    for (const [i, [name, value]] of metrics.entries()) {
      const x = 40 + i * 282;
      r.rect(x, 176, 274, 102, panel);
      r.text(x + 18, 196, name, 2, muted);
      r.text(
        x + 18,
        232,
        value,
        fit(value, 240, 4),
        i === 2 && s.gapCents !== null ? amber : white,
      );
    }
    this.spark(r, 40, 313, 453, 178);
    r.rect(516, 306, 1, 194, rule);
    this.matrix(r, 544, 313, 616, 178);
    r.rect(40, 524, 1120, 1, rule);
    const rail = s.rail ? "P0 " + s.rail.p0 + " / P1 " + s.rail.p1 : "N/A";
    const evidence = s.verification
      ? ([
          ["SOURCE", "GSLIVE"],
          ["REPORT", "PENDING"],
          ["CLV / CENTS", "N/A"],
          ["LIABILITY", "N/A"],
          ["HEDGE", "N/A"],
          ["DISPATCH", "OFF"],
        ] as const)
      : ([
          ["TO WIN", dollars(s.toWinUsd)],
          ["CLV / CENTS", s.clvCents === null ? "N/A" : String(s.clvCents)],
          ["RAIL EVENTS", rail],
          ["WHAT-IF", bps(s.whatIfBps)],
          ["HEDGE TCA", bps(s.tcaBps)],
          ["L2 LEVELS", s.depth ? String(s.depth.length) : "N/A"],
        ] as const);
    for (const [i, [label, value]] of evidence.entries()) {
      const x = 40 + i * 188;
      r.text(x, 548, label, 2, muted);
      r.text(
        x,
        579,
        value,
        fit(value, 178, 3),
        value === "N/A" ? muted : white,
      );
    }
    return r.image();
  }
}
