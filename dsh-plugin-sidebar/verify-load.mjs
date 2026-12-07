#!/usr/bin/env bun
/**
 * Structural + behavioural load test for the SportsDesk desk-panel bundle.
 *
 * WHAT THIS PROVES (without a browser)
 *
 * Client half (`client.js`): parses, registers its lazy factory under the
 * package name, builds a side-effect-free module, and `apply` installs exactly
 * one locale dictionary plus the two registrations that make the left-sidebar
 * entry work — `sidebar.panellist` (the icon list) and `main` (the page that
 * entry selects) under the SAME id. With a stubbed fetch it drives the one
 * shared five-source store through the real probe path:
 *
 *   - the first render is "checking…", never a healthy claim;
 *   - all five sources (health, status, graph, kpis, execution) are probed
 *     independently through the same-origin proxy, and a captured 2026-11-04
 *     fixture for each one parses into the Market feed / Book / Paper execution
 *     cards with the measured values (cents→USD, counts, provenance ages);
 *   - a current service renders runtime/PID/memory/Telegram/schedules,
 *     "Harness proxy" provenance and the raw /health + /api/status links;
 *   - a failed source (graph 502) leaves the other cards rendered, names its
 *     reason and offers Retry; a missing source (execution 404) renders
 *     "missing", never a fake zero;
 *   - a source that fails AFTER a good payload keeps the last good values
 *     visible, labelled "Showing the last good measurement from …";
 *   - a 2xx non-JSON body is a source error;
 *   - partial payloads render only measured fields (missing decisions is
 *     "unknown", absent sections are omitted);
 *   - attention is derived from measured conditions only and is quiet for a
 *     fully healthy desk;
 *   - Retry re-probes the whole snapshot and recovers a failed source;
 *   - a stale service (no `ingress`, /api/status 404) renders "stale build" with
 *     the missing pieces and the `PORT=4020 bun run serve` command; a refused
 *     health probe renders "service down"; an /api/status 5xx is unknown;
 *   - the live stream card reads a stubbed SSE body (two `event: summary`
 *     frames and two `: heartbeat` comments): it renders `streaming`, the frame
 *     and heartbeat counts, the latest counters and the real deltas
 *     (`Pending bets 14 → 16`), and a marked 404 renders `no stream route`
 *     without a loopback fallback while an unmarked 404 does fall back;
 *   - the sidebar glyph never opens a stream (only the desk page does);
 *   - the sidebar glyph renders the same measured service phase as a corner dot
 *     (and tracks only the phase, not the overview sources);
 *   - disposal removes the slot registrations and locale dictionary, aborts the
 *     in-flight probe, removes the visibility listener, and publishes nothing
 *     afterwards.
 *
 * Host half (`index.js`): registers the six allowlisted same-origin GET proxy
 * routes, answers 405 for other methods and 403 for a foreign Origin (both with
 * the proxy marker), forwards the upstream status/body/content-type with
 * `cache-control: no-store` and the marker, caps an oversized upstream document
 * at 502 `response_too_large`, turns an unreachable desk service into 502 JSON
 * (never a healthy response), and unregisters every route on disposal. The
 * stream route is checked separately: it forwards SSE bytes as they arrive
 * (content-type, `x-accel-buffering: no`, marker), reports a missing upstream
 * route as 404 `stream_route_missing`, an unreachable desk as 502, and aborts
 * an open upstream stream on disposal.
 *
 * It also checks that visible copy exists in every supplied locale, that every
 * dictionary key the client uses is present in BOTH locales, that the locale
 * JSON metadata files agree on their keys, and that the page chrome uses only
 * `--dsw-alias-*` tokens rather than literal colors.
 *
 * WHAT THIS DOES NOT PROVE: that the entry appears, is positioned, or looks
 * right in the running Web UI. That needs the connected page; without browser
 * control this script must not be reported as visual verification.
 *
 * Run: bun dsh-plugin-sidebar/verify-load.mjs
 */

if (typeof Bun === "undefined") {
  console.error("verify-load.mjs requires bun, not node.");
  console.error("Try: bun dsh-plugin-sidebar/verify-load.mjs");
  process.exit(1);
}

import { readdirSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";

const HERE = import.meta.dirname;

/**
 * The bundle's own files, read once through Bun.file. The script runs under Bun (like the sibling
 * plug-in verifiers), so no synchronous node:fs read is needed; `read` stays synchronous for the
 * checks below.
 */
const SOURCE_TEXT = await (async () => {
  const files = [];
  for (const entry of readdirSync(HERE, { withFileTypes: true })) {
    if (entry.isFile()) {
      files.push(entry.name);
    } else if (entry.isDirectory()) {
      for (const child of readdirSync(join(HERE, entry.name), {
        withFileTypes: true,
      })) {
        if (child.isFile()) files.push(`${entry.name}/${child.name}`);
      }
    }
  }
  const pairs = await Promise.all(
    files.map(async (name) => [name, await Bun.file(join(HERE, name)).text()]),
  );
  return new Map(pairs);
})();
const read = (name) => SOURCE_TEXT.get(name) ?? "";

let failed = 0;
const passed = [];
function check(label, body) {
  try {
    body();
    passed.push(label);
    console.log(`  OK    ${label}`);
  } catch (error) {
    failed += 1;
    console.log(`  FAIL  ${label}\n          ${error?.message ?? error}`);
  }
}
async function checkAsync(label, body) {
  try {
    await body();
    passed.push(label);
    console.log(`  OK    ${label}`);
  } catch (error) {
    failed += 1;
    console.log(`  FAIL  ${label}\n          ${error?.message ?? error}`);
  }
}
function assert(condition, message) {
  if (!condition) throw new Error(message);
}

/**
 * The rows a bundle patch inserts, parsed by Bun's YAML parser. The earlier check scanned the
 * file as text, so a patch that was malformed YAML still passed as long as it contained
 * `insert:` and `- id:`.
 */
function insertRows(text) {
  const parsed = Bun.YAML.parse(text);
  const documents = Array.isArray(parsed) ? parsed : [parsed];
  const rows = documents.flatMap((doc) =>
    Array.isArray(doc?.insert) ? doc.insert : [],
  );
  assert(rows.length > 0, "patch has no insert rows");
  return rows;
}

/* --- manifest ----------------------------------------------------------- */

const pkg = JSON.parse(read("package.json"));

check("manifest declares a bundle patch", () => {
  assert(pkg.dsh?.bundle?.patch === "./cordis.patch.yml", "dsh.bundle.patch");
  assert(pkg.dsh?.client?.platform === "web", "dsh.client.platform");
  assert(pkg.dsh?.client?.immediately === true, "dsh.client.immediately");
  const inject = pkg.dsh?.client?.inject ?? [];
  for (const name of [
    "@deepseek-ai/dsh-client-ui-layout",
    "@deepseek-ai/dsh-client-ui-sidebar",
    "@deepseek-ai/dsh-client-locale",
  ]) {
    assert(inject.includes(name), `dsh.client.inject missing ${name}`);
  }
});

check("manifest exports every runtime file and lists them in files", () => {
  assert(pkg.exports?.["./client"] === "./client.js", "exports ./client");
  assert(
    pkg.exports?.["./package.json"] === "./package.json",
    "exports ./package.json",
  );
  assert(pkg.exports?.["./icon"] === "./icon.svg", "exports ./icon");
  assert(
    pkg.exports?.["./locale/*.json"] === "./locale/*.json",
    "exports ./locale/*.json",
  );
  for (const required of [
    "index.js",
    "client.js",
    "cordis.patch.yml",
    "icon.svg",
    "README.md",
  ]) {
    assert(pkg.files?.includes(required), `files missing ${required}`);
  }
  assert(pkg.files?.includes("locale/*.json"), "files missing locale/*.json");
});

check("patch inserts one row named after the package", () => {
  const [row] = insertRows(read("cordis.patch.yml"));
  assert(row !== undefined, "patch has no insert rows");
  assert(row.id === "sportsdesk-desk-panel", `unexpected row id ${row.id}`);
  assert(
    row.name === pkg.name,
    `patch names ${JSON.stringify(row.name)}, not ${pkg.name}`,
  );
});

check("locale metadata is a real title and description in both locales", () => {
  for (const locale of ["en", "zh"]) {
    const meta = JSON.parse(read(`locale/${locale}.json`)).meta;
    assert(
      typeof meta?.title === "string" && meta.title.length > 2,
      `${locale} meta.title`,
    );
    assert(
      typeof meta?.description === "string" && meta.description.length > 20,
      `${locale} meta.description`,
    );
    assert(
      !/my-decoration|Composer decoration|blue circle/i.test(
        JSON.stringify(meta),
      ),
      `${locale} template copy`,
    );
  }
});

check("locale metadata files agree on their key sets", () => {
  const en = Object.keys(JSON.parse(read("locale/en.json")).meta).sort();
  const zh = Object.keys(JSON.parse(read("locale/zh.json")).meta).sort();
  assert(Bun.deepEquals(en, zh), "en/zh locale metadata keys differ");
});

check("icon is a bounded, self-contained SVG", () => {
  const svg = read("icon.svg");
  assert(svg.trimStart().startsWith("<svg"), "not an SVG");
  assert(Buffer.byteLength(svg) <= 256 * 1024, "icon over 256 KiB");
  assert(
    !/(href|src)=["'](https?:)?\/\//.test(svg),
    "icon references an external resource",
  );
});

check("every file the bundle ships exists", () => {
  const expected = new Set([
    "index.js",
    "client.js",
    "cordis.patch.yml",
    "icon.svg",
    "README.md",
  ]);
  for (const localeFile of readdirSync(join(HERE, "locale")))
    expected.add(`locale/${localeFile}`);
  for (const file of expected) read(file);
});

/* --- captured fixtures (2026-11-04 18:13 UTC, Scratch/plugin-v2/desk-panel) */

/**
 * The five payloads the desk service answered while running the current
 * checkout, trimmed to the fields the overview renders. They are the measured
 * shape the cards must parse — not hand-written expectations.
 */
const FIXTURE_HEALTH = {
  status: "healthy",
  operationalStatus: "ok",
  dataStatus: "ok",
  httpStatus: 200,
  port: 4020,
  hostname: "localhost",
  url: "http://localhost:4020/",
  timestamp: "2026-11-04T18:13:39.531Z",
  uptimeSeconds: 1_038,
  runtime: "Bun v1.4.4 (arm64-darwin)",
  ingress: { proxied: false, trustProxy: false },
  nodeEnv: "development",
  version: {
    gitSha: "fixture",
    buildTime: "2026-11-04T18:13:39.531Z",
    nodeEnv: "development",
  },
  checks: {
    daemon: "ok",
    auth: {
      f402: { status: "ok", source: "session-file", expiresInSeconds: 3600 },
      gslive: { status: "ok", source: "keychain", probeStatus: 200 },
    },
    pipelines: {
      r2Fresh: 4,
      r2Total: 4,
      r2StaleKeys: [],
      dataStaleKeys: [],
      checks: {
        ticker: "ok",
        gslive: "ok",
        weblog: "ok",
        wagers: "ok",
      },
    },
  },
  sources: {
    auth: {
      f402: { status: "ok", source: "session-file", expiresInSeconds: 3600 },
      gslive: { status: "ok", source: "keychain", probeStatus: 200 },
    },
  },
  degradedReasons: [],
};

const FIXTURE_STATUS = {
  ok: true,
  status: "serving",
  checks: { telegram: "ok" },
  health: {
    uptimeSeconds: 1_038,
    runtime: "Bun v1.4.4 (arm64-darwin)",
    memory: { rss: 45_695_888, heapTotal: 5_274_624 },
    pid: 68_955,
  },
  telegram: {
    status: {
      mode: "simulation",
      modeReason: "TELEGRAM_BOT_TOKEN is not set",
    },
    schedules: [
      {
        id: "sched_10m_positions_pulse",
        name: "10-Minute Live Volume & Positions Pulse",
        scheduleTime: "*/10 * * * *",
        enabled: true,
      },
      {
        id: "sched_morning_briefing",
        name: "Morning Risk Briefing",
        scheduleTime: "08:00",
        enabled: true,
      },
      {
        id: "sched_midday_pulse",
        name: "Midday Steam & Volatility Pulse",
        scheduleTime: "13:00",
        enabled: true,
      },
      {
        id: "sched_evening_settlement",
        name: "Evening Settlement Recap",
        scheduleTime: "23:00",
        enabled: true,
      },
      {
        id: "sched_bridge_rollup_15m",
        name: "Bridge Rollup Cycle (3a/3b/3c)",
        scheduleTime: "*/15 * * * *",
        enabled: true,
      },
      {
        id: "sched_bridge_weblog_hourly",
        name: "Bridge WebLog Rollup (hourly)",
        scheduleTime: "7 * * * *",
        enabled: true,
      },
    ],
  },
  timestamp: "2026-11-04T18:13:39.548Z",
};

const FIXTURE_GRAPH = {
  success: true,
  schemaVersion: 1,
  generatedAt: "2026-11-04T18:13:39.574Z",
  feed: {
    status: "measured",
    schemaVersion: 3,
    lastUpdatedIso: "2026-11-04T11:44:39.790Z",
    pollSequence: 1,
    dataMode: "PARTIAL",
    wssIngestion: "not_ingested",
    ageSeconds: 23_339,
    stale: true,
    counts: {
      activeWallets: 23,
      configuredWallets: 39,
      openLegs: 94,
      openExposureUsd: 64_139,
      pendingBets: 14,
      walletProfiles: 39,
      ipClusters: 13,
      liveTicks: 0,
    },
  },
  repo: {
    head: "d3a10ed",
    branch: "main",
    routes: { status: "derived", served: 63, exact: 61, prefix: 2 },
    citations: {
      status: "measured",
      checked: 441,
      anchors: 112,
      external: 33,
      asOf: "2026-11-04T17:29:12.250Z",
      ageSeconds: 2_667,
      stale: false,
    },
    checks: {
      routeSurface: { status: "derived", value: 63, ageSeconds: 0 },
      tests: {
        status: "measured",
        tests: 2_640,
        failures: 0,
        skipped: 27,
        ageSeconds: 4_480,
        stale: false,
      },
      typecheck: {
        status: "not_measured",
        reason: "not measured at request time",
      },
    },
  },
};

const FIXTURE_KPIS = {
  success: true,
  generatedAt: "2026-11-04T18:13:39.599Z",
  kpis: {
    agents: {
      total: 2_276,
      agents: 1_679,
      masters: 596,
      provenance: { ageSeconds: 4_435, stale: false },
    },
    pending: {
      wagers: 2,
      tickets: 2,
      wageredCents: 22_406_500,
      toWinCents: 20_006_500,
      provenance: { ageSeconds: 316_263, stale: true },
    },
    ticker: {
      wagers: 16,
      live: 0,
      riskCents: 105_225,
      volumeCents: 103_863,
      provenance: { ageSeconds: 64_556, stale: true, partial: true },
    },
    customerBook: {
      customers: 220,
      tickets: 1_100,
      customerNetCents: -118_120_894,
      provenance: { ageSeconds: 136_162, stale: false },
    },
  },
  pipeline: {
    r2: {
      "f402-bet-ticker": {
        stale: false,
        state: "fresh",
        ageSeconds: 120,
        reason: "2m old",
      },
      "gslive-tally": {
        stale: false,
        state: "fresh",
        ageSeconds: 300,
        reason: "5m old",
      },
      "wagers-by-state": {
        stale: true,
        state: "stale",
        ageSeconds: 200_000,
        reason: "48h SLA",
      },
      "f402-weblog": {
        stale: false,
        state: "fresh",
        ageSeconds: 100,
        reason: "2m old",
        dataAgeSeconds: 3_600,
        dataStale: false,
      },
    },
    r2Manifests: {
      "wagers-by-state": {
        state: "fresh",
        stale: false,
        ageSeconds: 120,
        reason: "2m old (SLA 1h)",
        dataAgeSeconds: 900,
        dataStale: false,
        generation: 2,
        merkleRoot:
          "762d82a5191e06e2437b456e5fe6282434319fbe0e442ebdf49cc4e5a08de392",
        circuitState: "CLOSED",
        unresolvedGapCents: "0",
        identityOk: true,
        manifestKey: "manifests/wagers-by-state/latest",
        publishedAt: "2026-11-04T18:11:39.599Z",
      },
      "syndicate-rings": {
        state: "fresh",
        stale: false,
        ageSeconds: 300,
        reason: "5m old (SLA 1h)",
        dataAgeSeconds: 1_200,
        dataStale: false,
        generation: 1,
        merkleRoot:
          "b1128b66f0c6d8155b428b7112802f506f02783f78c75dca0ac2b6962f46da2d",
        circuitState: "CLOSED",
        unresolvedGapCents: "0",
        identityOk: true,
        manifestKey: "manifests/syndicate-rings/latest",
        publishedAt: "2026-11-04T18:11:59.599Z",
      },
      "ops-supervisor": {
        state: "fresh",
        stale: false,
        ageSeconds: 90,
        reason: "1m old (SLA 1h)",
        dataAgeSeconds: 600,
        dataStale: false,
        generation: 1,
        merkleRoot:
          "ab2fba43fb87506793b448b0986170cd21420826c5698da456e9312ec1e2ded6",
        circuitState: "CLOSED",
        unresolvedGapCents: "0",
        identityOk: true,
        manifestKey: "manifests/ops-supervisor/latest",
        publishedAt: "2026-11-04T18:12:19.599Z",
      },
      "edge-topology": {
        state: "fresh",
        stale: false,
        ageSeconds: 60,
        reason: "1m old (SLA 1h)",
        dataAgeSeconds: 300,
        dataStale: false,
        generation: 1,
        merkleRoot:
          "0a64e1e196dfddb6c79c73774c043aa15bb5ba6283ae615bb70f6132f0ac216e",
        circuitState: "CLOSED",
        unresolvedGapCents: "0",
        identityOk: true,
        manifestKey: "manifests/edge-topology/latest",
        publishedAt: "2026-11-04T18:11:19.599Z",
      },
    },
  },
};

const FIXTURE_EXECUTION = {
  success: true,
  schemaVersion: 1,
  generatedAt: "2026-11-04T18:13:39.616Z",
  mode: "paper",
  killSwitch: false,
  policy: { mode: "paper", liveEnabled: false, maxOpenIntents: 25 },
  venues: {
    kalshi: { liveReady: false, reason: "api_key_id_missing" },
    polymarket: {
      liveReady: false,
      reason: "Polymarket live has no EIP-712 signer in this checkout",
    },
  },
  risk: {
    dailyPlannedUsd: 0,
    openIntents: 0,
    marketExposureUsd: {},
    dailyCapUsd: 5_000,
  },
  decisions: Array.from({ length: 13 }, (_, index) => ({
    id: `exec:fixture-${index}`,
    blocked: true,
    reasons: index === 12 ? ["maker_edge_below_min"] : ["no_book"],
    blockReason: index === 12 ? "maker_edge_below_min" : "no_book",
  })),
  blockedReasons: { no_book: 12, maker_edge_below_min: 1 },
  provenance: {
    fixture: true,
    stale: true,
    dataMode: "PARTIAL",
    asOf: "2026-11-04T11:44:39.790Z",
    ageSeconds: 23_339,
    sources: ["docs/graph-live-feed.json"],
  },
};

/**
 * The same payloads a real Host proxy would return for each URL, so a stubbed
 * fetch can answer the proxy and loopback paths from one table.
 * @param {string} url
 */
function fixtureFor(url) {
  const text = String(url);
  if (text.endsWith("/health")) return FIXTURE_HEALTH;
  if (text.endsWith("/status") || text.endsWith("/api/status")) {
    return FIXTURE_STATUS;
  }
  if (text.endsWith("/graph") || text.endsWith("/api/graph/summary")) {
    return FIXTURE_GRAPH;
  }
  if (text.endsWith("/kpis") || text.endsWith("/api/kpis")) return FIXTURE_KPIS;
  if (text.endsWith("/execution") || text.endsWith("/api/execution/plan")) {
    return FIXTURE_EXECUTION;
  }
  return { error: "not found" };
}

/* --- client module ------------------------------------------------------ */

const NS = "sportsdesk-desk-panel";

/** A response-shaped object; the client only calls `.json()` and `.headers`. */
function jsonBody(body, status = 200, proxied = false) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name) =>
        proxied && name.toLowerCase() === "x-sportsdesk-desk-proxy"
          ? "proxied"
          : null,
    },
    json: async () => body,
  };
}

/** Mark proxy-path responses like the Host half does on the wire. */
function proxiedResponse(url, body, status = 200) {
  return jsonBody(
    body,
    status,
    String(url).startsWith("/api/sportsdesk-desk/"),
  );
}

/** A response-shaped object for the Host half, which calls `.text()`. */
function upstreamBody(text, status = 200, contentType = "application/json") {
  return {
    status,
    headers: {
      get: (name) =>
        name.toLowerCase() === "content-type" ? contentType : null,
    },
    text: async () => text,
  };
}

/** A document the client can attach a visibility listener to. */
function fakeDocument() {
  const listeners = new Map();
  return {
    visibilityState: "visible",
    added: 0,
    removed: 0,
    listeners,
    addEventListener(type, handler) {
      listeners.set(type, handler);
      this.added += 1;
    },
    removeEventListener(type) {
      listeners.delete(type);
      this.removed += 1;
    },
  };
}

/**
 * A scriptable WebSocket stand-in: tests drive open/message/error/close.
 * Instances record the URL, offered protocols, sent frames and close code.
 */
function fakeWebSocketHarness() {
  const instances = [];
  class FakeWebSocket {
    constructor(url, protocols) {
      this.url = url;
      this.protocols = Array.isArray(protocols) ? protocols : [];
      this.readyState = 0;
      this.protocol = "";
      this.bufferedAmount = 0;
      this.sent = [];
      this.listeners = new Map();
      this.closeCode = null;
      this.closeReason = "";
      instances.push(this);
    }
    addEventListener(type, listener) {
      const list = this.listeners.get(type) ?? [];
      list.push(listener);
      this.listeners.set(type, list);
    }
    removeEventListener(type, listener) {
      const list = this.listeners.get(type) ?? [];
      this.listeners.set(
        type,
        list.filter((entry) => entry !== listener),
      );
    }
    send(data) {
      this.sent.push(String(data));
    }
    close(code = 1000, reason = "") {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.closeCode = code;
      this.closeReason = reason;
      this.dispatch("close", { code, reason, wasClean: code === 1000 });
    }
    dispatch(type, event) {
      for (const listener of this.listeners.get(type) ?? []) listener(event);
    }
    open(protocol = "sportsdesk.bridge.v1") {
      this.readyState = 1;
      this.protocol = protocol;
      this.dispatch("open", {});
    }
    message(value) {
      this.dispatch("message", { data: JSON.stringify(value) });
    }
    serverError() {
      this.dispatch("error", {});
    }
    serverClose(code = 1006, reason = "") {
      this.readyState = 3;
      this.dispatch("close", { code, reason, wasClean: false });
    }
  }
  return { FakeWebSocket, instances };
}

/**
 * Boot one isolated client-module instance with a stubbed fetch and document.
 * Each call gets a fresh store, so scenarios cannot leak state into each other.
 * Component effects run when a component renders (this is a shim, not React),
 * which is what starts the real poll loop.
 *
 * The live-stream fetch is intercepted separately. By default it never
 * resolves, so scenarios that only measure the five polled sources are not
 * affected by a stream connection they did not ask for; `stream: "honor"`
 * passes stream URLs to `fetchImpl` for the live-stream checks, and
 * `stream: "unavailable"` answers a proxy-marked 404.
 *
 * `slots.register` returns a real disposer so the disposal checks can prove the
 * registrations are removed, matching the slot service's contract.
 *
 * @param {(url: string, init?: object) => Promise<object>} fetchImpl
 * @param {{ stream?: "pending" | "honor" | "unavailable" }} [options]
 */
function bootClient(fetchImpl, options = {}) {
  const streamMode = options.stream ?? "pending";
  const effectCleanups = [];
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    memo: (fn) => fn,
    useState: (initial) => [
      typeof initial === "function" ? initial() : initial,
      () => {},
    ],
    useRef: (initial) => ({ current: initial }),
    useCallback: (fn) => fn,
    useEffect: (fn) => {
      const cleanup = fn();
      if (typeof cleanup === "function") effectCleanups.push(cleanup);
    },
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  };

  let loaded;
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(definition) {
          loaded = definition;
        },
      },
    },
    fetch: (url, init) => {
      if (String(url).includes("/stream") && streamMode !== "honor") {
        if (streamMode === "unavailable") {
          return Promise.resolve(
            jsonBody({ error: "stream_route_missing" }, 404, true),
          );
        }
        // Never resolves: the page shows "connecting…" and never publishes a
        // frame, exactly like a stream that has not answered yet.
        return new Promise(() => {});
      }
      return fetchImpl(url, init);
    },
    AbortController,
    TextDecoder,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    ...(options.webSocket === undefined
      ? {}
      : { WebSocket: options.webSocket }),
    ...(options.location === undefined ? {} : { location: options.location }),
    document: fakeDocument(),
    console,
  };
  vm.runInNewContext(read("client.js"), sandbox, { filename: "client.js" });

  const plugin = loaded.factory((name) => {
    if (name === "react") return React;
    throw new Error(`unexpected module import: ${name}`);
  });

  const registrations = [];
  const dictionaries = new Map();
  const cleanups = [];
  const activeLocale = "en";
  let registeredDicts = null;

  const translate = (ns, key, params) => {
    const dict =
      dictionaries.get(ns)?.[activeLocale] ?? dictionaries.get(ns)?.en;
    const template = dict?.[key];
    assert(
      typeof template === "string",
      `missing ${activeLocale} translation ${ns}:${key}`,
    );
    if (!params) return template;
    return template.replace(/\{(\w+)\}/g, (match, name) =>
      name in params ? String(params[name]) : match,
    );
  };

  const ctx = {
    effect(fn) {
      const dispose = fn();
      cleanups.push(dispose);
      return dispose;
    },
    locale: {
      register(ns, dicts) {
        dictionaries.set(ns, dicts);
        registeredDicts = dicts;
        return () => dictionaries.delete(ns);
      },
      bind(ns) {
        return (key, params) => translate(ns, key, params);
      },
    },
    slots: {
      inject(key, callback) {
        const dispose = callback();
        cleanups.push(dispose);
        return dispose;
      },
      register(options, component) {
        const entry = { options, component };
        registrations.push(entry);
        return () => {
          const index = registrations.indexOf(entry);
          if (index >= 0) registrations.splice(index, 1);
        };
      },
    },
  };

  plugin.apply(ctx);

  return {
    factoryId: loaded.id,
    plugin,
    registrations,
    dictionaries,
    translate,
    document: sandbox.document,
    /** Render one registered slot entry with its locale `t` seat. */
    render(name) {
      const entry = registrations.find((row) => row.options.name === name);
      assert(entry !== undefined, `no ${name} registration`);
      return entry.component({
        t: (key, params) => translate(NS, key, params),
      });
    },
    /** The `main` registration captured before disposal. */
    mainEntry() {
      const entry = registrations.find((row) => row.options.name === "main");
      assert(entry !== undefined, "no main registration");
      return entry;
    },
    /** A `t` seat backed by the dictionary reference, usable after disposal. */
    capturedSeat(locale = activeLocale) {
      return (key, params) => {
        const template =
          registeredDicts?.[locale]?.[key] ?? registeredDicts?.en?.[key];
        assert(typeof template === "string", `captured seat missing ${key}`);
        if (!params) return template;
        return template.replace(/\{(\w+)\}/g, (match, name) =>
          name in params ? String(params[name]) : match,
        );
      };
    },
    dispose() {
      for (const dispose of cleanups.reverse()) {
        if (typeof dispose === "function") dispose();
      }
      for (const dispose of effectCleanups.splice(0)) {
        if (typeof dispose === "function") dispose();
      }
    },
  };
}

/** Wait for the stubbed fetch chain to finish and the store to publish. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 25));

/** Find every element whose className contains `cls` (arrays are traversed). */
function findAll(node, cls, found = []) {
  if (node === null || node === undefined) return found;
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, cls, found);
    return found;
  }
  if (typeof node !== "object") return found;
  if (
    typeof node.props?.className === "string" &&
    node.props.className.split(" ").includes(cls)
  ) {
    found.push(node);
  }
  for (const child of node.children ?? []) findAll(child, cls, found);
  return found;
}

/** Find the first element whose className contains `cls`. */
function findOne(node, cls) {
  return findAll(node, cls, [])[0];
}

/** Find elements whose React `key` prop matches (e.g. provenance row ids). */
function findByKey(node, key, found = []) {
  if (node === null || node === undefined) return found;
  if (Array.isArray(node)) {
    for (const child of node) findByKey(child, key, found);
    return found;
  }
  if (typeof node !== "object") return found;
  if (node.props?.key === key) found.push(node);
  for (const child of node.children ?? []) findByKey(child, key, found);
  return found;
}

const textOf = (tree) => JSON.stringify(tree);

/**
 * The client source with its comments removed, for static "does the code do X"
 * assertions. A doc comment that says "no app-root or page-body writes" must
 * not be able to trip a scan for an actual write; only executable code counts.
 * @param {string} source
 */
function codeOnly(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

/** A healthy desk: every proxy route answers its captured fixture. */
async function healthyPage() {
  const calls = [];
  const harness = bootClient(async (url, init) => {
    calls.push({ url: String(url), signal: init?.signal });
    return proxiedResponse(url, fixtureFor(url));
  });
  harness.render("main");
  await settle();
  return { harness, calls, tree: harness.render("main") };
}

check("factory is registered under the package name", () => {
  const harness = bootClient(async (url) =>
    proxiedResponse(url, fixtureFor(url)),
  );
  assert(
    harness.factoryId !== undefined,
    "window.__ModuleLoader__.load was not called",
  );
  assert(
    harness.factoryId === pkg.name,
    `factory id ${harness.factoryId} != package ${pkg.name}`,
  );
  assert(Array.isArray(harness.plugin.inject), "module has no inject list");
  harness.dispose();
});

check("module injects the services it uses", () => {
  const harness = bootClient(async (url) =>
    proxiedResponse(url, fixtureFor(url)),
  );
  const plugin = harness.plugin;
  assert(Array.isArray(plugin.inject), "inject is not an array");
  assert(plugin.inject.includes("slots"), "inject missing slots");
  assert(plugin.inject.includes("locale"), "inject missing locale");
  harness.dispose();
});

check("apply installs the locale dictionary and both registrations", () => {
  const harness = bootClient(async (url) =>
    proxiedResponse(url, fixtureFor(url)),
  );
  assert(
    harness.dictionaries.size === 1,
    `expected one locale namespace, got ${harness.dictionaries.size}`,
  );
  const main = harness.registrations.find(
    (entry) => entry.options.name === "main",
  );
  const sidebar = harness.registrations.find(
    (entry) => entry.options.name === "sidebar.panellist",
  );
  assert(main !== undefined, "no main registration");
  assert(sidebar !== undefined, "no sidebar.panellist registration");
  assert(
    sidebar.options.id === main.options.key,
    "sidebar id and main key differ",
  );
  assert(
    sidebar.options.id === "sportsdesk",
    `unexpected id ${sidebar.options.id}`,
  );
  assert(
    typeof sidebar.options.label === "function",
    "sidebar label is not a thunk",
  );
  assert(
    sidebar.options.label() === "SportsDesk",
    "sidebar label does not resolve",
  );
  assert(
    main.options.locale === sidebar.options.locale,
    "registrations use different locale namespaces",
  );
  assert(
    typeof main.component === "function" &&
      typeof sidebar.component === "function",
    "components are not functions",
  );
  harness.dispose();
});

check("locales are complete and interpolate", () => {
  const harness = bootClient(async () => jsonBody({}));
  const dicts = harness.dictionaries.values().next().value;
  const enKeys = Object.keys(dicts.en).sort();
  const zhKeys = Object.keys(dicts.zh).sort();
  assert(enKeys.length > 80, `en dictionary has only ${enKeys.length} keys`);
  assert(
    Bun.deepEquals(enKeys, zhKeys),
    "en and zh dictionaries have different keys",
  );
  assert(
    harness.translate(NS, "stale", { uptime: "5d" }).includes("5d"),
    "stale interpolation",
  );
  for (const [key, expected] of [
    ["title", "SportsDesk desk"],
    ["marketFeed", "Market feed"],
    ["refresh", "Refresh"],
    ["lastMeasured", "Last measured"],
  ]) {
    assert(
      harness.translate(NS, key) === expected,
      `${key} did not resolve to "${expected}"`,
    );
  }
  harness.dispose();
});

check("every dictionary key the client uses exists in both locales", () => {
  const harness = bootClient(async () => jsonBody({}));
  const dicts = harness.dictionaries.values().next().value;
  const used = new Set(
    [...read("client.js").matchAll(/\bt\("([A-Za-z][A-Za-z0-9]*)"/g)].map(
      (match) => match[1],
    ),
  );
  assert(used.size > 60, `client only uses ${used.size} dictionary keys`);
  for (const key of used) {
    assert(
      Object.hasOwn(dicts.en, key),
      `client uses "${key}" but en does not define it`,
    );
    assert(
      Object.hasOwn(dicts.zh, key),
      `client uses "${key}" but zh does not define it`,
    );
  }
  harness.dispose();
});

await checkAsync(
  "panel starts unmeasured, then renders the live current state",
  async () => {
    const calls = [];
    const harness = bootClient(async (url) => {
      calls.push(String(url));
      return proxiedResponse(url, fixtureFor(url));
    });

    // Nothing has been measured before the first render.
    const first = harness.render("main");
    const card = findOne(first, "spsd-card");
    assert(card !== undefined, "panel renders no status card");
    assert(
      card.props["data-phase"] === "checking",
      `unmeasured card phase is ${card.props["data-phase"]}`,
    );
    const status = findOne(first, "spsd-status-text");
    assert(
      status !== undefined && status.children[0] === "checking…",
      "status line is not the checking state",
    );

    await settle();

    const current = harness.render("main");
    const currentCard = findOne(current, "spsd-card");
    assert(
      currentCard.props["data-phase"] === "current",
      `measured card phase is ${currentCard.props["data-phase"]}`,
    );
    const text = textOf(current);
    for (const expected of [
      "current",
      "Bun v1.4.4 (arm64-darwin)",
      "68955",
      "43.6 MiB",
      "simulation",
      "6 of 6 enabled",
      "10-Minute Live Volume & Positions Pulse",
      "Harness proxy",
      "Raw /health",
      "Raw /api/status",
      "/api/sportsdesk-desk/health",
    ]) {
      assert(text.includes(expected), `current page is missing ${expected}`);
    }
    assert(
      calls[0] === "/api/sportsdesk-desk/health",
      `first probe was ${calls[0]}, not the same-origin proxy`,
    );

    // The sidebar glyph renders the same measured snapshot as a dot.
    const sidebar = harness.render("sidebar.panellist");
    const sidebarText = textOf(sidebar);
    assert(
      sidebarText.includes("state-success-primary"),
      "sidebar dot is not the success color",
    );
    assert(
      sidebarText.includes("SportsDesk desk: current"),
      "sidebar dot title does not reflect the measured phase",
    );

    harness.dispose();
  },
);

await checkAsync(
  "all five captured fixtures parse into the three overview cards",
  async () => {
    const { harness, calls, tree } = await healthyPage();
    const paths = calls.map((call) => call.url);
    assert(paths.length === 5, `probed ${paths.length} URLs, expected five`);
    assert(
      paths[0] === "/api/sportsdesk-desk/health",
      `first probe was ${paths[0]}`,
    );
    for (const source of ["health", "status", "graph", "kpis", "execution"]) {
      assert(
        paths.includes(`/api/sportsdesk-desk/${source}`),
        `${source} was not probed through the proxy`,
      );
    }
    assert(
      paths.every((path) => path.startsWith("/api/")),
      "a probe skipped the proxy before it was known to be absent",
    );

    const cards = findAll(tree, "spsd-overview");
    assert(cards.length === 3, `rendered ${cards.length} overview cards`);
    const states = new Map(
      cards.map((card) => [
        card.props["data-source"],
        card.props["data-state"],
      ]),
    );
    assert(
      states.get("graph") === "stale",
      `graph chip ${states.get("graph")}`,
    );
    assert(states.get("kpis") === "stale", `kpis chip ${states.get("kpis")}`);
    assert(
      states.get("execution") === "stale",
      `execution chip ${states.get("execution")}`,
    );

    const text = textOf(tree);
    for (const expected of [
      "Market feed",
      "Book",
      "Paper execution",
      "PARTIAL",
      "not_ingested",
      "2026-11-04 11:44:39 UTC",
      "6h ago",
      "64,139",
      "2,276",
      "1,679",
      "596",
      "$224,065.00",
      "$200,065.00",
      "$1,052.25",
      "$1,038.63",
      "-$1,181,208.94",
      "$5,000",
      "0 / 25",
      "kalshi",
      "not live-ready",
      "api_key_id_missing",
      "Blocked",
      "Not blocked",
      "The plan was computed from stale market data",
      "d3a10ed",
      "441 citations",
      "2,640 tests",
      "Last measured",
      "R2 pipelines",
      "Ticker (F402 · 3a)",
      "GSLive tally (3c)",
      "Wagers aggregate",
      "R2 canonical manifests (CAS)",
      "Wagers by state",
      "Syndicate rings",
      "Ops supervisor",
      "Edge topology",
      "gen 2",
    ]) {
      assert(text.includes(expected), `overview page is missing ${expected}`);
    }
    // The feed's own age row is measured in hours, not invented.
    assert(!text.includes("undefined"), "page rendered an undefined value");
    const attention = findOne(tree, "spsd-attention");
    assert(attention !== undefined, "no attention banner for stale signals");
    const attentionCount = Number(attention.props["data-count"]);
    assert(
      attentionCount >= 2,
      `attention count ${attention.props["data-count"]} (feed + R2 sink)`,
    );
    assert(
      text.includes("R2 sink"),
      "stale R2 pipeline sink is not called out in attention",
    );
    harness.dispose();
  },
);

await checkAsync(
  "canonical manifests surface lineage, lineage faults and pointer faults",
  async () => {
    const base = FIXTURE_KPIS.pipeline.r2Manifests;
    const kpisBody = {
      ...FIXTURE_KPIS,
      pipeline: {
        r2: FIXTURE_KPIS.pipeline.r2,
        r2Manifests: {
          "wagers-by-state": base["wagers-by-state"],
          "syndicate-rings": {
            ...base["syndicate-rings"],
            state: "stale",
            stale: true,
            ageSeconds: 200_000,
            reason: "55h old (SLA 1h)",
          },
          "ops-supervisor": {
            ...base["ops-supervisor"],
            circuitState: "OPEN",
            unresolvedGapCents: "500",
            identityOk: false,
          },
          "edge-topology": {
            ...base["edge-topology"],
            state: "missing",
            stale: true,
            ageSeconds: null,
            dataAgeSeconds: null,
            reason: "404 (key does not exist)",
            generation: null,
            merkleRoot: null,
            circuitState: null,
            unresolvedGapCents: null,
            identityOk: null,
          },
        },
      },
    };
    const harness = bootClient(async (url) => {
      const text = String(url);
      if (text.endsWith("/kpis") || text.endsWith("/api/kpis")) {
        return proxiedResponse(url, kpisBody);
      }
      return proxiedResponse(url, fixtureFor(url));
    });
    harness.render("main");
    await settle();
    const tree = harness.render("main");
    const text = textOf(tree);
    for (const expected of [
      "R2 canonical manifests (CAS)",
      "Wagers by state",
      "Syndicate rings",
      "gen 2",
      "circuit OPEN",
      "manifest mismatch",
      "gap 500¢",
      "R2 canonical Syndicate rings is stale",
      "R2 canonical Edge topology is missing",
      "R2 canonical Ops supervisor integrity: circuit OPEN; manifest mismatch; gap 500¢",
    ]) {
      assert(text.includes(expected), `canonical block is missing ${expected}`);
    }
    const attention = findOne(tree, "spsd-attention");
    assert(attention !== undefined, "no attention banner for canonical faults");
    assert(
      Number(attention.props["data-count"]) >= 3,
      `attention count ${attention.props["data-count"]} (canonical faults)`,
    );
    harness.dispose();
  },
);

await checkAsync(
  "fixture agent tree provenance renders not-live chip and source hover",
  async () => {
    const kpisBody = {
      ...FIXTURE_KPIS,
      kpis: {
        ...FIXTURE_KPIS.kpis,
        agents: {
          ...FIXTURE_KPIS.kpis.agents,
          provenance: {
            ageSeconds: 1_063,
            stale: false,
            basis: "fixture",
            source: "scratch/agent-graph.json",
          },
        },
      },
    };
    const harness = bootClient(async (url) => {
      const text = String(url);
      if (text.endsWith("/kpis") || text.endsWith("/api/kpis")) {
        return proxiedResponse(url, kpisBody);
      }
      return proxiedResponse(url, fixtureFor(url));
    });
    harness.render("main");
    await settle();
    const tree = harness.render("main");

    const agentsProv = findByKey(tree, "agents-prov")[0];
    assert(
      agentsProv !== undefined,
      "Book card is missing Agents provenance row (agents-prov)",
    );
    assert(
      agentsProv.props.title === "scratch/agent-graph.json",
      `hover title was ${agentsProv.props.title ?? "(none)"}`,
    );
    const flat = textOf(tree);
    assert(
      flat.includes("provenance") && flat.includes("17m ago"),
      "Agents row should read provenance · 17m ago",
    );
    assert(
      flat.includes("not live"),
      "Agents row is missing the not-live chip",
    );
    harness.dispose();
  },
);

await checkAsync("a failed source blanks only itself", async () => {
  const harness = bootClient(async (url) => {
    const text = String(url);
    if (text.endsWith("/graph")) {
      return jsonBody({ error: "desk service unreachable" }, 502, true);
    }
    return proxiedResponse(url, fixtureFor(url));
  });
  harness.render("main");
  await settle();
  const tree = harness.render("main");
  const cards = findAll(tree, "spsd-overview");
  const states = new Map(
    cards.map((card) => [card.props["data-source"], card.props["data-state"]]),
  );
  assert(states.get("graph") === "error", `graph chip ${states.get("graph")}`);
  assert(states.get("kpis") === "stale", `kpis chip ${states.get("kpis")}`);
  assert(
    states.get("execution") === "stale",
    `execution chip ${states.get("execution")}`,
  );
  const text = textOf(tree);
  for (const expected of [
    "HTTP 502",
    "desk service unreachable",
    "$224,065.00",
    "2,276",
    "kalshi",
    "paper",
  ]) {
    assert(text.includes(expected), `isolated failure lost ${expected}`);
  }
  assert(
    findOne(tree, "spsd-card").props["data-phase"] === "current",
    "a failed overview source changed the service phase",
  );
  assert(
    findAll(tree, "spsd-retry").length === 1,
    "the failed card does not offer exactly one Retry",
  );
  // A first-measurement failure has no last good payload to fall back to.
  const graphCard = cards.find((card) => card.props["data-source"] === "graph");
  assert(
    !textOf(graphCard).includes("64,139"),
    "a failed source rendered unmeasured feed values",
  );
  harness.dispose();
});

await checkAsync("a missing source renders missing, not zero", async () => {
  const harness = bootClient(async (url) => {
    const text = String(url);
    if (text.endsWith("/execution")) {
      return jsonBody({ error: "not found" }, 404, true);
    }
    return proxiedResponse(url, fixtureFor(url));
  });
  harness.render("main");
  await settle();
  const tree = harness.render("main");
  const cards = findAll(tree, "spsd-overview");
  const execution = cards.find(
    (card) => card.props["data-source"] === "execution",
  );
  assert(
    execution !== undefined,
    "no paper-execution card registration is rendered",
  );
  assert(
    execution.props["data-state"] === "missing",
    `execution chip ${execution.props["data-state"]}`,
  );
  const executionText = textOf(execution);
  assert(executionText.includes("HTTP 404"), "missing reason is not shown");
  assert(executionText.includes("Retry"), "missing card has no Retry");
  for (const forbidden of ["$0", "0 / 25", "$5,000", "paper"]) {
    assert(
      !executionText.includes(forbidden),
      `a missing source invented ${forbidden}`,
    );
  }
  const book = cards.find((card) => card.props["data-source"] === "kpis");
  assert(
    textOf(book).includes("$224,065.00"),
    "a missing execution source blanked the book card",
  );
  harness.dispose();
});

await checkAsync(
  "a later failure keeps the last good payload, labelled stale",
  async () => {
    let failGraph = false;
    const harness = bootClient(async (url) => {
      const text = String(url);
      if (failGraph && text.endsWith("/graph")) {
        return jsonBody({ error: "boom" }, 500, true);
      }
      return proxiedResponse(url, fixtureFor(url));
    });
    harness.render("main");
    await settle();
    failGraph = true;
    const onVisibility = harness.document.listeners.get("visibilitychange");
    assert(typeof onVisibility === "function", "no visibility listener");
    onVisibility(); // a poll tick re-probes without resetting the store
    await settle();
    const tree = harness.render("main");
    const text = textOf(tree);
    const cards = findAll(tree, "spsd-overview");
    const graph = cards.find((card) => card.props["data-source"] === "graph");
    assert(
      graph.props["data-state"] === "error",
      `graph chip ${graph.props["data-state"]}`,
    );
    assert(text.includes("HTTP 500"), "failure reason is not shown");
    assert(
      text.includes("Showing the last good measurement from"),
      "the last good payload is not labelled",
    );
    for (const kept of ["PARTIAL", "64,139", "d3a10ed"]) {
      assert(text.includes(kept), `last good payload lost ${kept}`);
    }
    assert(
      findAll(tree, "spsd-retry").length === 1,
      "the failed card has no Retry",
    );
    harness.dispose();
  },
);

await checkAsync("a 2xx non-JSON body is a source error", async () => {
  const harness = bootClient(async (url) => {
    const text = String(url);
    if (text.endsWith("/graph")) return jsonBody("text", 200, true);
    if (text.endsWith("/kpis")) return jsonBody([1, 2], 200, true);
    return proxiedResponse(url, fixtureFor(url));
  });
  harness.render("main");
  await settle();
  const tree = harness.render("main");
  const states = new Map(
    findAll(tree, "spsd-overview").map((card) => [
      card.props["data-source"],
      card.props["data-state"],
    ]),
  );
  assert(states.get("graph") === "error", `graph chip ${states.get("graph")}`);
  assert(states.get("kpis") === "error", `kpis chip ${states.get("kpis")}`);
  const text = textOf(tree);
  assert(
    (text.match(/non-JSON body/g) ?? []).length >= 2,
    "non-JSON bodies are not named",
  );
  harness.dispose();
});

await checkAsync("partial payloads render measured fields only", async () => {
  const harness = bootClient(async (url) => {
    const text = String(url);
    if (text.endsWith("/graph")) {
      return jsonBody(
        { feed: { status: "measured", stale: false } },
        200,
        true,
      );
    }
    if (text.endsWith("/kpis")) {
      return jsonBody({ kpis: { agents: { total: 5 } } }, 200, true);
    }
    if (text.endsWith("/execution")) {
      return jsonBody({ mode: "paper" }, 200, true);
    }
    return proxiedResponse(url, fixtureFor(url));
  });
  harness.render("main");
  await settle();
  const text = textOf(harness.render("main"));
  for (const expected of ["measured", "paper", "5"]) {
    assert(text.includes(expected), `partial page missing ${expected}`);
  }
  for (const absent of ["Customer book", "Counts", "Venues"]) {
    assert(!text.includes(absent), `absent section ${absent} was rendered`);
  }
  assert(
    text.includes("Unknown — the payload has no decisions array."),
    "missing decisions is not rendered as unknown",
  );
  harness.dispose();
});

await checkAsync(
  "attention derives feed and execution conditions",
  async () => {
    const dangerous = {
      ...FIXTURE_EXECUTION,
      mode: "live",
      killSwitch: true,
      policy: { liveEnabled: true, maxOpenIntents: 25 },
      decisions: undefined,
      provenance: { stale: false },
    };
    const harness = bootClient(async (url) =>
      String(url).endsWith("/execution")
        ? proxiedResponse(url, dangerous)
        : proxiedResponse(url, fixtureFor(url)),
    );
    harness.render("main");
    await settle();
    const tree = harness.render("main");
    const text = textOf(tree);
    const attention = findOne(tree, "spsd-attention");
    assert(attention !== undefined, "no attention banner");
    assert(
      attention.props["data-count"] === "5",
      `attention count ${attention.props["data-count"]} (feed + kill + mode + live + stale R2)`,
    );
    for (const expected of [
      "Market feed:",
      "WSS not ingested (not_ingested)",
      "stale (6h ago)",
      "kill switch is on",
      "mode is live",
      "live execution is enabled",
    ]) {
      assert(text.includes(expected), `attention missing ${expected}`);
    }
    harness.dispose();
  },
);

await checkAsync("attention is quiet for a fully healthy desk", async () => {
  const fresh = {
    ...FIXTURE_GRAPH,
    feed: {
      ...FIXTURE_GRAPH.feed,
      status: "measured",
      stale: false,
      wssIngestion: "ingested",
    },
  };
  const healthyExecution = {
    ...FIXTURE_EXECUTION,
    mode: "paper",
    killSwitch: false,
    policy: { liveEnabled: false, maxOpenIntents: 25 },
    provenance: { stale: false },
  };
  const healthyKpis = {
    ...FIXTURE_KPIS,
    kpis: {
      ...FIXTURE_KPIS.kpis,
      pending: {
        ...FIXTURE_KPIS.kpis.pending,
        provenance: { ageSeconds: 1, stale: false },
      },
      ticker: {
        ...FIXTURE_KPIS.kpis.ticker,
        provenance: { ageSeconds: 1, stale: false, partial: false },
      },
    },
    pipeline: {
      r2: Object.fromEntries(
        Object.entries(FIXTURE_KPIS.pipeline.r2).map(([key, value]) => [
          key,
          { ...value, stale: false, state: "fresh" },
        ]),
      ),
    },
  };
  const harness = bootClient(async (url) => {
    const text = String(url);
    if (text.endsWith("/graph")) return proxiedResponse(url, fresh);
    if (text.endsWith("/execution")) {
      return proxiedResponse(url, healthyExecution);
    }
    if (text.endsWith("/kpis") || text.endsWith("/api/kpis")) {
      return proxiedResponse(url, healthyKpis);
    }
    return proxiedResponse(url, fixtureFor(url));
  });
  harness.render("main");
  await settle();
  const tree = harness.render("main");
  assert(
    findOne(tree, "spsd-attention") === undefined,
    "a healthy desk still shows an attention banner",
  );
  harness.dispose();
});

await checkAsync("retry recovers a failed source", async () => {
  let failGraph = true;
  const calls = [];
  const harness = bootClient(async (url) => {
    calls.push(String(url));
    if (failGraph && String(url).endsWith("/graph")) {
      return jsonBody({ error: "boom" }, 500, true);
    }
    return proxiedResponse(url, fixtureFor(url));
  });
  harness.render("main");
  await settle();
  const failed = harness.render("main");
  const graphCard = findAll(failed, "spsd-overview").find(
    (card) => card.props["data-source"] === "graph",
  );
  assert(graphCard.props["data-state"] === "error", "graph did not fail first");
  const before = calls.length;
  failGraph = false;
  const retry = findOne(failed, "spsd-retry");
  assert(retry !== undefined, "no Retry button");
  retry.props.onClick();
  await settle();
  const recovered = harness.render("main");
  const text = textOf(recovered);
  assert(calls.length > before, "Retry started no new probe");
  assert(
    findAll(recovered, "spsd-overview").find(
      (card) => card.props["data-source"] === "graph",
    ).props["data-state"] === "stale",
    "graph did not recover on Retry",
  );
  assert(
    !text.includes("Showing the last good measurement from"),
    "the stale last-good notice survived a successful Retry",
  );
  harness.dispose();
});

await checkAsync(
  "falls back to loopback when the Host half is absent",
  async () => {
    const calls = [];
    const harness = bootClient(async (url) => {
      const text = String(url);
      calls.push(text);
      if (text.startsWith("/api/sportsdesk-desk/")) {
        // The generic Harness 404: no proxy marker, so the client may fall back.
        return jsonBody({ error: "not found" }, 404);
      }
      return proxiedResponse(url, fixtureFor(url));
    });
    harness.render("main");
    await settle();
    const text = JSON.stringify(harness.render("main"));
    assert(
      text.includes("current"),
      "fallback did not reach the current state",
    );
    assert(text.includes("direct loopback"), "fallback source is not direct");
    assert(
      calls.includes("/api/sportsdesk-desk/health"),
      "the proxy was not tried first",
    );
    assert(
      calls.includes("http://127.0.0.1:4020/health"),
      "the loopback fallback was not tried",
    );
    harness.dispose();
  },
);

await checkAsync(
  "stale service renders the missing pieces and restart command",
  async () => {
    const calls = [];
    const harness = bootClient(async (url) => {
      calls.push(String(url));
      if (String(url).endsWith("/health")) {
        const { ingress: _ingress, ...staleHealth } = FIXTURE_HEALTH;
        return proxiedResponse(url, staleHealth);
      }
      return proxiedResponse(url, { error: "not found" }, 404);
    });
    harness.render("main");
    await settle();
    const text = JSON.stringify(harness.render("main"));
    for (const expected of [
      "stale build",
      "/api/status route (HTTP 404)",
      "ingress field on /health",
      "PORT=4020 bun run serve",
      "Stale build",
    ]) {
      assert(text.includes(expected), `stale page is missing ${expected}`);
    }
    // A proxy-marked 404 is authoritative: the remote viewer must not fall back
    // to a loopback URL it cannot reach.
    assert(
      calls.every((url) => url.startsWith("/api/sportsdesk-desk/")),
      `stale classification fell back to ${calls.join(", ")}`,
    );
    harness.dispose();
  },
);

await checkAsync(
  "an older Host half still classifies a proxied 404 as stale",
  async () => {
    const calls = [];
    const harness = bootClient(async (url) => {
      calls.push(String(url));
      if (String(url).endsWith("/health")) {
        const { ingress: _ingress, ...staleHealth } = FIXTURE_HEALTH;
        // No proxy marker: this is what a Host half older than the marker sends.
        return jsonBody(staleHealth);
      }
      return jsonBody({ error: "not found" }, 404);
    });
    harness.render("main");
    await settle();
    const text = JSON.stringify(harness.render("main"));
    assert(
      text.includes("stale build"),
      "older Host half did not classify the proxied 404 as stale",
    );
    // The proxy answered /health, so it is present; a 404 for the other routes
    // is authoritative and must not fall back to an unreachable loopback.
    assert(
      calls.every((url) => url.startsWith("/api/sportsdesk-desk/")),
      `older Host half fell back to ${calls.join(", ")}`,
    );
    harness.dispose();
  },
);

await checkAsync(
  "refused health probe renders service down and the start command",
  async () => {
    const harness = bootClient(async () => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:4020");
    });
    harness.render("main");
    await settle();
    const text = JSON.stringify(harness.render("main"));
    for (const expected of [
      "service down",
      "PORT=4020 bun run serve",
      "connect ECONNREFUSED",
    ]) {
      assert(text.includes(expected), `down page is missing ${expected}`);
    }
    harness.dispose();
  },
);

await checkAsync("an /api/status 5xx is unknown, never current", async () => {
  const harness = bootClient(async (url) =>
    String(url).endsWith("/health")
      ? proxiedResponse(url, FIXTURE_HEALTH)
      : jsonBody({ error: "boom" }, 500, true),
  );
  harness.render("main");
  await settle();
  const text = JSON.stringify(harness.render("main"));
  assert(text.includes("status probe failed"), "5xx probe is not unknown");
  assert(!text.includes(">current<"), "5xx probe was reported as current");
  harness.dispose();
});

check("the desk exposes latency history and a diagnostics copy", () => {
  const harness = bootClient(async (url) =>
    proxiedResponse(url, fixtureFor(url)),
  );
  const tree = harness.render("main");
  const text = JSON.stringify(tree);
  assert(text.includes("spsd-latency"), "no latency strip");
  assert(
    text.includes("No successful probes yet"),
    "the empty latency strip is not honest",
  );
  const source = read("client.js");
  assert(source.includes("navigator.clipboard"), "no clipboard copy path");
  assert(source.includes("polyline"), "no latency sparkline");
  assert(source.includes("copyDiagnostics"), "no diagnostics copy action");
  harness.dispose();
});

/* --- live stream (SSE) -------------------------------------------------- */

/**
 * Two summary frames shaped like the running desk's `/api/graph/stream` body
 * (measured 2026-11-05), with the counters moved between them so the card has
 * one real delta of each kind to render.
 */
const LIVE_FRAME_ONE = JSON.stringify({
  feed: {
    status: "measured",
    dataMode: "PARTIAL",
    wssIngestion: "not_ingested",
    pollSequence: 1,
    lastUpdatedIso: "2026-11-04T20:00:38.143Z",
    ageSeconds: 15146,
    stale: true,
    counts: {
      activeWallets: 23,
      openLegs: 90,
      openExposureUsd: 15609,
      pendingBets: 14,
      ipClusters: 13,
    },
  },
  repo: { head: "5e4b493", branch: "feat/dashboard-markdown" },
});
const LIVE_FRAME_TWO = JSON.stringify({
  feed: {
    status: "measured",
    dataMode: "PARTIAL",
    wssIngestion: "not_ingested",
    pollSequence: 2,
    lastUpdatedIso: "2026-11-04T20:01:38.143Z",
    ageSeconds: 15086,
    stale: true,
    counts: {
      activeWallets: 23,
      openLegs: 90,
      openExposureUsd: 16609,
      pendingBets: 16,
      ipClusters: 13,
    },
  },
  repo: { head: "5e4b493", branch: "feat/dashboard-markdown" },
});
const LIVE_SSE = [
  `event: summary\ndata: ${LIVE_FRAME_ONE}\n\n`,
  ": heartbeat 1793822438143\n\n",
  `event: summary\ndata: ${LIVE_FRAME_TWO}\n\n`,
  ": heartbeat 1793822439143\n\n",
];

await checkAsync(
  "live stream renders frames, heartbeats and counter deltas",
  async () => {
    const streamCalls = [];
    const harness = bootClient(
      async (url, init) => {
        if (String(url).includes("/stream")) {
          streamCalls.push(String(url));
          return streamResponse(LIVE_SSE, {
            stayOpen: true,
            signal: init?.signal,
          });
        }
        return proxiedResponse(url, fixtureFor(url));
      },
      { stream: "honor" },
    );
    harness.render("main");
    await settle();
    const tree = harness.render("main");
    const text = JSON.stringify(tree);
    const card = findOne(tree, "spsd-live");
    assert(card !== undefined, "no live card rendered");
    assert(
      card.props["data-live-state"] === "streaming",
      `live card state is ${card.props["data-live-state"]}`,
    );
    for (const expected of [
      "Live stream",
      "streaming",
      "2 frames",
      "Heartbeats",
      "Pending bets 14 → 16",
      "Open exposure $15,609 → $16,609",
      "measured",
    ]) {
      assert(text.includes(expected), `live card is missing ${expected}`);
    }
    assert(
      streamCalls.length === 1 &&
        streamCalls[0] === "/api/sportsdesk-desk/stream",
      `unexpected stream calls: ${streamCalls.join(", ")}`,
    );
    harness.dispose();
  },
);

await checkAsync(
  "live stream marks a marked 404 as unavailable, not down",
  async () => {
    const calls = [];
    const harness = bootClient(
      async (url) => {
        calls.push(String(url));
        return jsonBody({ error: "stream_route_missing" }, 404, true);
      },
      { stream: "honor" },
    );
    harness.render("main");
    await settle();
    const tree = harness.render("main");
    const text = JSON.stringify(tree);
    const card = findOne(tree, "spsd-live");
    assert(card !== undefined, "no live card rendered");
    assert(
      card.props["data-live-state"] === "unavailable",
      `live card state is ${card.props["data-live-state"]}`,
    );
    assert(text.includes("no stream route"), "missing the unavailable label");
    assert(
      text.includes("live stream route is not in this running build"),
      "missing the unavailable explanation",
    );
    const streamCalls = calls.filter((url) => String(url).includes("/stream"));
    // A re-render after the 404 may retry the stream; what matters is that it
    // never leaves the proxy for a loopback URL the viewer cannot reach.
    assert(streamCalls.length >= 1, "the live stream was never attempted");
    assert(
      streamCalls.every((url) => url === "/api/sportsdesk-desk/stream"),
      `a marked 404 fell back to ${streamCalls.join(", ")}`,
    );
    harness.dispose();
  },
);

await checkAsync(
  "live stream falls back to loopback when the Host half has no route",
  async () => {
    const calls = [];
    const harness = bootClient(
      async (url, init) => {
        calls.push(String(url));
        if (String(url) === "/api/sportsdesk-desk/stream") {
          // Unmarked: this Harness did not register the streaming proxy.
          return jsonBody({}, 404, false);
        }
        if (String(url).includes("/stream")) {
          return streamResponse(": heartbeat 1\n\n", {
            stayOpen: true,
            signal: init?.signal,
          });
        }
        return proxiedResponse(url, fixtureFor(url));
      },
      { stream: "honor" },
    );
    harness.render("main");
    await settle();
    const card = findOne(harness.render("main"), "spsd-live");
    assert(
      card.props["data-live-state"] === "streaming",
      `loopback stream not used (${card.props["data-live-state"]})`,
    );
    assert(
      calls.includes("http://127.0.0.1:4020/api/graph/stream"),
      "no loopback stream fallback",
    );
    harness.dispose();
  },
);

await checkAsync(
  "a non-SSE proxy answer is not parsed as a live stream",
  async () => {
    const calls = [];
    const harness = bootClient(
      async (url) => {
        calls.push(String(url));
        if (String(url) === "/api/sportsdesk-desk/stream") {
          // The Harness answered a path it does not route with something that
          // is not an event stream, and without the proxy marker.
          return {
            status: 200,
            headers: {
              get: (name) =>
                name.toLowerCase() === "content-type"
                  ? "text/html; charset=utf-8"
                  : null,
            },
          };
        }
        if (String(url).includes("/stream")) {
          throw new Error("Failed to fetch");
        }
        return proxiedResponse(url, fixtureFor(url));
      },
      { stream: "honor" },
    );
    harness.render("main");
    await settle();
    const card = findOne(harness.render("main"), "spsd-live");
    assert(card !== undefined, "no live card rendered");
    // The HTML must never be parsed as frames; with the poll fixtures present
    // the honest outcome is the polling fallback (or unavailable without them).
    assert(
      ["polling", "unavailable"].includes(card.props["data-live-state"]),
      `non-SSE answer rendered as ${card.props["data-live-state"]}`,
    );
    assert(
      !JSON.stringify(card).includes("frames ·"),
      "the HTML body was counted as stream frames",
    );
    assert(
      calls.includes("http://127.0.0.1:4020/api/graph/stream"),
      "a non-SSE proxy answer did not try the loopback fallback",
    );
    harness.dispose();
  },
);

await checkAsync(
  "a non-SSE proxy answer still falls back to a real loopback stream",
  async () => {
    const harness = bootClient(
      async (url, init) => {
        if (String(url) === "/api/sportsdesk-desk/stream") {
          return {
            status: 200,
            headers: {
              get: (name) =>
                name.toLowerCase() === "content-type"
                  ? "text/html; charset=utf-8"
                  : null,
            },
          };
        }
        if (String(url).includes("/stream")) {
          return streamResponse(": heartbeat 1\n\n", {
            stayOpen: true,
            signal: init?.signal,
          });
        }
        return proxiedResponse(url, fixtureFor(url));
      },
      { stream: "honor" },
    );
    harness.render("main");
    await settle();
    const card = findOne(harness.render("main"), "spsd-live");
    assert(
      card.props["data-live-state"] === "streaming",
      `loopback stream not used (${card.props["data-live-state"]})`,
    );
    harness.dispose();
  },
);

await checkAsync(
  "an absent stream route falls back to the polled graph",
  async () => {
    // The default stream stub is a proxy-marked 404; the poll fixtures are real.
    const harness = bootClient(
      async (url) => proxiedResponse(url, fixtureFor(url)),
      { stream: "unavailable" },
    );
    harness.render("main");
    await settle();
    const tree = harness.render("main");
    const card = findOne(tree, "spsd-live");
    assert(card !== undefined, "no live card rendered");
    assert(
      card.props["data-live-state"] === "polling",
      `absent stream rendered as ${card.props["data-live-state"]}`,
    );
    const cardText = JSON.stringify(card);
    for (const expected of [
      "polling fallback",
      "Last poll",
      "15 s graph probe",
    ]) {
      assert(
        cardText.includes(expected),
        `polling fallback is missing ${expected}`,
      );
    }
    const pageText = textOf(tree);
    for (const expected of ["Pending bets", "$64,139"]) {
      assert(
        pageText.includes(expected),
        `polling fallback is missing ${expected}`,
      );
    }
    harness.dispose();
  },
);

await checkAsync("polling fallback shows poll-to-poll deltas", async () => {
  let graphCalls = 0;
  const harness = bootClient(
    async (url) => {
      if (String(url).endsWith("/graph")) {
        graphCalls += 1;
        const body = JSON.parse(JSON.stringify(FIXTURE_GRAPH));
        if (graphCalls > 1) body.feed.counts.pendingBets = 16;
        return proxiedResponse(url, body);
      }
      return proxiedResponse(url, fixtureFor(url));
    },
    { stream: "unavailable" },
  );
  harness.render("main");
  await settle();
  const first = harness.render("main");
  assert(
    findOne(first, "spsd-live").props["data-live-state"] === "polling",
    "the first render is not polling",
  );
  const refresh = findAll(first, "spsd-btn").find((button) =>
    JSON.stringify(button.children).includes("Refresh"),
  );
  assert(refresh !== undefined, "no Refresh button");
  assert(
    typeof refresh.props.onClick === "function",
    "the Refresh button has no click handler",
  );
  refresh.props.onClick();
  await settle();
  const card = findOne(harness.render("main"), "spsd-live");
  const text = JSON.stringify(card);
  assert(
    text.includes("Pending bets 14 → 16"),
    "the poll-to-poll delta was not rendered",
  );
  assert(
    text.includes("Changes between probes"),
    "the polling change list has no label",
  );
  harness.dispose();
});

await checkAsync("only the desk page opens the live stream", async () => {
  const calls = [];
  const harness = bootClient(
    async (url) => {
      calls.push(String(url));
      return proxiedResponse(url, fixtureFor(url));
    },
    { stream: "honor" },
  );
  harness.render("sidebar.panellist");
  await settle();
  assert(
    !calls.some((url) => String(url).includes("/stream")),
    "the sidebar glyph opened a stream",
  );
  harness.dispose();
});

check("page chrome uses theme tokens, not literal colors", () => {
  const harness = bootClient(async (url) =>
    proxiedResponse(url, fixtureFor(url)),
  );
  const tree = harness.render("main");
  const style = tree.children.find((child) => child?.type === "style");
  assert(style !== undefined, "panel renders no style element");
  const css = style.children.join("\n");
  assert(css.includes("var(--dsw-alias-"), "CSS references no theme tokens");
  assert(!/#[0-9a-f]{3,8}\b/i.test(css), "CSS contains a literal hex color");
  assert(!/\brgba?\(/.test(css), "CSS contains a literal rgb()/rgba() color");
  assert(
    css.includes("@media (min-width: 900px)"),
    "CSS has no responsive two-column breakpoint",
  );
  const selectors = css.match(/^\.[a-zA-Z][\w-]*/gm) ?? [];
  assert(selectors.length > 40, "CSS defines too few class rules");
  for (const selector of selectors) {
    assert(
      selector.startsWith(".spsd-"),
      `CSS selector ${selector} is not prefixed spsd-`,
    );
  }
  // Scan executable code only: the file's doc comments intentionally describe
  // what it does NOT do ("no app-root or page-body writes"), which a raw
  // source scan would misread as a write.
  const source = codeOnly(read("client.js"));
  assert(
    !/@deepseek-ai\/dsh-client-ui-primitives/.test(source),
    "imports Harness primitives",
  );
  assert(
    !/document\.(body|documentElement)/.test(source),
    "touches the document outside its slot",
  );
  assert(
    /document\.visibilityState/.test(source),
    "the poll loop no longer reads document.visibilityState",
  );
  assert(
    /document\.addEventListener\(\s*"visibilitychange"/.test(source) &&
      /document\.removeEventListener\(\s*"visibilitychange"/.test(source),
    "the visibility listener is not added and removed symmetrically",
  );
  assert(!/dangerouslySetInnerHTML/.test(source), "uses innerHTML");
  assert(!/\.innerHTML\s*=/.test(source), "writes innerHTML");
  assert(
    !/window\.(confirm|alert|prompt)\s*\(/.test(source),
    "uses a blocking browser dialog",
  );
  assert(
    !/from\s+["']@deepseek-ai\//.test(source) &&
      !/require\(["']@deepseek-ai\//.test(source),
    "imports a Harness Client package",
  );
  harness.dispose();
});

await checkAsync(
  "disposal removes registrations and stops publishing",
  async () => {
    const pending = [];
    const signals = [];
    const harness = bootClient((url, init) => {
      signals.push(init?.signal);
      return new Promise((resolve) => {
        pending.push(() => resolve(proxiedResponse(url, fixtureFor(url))));
      });
    });
    const mainEntry = harness.mainEntry();
    const seat = harness.capturedSeat();
    const renderNow = () => mainEntry.component({ t: seat });
    // The first render mounts and starts both loops; the live card's initial
    // "connecting" state is measured (a connection was opened), so capture the
    // baseline from the render that already includes it.
    harness.render("main");
    const before = textOf(renderNow());
    await settle();
    assert(pending.length >= 1, "no probe started");
    assert(textOf(renderNow()) === before, "an unresolved probe published");
    harness.dispose();
    assert(
      harness.registrations.length === 0,
      `slot registrations survived disposal (${harness.registrations.length})`,
    );
    assert(
      harness.dictionaries.size === 0,
      "locale dictionary survived disposal",
    );
    assert(
      harness.document.removed >= 1,
      "disposal did not remove the visibility listener",
    );
    assert(
      signals.length > 0 && signals.every((signal) => signal?.aborted === true),
      "disposal did not abort the in-flight request",
    );
    for (let round = 0; round < 12 && pending.length > 0; round += 1) {
      const batch = pending.splice(0);
      for (const resolve of batch) resolve();
      await settle();
    }
    assert(textOf(renderNow()) === before, "a probe published after disposal");
  },
);

await checkAsync("the sidebar dot tracks the service phase only", async () => {
  const { harness, tree } = await healthyPage();
  const sidebarText = textOf(harness.render("sidebar.panellist"));
  assert(
    sidebarText.includes("state-success-primary"),
    "sidebar dot is not success for a current service",
  );
  assert(
    sidebarText.includes("SportsDesk desk: current"),
    "sidebar title does not track the service phase",
  );
  // A stale overview source must not change the glyph.
  assert(
    findAll(tree, "spsd-overview").some(
      (card) => card.props["data-state"] === "stale",
    ),
    "fixture did not produce a stale overview source",
  );
  harness.dispose();

  const downHarness = bootClient(async () => {
    throw new Error("connect ECONNREFUSED 127.0.0.1:4020");
  });
  downHarness.render("main");
  await settle();
  const downSidebar = textOf(downHarness.render("sidebar.panellist"));
  assert(
    downSidebar.includes("state-error-primary"),
    "sidebar dot is not error when the service is down",
  );
  assert(
    downSidebar.includes("SportsDesk desk: service down"),
    "sidebar title does not report the down phase",
  );
  downHarness.dispose();
});

/* --- live bridge (WebSocket) -------------------------------------------- */

const BRIDGE_LOCATION = { host: "127.0.0.1:3080", protocol: "http:" };

await checkAsync(
  "the desk bridge subscribes, pings and counts frames",
  async () => {
    const { FakeWebSocket, instances } = fakeWebSocketHarness();
    const harness = bootClient(
      async (url) => proxiedResponse(url, fixtureFor(url)),
      { webSocket: FakeWebSocket, location: BRIDGE_LOCATION },
    );
    harness.render("main");
    await settle();
    assert(instances.length === 1, `opened ${instances.length} sockets`);
    const socket = instances[0];
    assert(
      socket.url === "ws://127.0.0.1:3080/api/sportsdesk-desk/ws",
      `bridge url ${socket.url}`,
    );
    assert(
      socket.protocols.includes("sportsdesk.bridge.v1"),
      "bridge subprotocol missing",
    );
    socket.open();
    const sent = socket.sent.map((frame) => JSON.parse(frame));
    assert(
      sent.some(
        (message) =>
          message.type === "SUBSCRIBE" && message.channel === "f402-bet-ticker",
      ),
      "the ticker topic was not subscribed",
    );
    assert(
      sent.some((message) => message.type === "PING"),
      "no PING was sent on open",
    );
    socket.message({ type: "SUBSCRIBED", channel: "f402-bet-ticker" });
    socket.message({ type: "PONG", ts: Date.now() });
    socket.message({ kind: "f402-bet-ticker", count: 12 });
    const tree = harness.render("main");
    const card = findOne(tree, "spsd-bridge");
    assert(card !== undefined, "no bridge card rendered");
    assert(
      card.props["data-bridge-state"] === "subscribed",
      `bridge state ${card.props["data-bridge-state"]}`,
    );
    const text = JSON.stringify(card);
    for (const expected of [
      "Live bridge",
      "f402-bet-ticker",
      "count 12",
      "Frames",
    ]) {
      assert(text.includes(expected), `bridge card is missing ${expected}`);
    }
    harness.dispose();
    assert(
      socket.closeCode === 1000,
      `disposal closed with ${socket.closeCode}`,
    );
  },
);

await checkAsync(
  "a pre-open bridge failure falls back to the desk loopback",
  async () => {
    const { FakeWebSocket, instances } = fakeWebSocketHarness();
    const harness = bootClient(
      async (url) => proxiedResponse(url, fixtureFor(url)),
      { webSocket: FakeWebSocket, location: BRIDGE_LOCATION },
    );
    harness.render("main");
    await settle();
    assert(instances.length === 1, `opened ${instances.length} sockets`);
    instances[0].serverError();
    instances[0].serverClose(1006, "refused");
    await settle();
    assert(
      instances.length === 2,
      `fallback opened ${instances.length} sockets`,
    );
    assert(
      instances[1].url === "ws://127.0.0.1:4020/api/live-bets",
      `fallback url ${instances[1].url}`,
    );
    harness.dispose();
  },
);

await checkAsync(
  "a 1006 close after opening reconnects with backoff",
  async () => {
    const { FakeWebSocket, instances } = fakeWebSocketHarness();
    const harness = bootClient(
      async (url) => proxiedResponse(url, fixtureFor(url)),
      { webSocket: FakeWebSocket, location: BRIDGE_LOCATION },
    );
    harness.render("main");
    await settle();
    instances[0].open();
    instances[0].serverError();
    instances[0].serverClose(1006, "gone");
    const card = findOne(harness.render("main"), "spsd-bridge");
    assert(
      card.props["data-bridge-state"] === "reconnecting",
      `state after 1006 ${card.props["data-bridge-state"]}`,
    );
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    assert(
      instances.length === 2,
      `no reconnect after backoff (${instances.length})`,
    );
    harness.dispose();
  },
);

await checkAsync(
  "hiding the tab pauses the bridge and showing resumes it",
  async () => {
    const { FakeWebSocket, instances } = fakeWebSocketHarness();
    const harness = bootClient(
      async (url) => proxiedResponse(url, fixtureFor(url)),
      { webSocket: FakeWebSocket, location: BRIDGE_LOCATION },
    );
    harness.render("main");
    await settle();
    instances[0].open();
    const listener = harness.document.listeners.get("visibilitychange");
    assert(typeof listener === "function", "no visibility listener");
    harness.document.visibilityState = "hidden";
    listener();
    assert(instances[0].closeCode === 1000, "the bridge did not close on hide");
    const hiddenCard = findOne(harness.render("main"), "spsd-bridge");
    assert(
      hiddenCard.props["data-bridge-state"] === "paused",
      `hidden state ${hiddenCard.props["data-bridge-state"]}`,
    );
    harness.document.visibilityState = "visible";
    listener();
    assert(instances.length === 2, `no reopen on show (${instances.length})`);
    harness.dispose();
  },
);

check("the bridge card reports an unsupported browser", () => {
  const harness = bootClient(async (url) =>
    proxiedResponse(url, fixtureFor(url)),
  );
  // The first render reads the store before its mount effect publishes; the
  // second render observes the "unsupported" state.
  harness.render("main");
  const card = findOne(harness.render("main"), "spsd-bridge");
  assert(card !== undefined, "no bridge card rendered");
  assert(
    card.props["data-bridge-state"] === "unsupported",
    `state ${card.props["data-bridge-state"]}`,
  );
  harness.dispose();
});

/* --- host half ---------------------------------------------------------- */

/**
 * Capture the routes the Host half registers and answer `getOrigin` like the
 * real `webServer` service does. `register` returns a disposer that removes the
 * route, matching the webServer contract the Host half relies on.
 */
function fakeWebServer(origin = "https://dsh.example") {
  const routes = [];
  const upgradeRoutes = [];
  let disposals = 0;
  let upgradeDisposals = 0;
  const server = {
    routes,
    upgradeRoutes,
    disposals: () => disposals,
    upgradeDisposals: () => upgradeDisposals,
    getOrigin: () => origin,
    register(route) {
      routes.push(route);
      return () => {
        const index = routes.indexOf(route);
        if (index >= 0) routes.splice(index, 1);
        disposals += 1;
      };
    },
    registerUpgrade(route) {
      upgradeRoutes.push(route);
      return () => {
        const index = upgradeRoutes.indexOf(route);
        if (index >= 0) upgradeRoutes.splice(index, 1);
        upgradeDisposals += 1;
      };
    },
    /** Deliver the webServer service to the `ctx.inject` callback. */
    instantiate(callback) {
      callback({ webServer: server });
    },
  };
  return server;
}

function fakeRes() {
  const out = {
    status: null,
    headers: null,
    body: null,
    chunks: [],
    ended: false,
    listeners: new Map(),
  };
  return {
    out,
    writeHead(status, headers) {
      out.status = status;
      out.headers = headers;
    },
    flushHeaders() {},
    write(chunk) {
      out.chunks.push(chunk);
      return true;
    },
    end(body) {
      if (body !== undefined) out.body = body;
      out.ended = true;
    },
    once(type, handler) {
      out.listeners.set(type, handler);
    },
    off(type) {
      out.listeners.delete(type);
    },
  };
}

/** Concatenate the chunks a streaming handler wrote to a fake response. */
function concatChunks(chunks) {
  const encoder = new TextEncoder();
  const arrays = chunks.map((chunk) =>
    typeof chunk === "string" ? encoder.encode(chunk) : chunk,
  );
  const total = arrays.reduce((sum, array) => sum + array.byteLength, 0);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const array of arrays) {
    merged.set(array, offset);
    offset += array.byteLength;
  }
  return merged;
}

/**
 * A response-shaped object for one SSE body. `stayOpen` keeps the stream open
 * after the enqueued bytes (the real service does this between frames) and
 * errors the body when `signal` aborts, so disposal can settle it.
 */
function streamResponse(
  text,
  { stayOpen = false, proxied = true, signal = null } = {},
) {
  const encoder = new TextEncoder();
  const chunks = Array.isArray(text) ? text : [text];
  return {
    status: 200,
    headers: {
      get: (name) => {
        const key = name.toLowerCase();
        if (key === "content-type") return "text/event-stream; charset=utf-8";
        if (key === "x-sportsdesk-desk-proxy") {
          return proxied ? "/api/graph/stream" : null;
        }
        return null;
      },
    },
    body: new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        if (!stayOpen) {
          controller.close();
          return;
        }
        const onAbort = () => {
          try {
            controller.error(new Error("stream aborted"));
          } catch {
            // ignore: stream controller may already be closed on abort
          }
        };
        if (signal !== null) {
          if (signal.aborted) onAbort();
          else signal.addEventListener("abort", onAbort, { once: true });
        }
      },
    }),
  };
}

/**
 * Apply the Host half against a fake webServer. `deferInjection` returns before
 * the webServer callback runs, so a test can dispose and only then deliver the
 * service (the callback-after-disposal path the Host half guards).
 */
async function bootHost({
  origin = "https://dsh.example",
  deferInjection = false,
  config,
} = {}) {
  const module = await import("./index.js");
  const webServer = fakeWebServer(origin);
  let pending = null;
  const dispose = module.apply(
    {
      inject(_deps, callback) {
        if (deferInjection) {
          pending = callback;
          return;
        }
        webServer.instantiate(callback);
      },
    },
    config,
  );
  return {
    routes: webServer.routes,
    upgradeRoutes: webServer.upgradeRoutes,
    disposals: webServer.disposals,
    upgradeDisposals: webServer.upgradeDisposals,
    dispose,
    deliver() {
      if (pending === null) throw new Error("no deferred injection");
      webServer.instantiate(pending);
    },
  };
}

/** The allowlist the Host half must register, proxy path -> upstream path. */
const ALLOWLIST = new Map([
  ["/api/sportsdesk-desk/health", "/health"],
  ["/api/sportsdesk-desk/status", "/api/status"],
  ["/api/sportsdesk-desk/graph", "/api/graph/summary"],
  ["/api/sportsdesk-desk/kpis", "/api/kpis"],
  ["/api/sportsdesk-desk/execution", "/api/execution/plan"],
  ["/api/sportsdesk-desk/stream", "/api/graph/stream"],
]);

/** Run `body` against a temporary global fetch stub, then restore it. */
async function withFetchStub(fetchImpl, body) {
  const original = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    return await body();
  } finally {
    globalThis.fetch = original;
  }
}

await checkAsync("host resolveDeskOrigin honors config.apiPort", async () => {
  const module = await import("./index.js");
  assert(
    module.resolveDeskOrigin(undefined) === "http://127.0.0.1:4020",
    "default port",
  );
  assert(
    module.resolveDeskOrigin({ apiPort: 3000 }) === "http://127.0.0.1:3000",
    "numeric apiPort",
  );
  assert(
    module.resolveDeskOrigin({ apiPort: "3000" }) === "http://127.0.0.1:3000",
    "string apiPort",
  );
});

await checkAsync(
  "host proxy uses config.apiPort for upstream fetch",
  async () => {
    const host = await bootHost({ config: { apiPort: 3000 } });
    const health = host.routes.find(
      (candidate) => candidate.path === "/api/sportsdesk-desk/health",
    ).handler;
    let seenUrl = "";
    await withFetchStub(
      async (url) => {
        seenUrl = String(url);
        return upstreamBody('{"status":"healthy"}', 200);
      },
      () => health({ method: "GET", headers: {} }, fakeRes()),
    );
    assert(
      seenUrl === "http://127.0.0.1:3000/health",
      `upstream was ${seenUrl}`,
    );
    host.dispose();
  },
);

await checkAsync("host validates the WebSocket bridge handshake", async () => {
  const module = await import("./index.js");
  const key = "dGhlIHNhbXBsZSBub25jZQ==";
  assert(
    module.websocketAcceptKey(key) === "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=",
    "RFC 6455 accept key mismatch",
  );
  assert(module.isValidWebSocketKey(key), "valid key rejected");
  for (const bad of [
    "",
    "not-base64",
    "AAAA",
    "dGhlIHNhbXBsZSBub25jZQ",
    "////",
  ]) {
    assert(!module.isValidWebSocketKey(bad), `invalid key accepted: ${bad}`);
  }
  const handshake = module.buildBridgeHandshake(4020, key);
  for (const expected of [
    "GET /api/live-bets HTTP/1.1",
    "Host: 127.0.0.1:4020",
    "Sec-WebSocket-Protocol: sportsdesk.bridge.v1",
    `Sec-WebSocket-Key: ${key}`,
  ]) {
    assert(handshake.includes(expected), `handshake missing ${expected}`);
  }
  const head = module.parseUpgradeHead(
    "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: x\r\n\r\n",
  );
  assert(head.status === 101, `status ${head.status}`);
  assert(head.headers["sec-websocket-accept"] === "x", "headers not parsed");
  const refused = module.parseUpgradeHead("HTTP/1.1 401 Unauthorized\r\n\r\n");
  assert(refused.status === 401, `refused status ${refused.status}`);
});

await checkAsync(
  "host registers a WebSocket tunnel and refuses foreign origins",
  async () => {
    const host = await bootHost();
    const route = host.upgradeRoutes.find(
      (candidate) => candidate.path === "/api/sportsdesk-desk/ws",
    );
    assert(route !== undefined, "no WebSocket upgrade route");
    assert(typeof route.handler === "function", "no upgrade handler");
    const foreign = {
      text: "",
      end(value) {
        this.text = value;
      },
    };
    route.handler(
      { method: "GET", headers: { origin: "https://evil.example" } },
      foreign,
      Buffer.alloc(0),
    );
    assert(
      foreign.text.includes("403"),
      `foreign origin answered ${foreign.text.slice(0, 40)}`,
    );
    const noProtocol = {
      text: "",
      end(value) {
        this.text = value;
      },
    };
    route.handler(
      {
        method: "GET",
        headers: { origin: "https://dsh.example" },
      },
      noProtocol,
      Buffer.alloc(0),
    );
    assert(
      noProtocol.text.includes("400") &&
        noProtocol.text.includes("protocol_required"),
      `missing protocol answered ${noProtocol.text.slice(0, 60)}`,
    );
    host.dispose();
    assert(
      host.upgradeRoutes.length === 0,
      "the upgrade route survived disposal",
    );
    assert(
      host.upgradeDisposals() === 1,
      `disposed ${host.upgradeDisposals()} upgrade routes`,
    );
  },
);

await checkAsync(
  "host registers the allowlisted GET proxy routes",
  async () => {
    const host = await bootHost();
    assert(
      host.routes.length === ALLOWLIST.size,
      `registered ${host.routes.length} routes, expected ${ALLOWLIST.size}`,
    );
    for (const [path, target] of ALLOWLIST) {
      const route = host.routes.find((candidate) => candidate.path === path);
      assert(route !== undefined, `missing route ${path}`);
      assert(route.kind === "exact", `${path} is not an exact route`);
      assert(typeof route.handler === "function", `${path} has no handler`);
      assert(
        host.routes.filter((candidate) => candidate.path === path).length === 1,
        `${path} registered twice`,
      );
      assert(
        host.routes.some(
          (candidate) =>
            candidate.path === path && candidate.handler.length <= 2,
        ),
        `${target} handler shape`,
      );
    }
    assert(
      typeof host.dispose === "function",
      "apply does not return a disposal function",
    );
  },
);

await checkAsync("host refuses non-GET and foreign origins", async () => {
  const host = await bootHost();
  const health = host.routes.find(
    (candidate) => candidate.path === "/api/sportsdesk-desk/health",
  ).handler;

  const post = fakeRes();
  await health({ method: "POST", headers: {} }, post);
  assert(post.out.status === 405, `POST answered ${post.out.status}`);
  assert(
    post.out.headers["x-sportsdesk-desk-proxy"] === "/health",
    "405 does not carry the proxy marker",
  );

  const foreign = fakeRes();
  await health(
    { method: "GET", headers: { origin: "https://evil.example" } },
    foreign,
  );
  assert(
    foreign.out.status === 403,
    `foreign Origin answered ${foreign.out.status}`,
  );
  assert(
    foreign.out.headers["x-sportsdesk-desk-proxy"] === "/health",
    "403 does not carry the proxy marker",
  );

  // A same-origin GET may omit Origin entirely (same-origin fetch does).
  const sameOrigin = fakeRes();
  await withFetchStub(
    async () => upstreamBody('{"ok":true}'),
    () => health({ method: "GET", headers: {} }, sameOrigin),
  );
  assert(
    sameOrigin.out.status === 200,
    `same-origin answered ${sameOrigin.out.status}`,
  );
  assert(
    sameOrigin.out.headers["cache-control"] === "no-store",
    "success response is cacheable",
  );
});

await checkAsync(
  "host forwards upstream status/body and 502s an unreachable service",
  async () => {
    const host = await bootHost();
    const health = host.routes.find(
      (candidate) => candidate.path === "/api/sportsdesk-desk/health",
    ).handler;

    const ok = fakeRes();
    await withFetchStub(
      async (url, init) => {
        assert(
          init?.signal !== undefined,
          "upstream fetch carries no abort signal",
        );
        assert(
          String(url) === "http://127.0.0.1:4020/health",
          `unexpected upstream URL ${url}`,
        );
        return upstreamBody('{"status":"healthy"}', 200);
      },
      () => health({ method: "GET", headers: {} }, ok),
    );
    assert(ok.out.status === 200, `upstream 200 answered ${ok.out.status}`);
    assert(ok.out.body === '{"status":"healthy"}', "body not forwarded");
    assert(
      ok.out.headers["content-type"] === "application/json",
      "content-type not forwarded",
    );
    assert(
      ok.out.headers["x-sportsdesk-desk-proxy"] === "/health",
      "response does not carry the proxy marker",
    );

    const missing = fakeRes();
    await withFetchStub(
      async () => upstreamBody("{}", 404),
      () => health({ method: "GET", headers: {} }, missing),
    );
    assert(
      missing.out.status === 404,
      `upstream 404 answered ${missing.out.status}`,
    );
    assert(
      missing.out.headers["x-sportsdesk-desk-proxy"] === "/health",
      "forwarded 404 lost the proxy marker",
    );

    const down = fakeRes();
    await withFetchStub(
      async () => {
        throw new Error("connect ECONNREFUSED 127.0.0.1:4020");
      },
      () => health({ method: "GET", headers: {} }, down),
    );
    assert(
      down.out.status === 502,
      `unreachable service answered ${down.out.status}`,
    );
    const payload = JSON.parse(down.out.body);
    assert(payload.error === "desk service unreachable", "502 error token");
    assert(
      String(payload.detail).includes("ECONNREFUSED"),
      "502 does not carry the upstream detail",
    );
    assert(
      down.out.headers["x-sportsdesk-desk-proxy"] === "/health",
      "502 does not carry the proxy marker",
    );
  },
);

await checkAsync("host refuses an oversized upstream document", async () => {
  const host = await bootHost();
  const graph = host.routes.find(
    (candidate) => candidate.path === "/api/sportsdesk-desk/graph",
  ).handler;
  const oversized = "x".repeat(512 * 1024 + 1);
  const res = fakeRes();
  await withFetchStub(
    async () => upstreamBody(oversized, 200),
    () => graph({ method: "GET", headers: {} }, res),
  );
  assert(res.out.status === 502, `oversized body answered ${res.out.status}`);
  const payload = JSON.parse(res.out.body);
  assert(
    payload.error === "response_too_large",
    `oversized body error ${payload.error}`,
  );
  assert(
    !String(res.out.body).includes("x".repeat(1024)),
    "oversized body was forwarded",
  );
  assert(
    res.out.headers["x-sportsdesk-desk-proxy"] === "/api/graph/summary",
    "oversized refusal lost the proxy marker",
  );
});

await checkAsync(
  "host streams the desk's SSE body instead of buffering it",
  async () => {
    const host = await bootHost();
    const route = host.routes.find(
      (candidate) => candidate.path === "/api/sportsdesk-desk/stream",
    );
    assert(route !== undefined, "stream route not registered");
    const res = fakeRes();
    let upstreamUrl = null;
    let upstreamSignal = null;
    await withFetchStub(
      async (url, init) => {
        upstreamUrl = String(url);
        upstreamSignal = init?.signal;
        return streamResponse([
          'event: summary\ndata: {"feed":{"status":"measured"}}\n\n',
          ": heartbeat 1793822438143\n\n",
        ]);
      },
      () => route.handler({ method: "GET", headers: {} }, res),
    );
    assert(
      upstreamUrl === "http://127.0.0.1:4020/api/graph/stream",
      `unexpected stream upstream ${upstreamUrl}`,
    );
    assert(
      upstreamSignal !== undefined,
      "stream fetch carries no abort signal",
    );
    assert(res.out.status === 200, `stream answered ${res.out.status}`);
    assert(
      String(res.out.headers["content-type"]).startsWith("text/event-stream"),
      `stream content-type ${res.out.headers["content-type"]}`,
    );
    assert(
      res.out.headers["cache-control"] === "no-store",
      "stream response is cacheable",
    );
    assert(
      res.out.headers["x-accel-buffering"] === "no",
      "stream response may be buffered by an intermediary",
    );
    assert(
      res.out.headers["x-sportsdesk-desk-proxy"] === "/api/graph/stream",
      "stream response lost the proxy marker",
    );
    const forwarded = new TextDecoder().decode(concatChunks(res.out.chunks));
    assert(
      forwarded.includes("event: summary"),
      "the summary frame was not forwarded",
    );
    assert(
      forwarded.includes(": heartbeat 1793822438143"),
      "the heartbeat comment was not forwarded",
    );
    assert(res.out.ended === true, "the stream response was not ended");
  },
);

await checkAsync("host reports a missing or unreachable stream", async () => {
  const host = await bootHost();
  const route = host.routes.find(
    (candidate) => candidate.path === "/api/sportsdesk-desk/stream",
  );

  const missing = fakeRes();
  await withFetchStub(
    async () => upstreamBody('{"error":"not found"}', 404),
    () => route.handler({ method: "GET", headers: {} }, missing),
  );
  assert(
    missing.out.status === 404,
    `missing stream route answered ${missing.out.status}`,
  );
  assert(
    JSON.parse(missing.out.body).error === "stream_route_missing",
    "missing stream route lost its error token",
  );
  assert(
    missing.out.headers["x-sportsdesk-desk-proxy"] === "/api/graph/stream",
    "missing stream route lost the proxy marker",
  );

  const down = fakeRes();
  await withFetchStub(
    async () => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:4020");
    },
    () => route.handler({ method: "GET", headers: {} }, down),
  );
  assert(down.out.status === 502, `down stream answered ${down.out.status}`);
  assert(
    JSON.parse(down.out.body).error === "desk service unreachable",
    "down stream lost its error token",
  );
  assert(
    down.out.headers["x-sportsdesk-desk-proxy"] === "/api/graph/stream",
    "down stream lost the proxy marker",
  );
});

await checkAsync("disposal aborts an open stream", async () => {
  const host = await bootHost();
  const route = host.routes.find(
    (candidate) => candidate.path === "/api/sportsdesk-desk/stream",
  );
  const res = fakeRes();
  let upstreamSignal = null;
  await withFetchStub(
    async (_url, init) => {
      upstreamSignal = init?.signal;
      return streamResponse(": heartbeat 1\n\n", {
        stayOpen: true,
        signal: init?.signal,
      });
    },
    async () => {
      const running = route.handler({ method: "GET", headers: {} }, res);
      await settle();
      assert(res.out.status === 200, `stream did not open (${res.out.status})`);
      host.dispose();
      assert(
        upstreamSignal?.aborted === true,
        "disposal did not abort the upstream stream",
      );
      await running;
      assert(res.out.ended === true, "aborted stream did not end its response");
    },
  );
});

await checkAsync("host unregisters its routes on disposal", async () => {
  const host = await bootHost();
  assert(host.routes.length === ALLOWLIST.size, "routes not registered");
  host.dispose();
  assert(
    host.routes.length === 0,
    `routes survived disposal (${host.routes.length})`,
  );
  assert(
    host.disposals() === ALLOWLIST.size,
    `disposed ${host.disposals()} of ${ALLOWLIST.size} routes`,
  );
});

await checkAsync(
  "a webServer callback after disposal registers nothing",
  async () => {
    const host = await bootHost({ deferInjection: true });
    host.dispose();
    host.deliver();
    assert(
      host.routes.length === 0,
      `late injection left ${host.routes.length} routes registered`,
    );
    assert(
      host.disposals() === ALLOWLIST.size,
      "late injection routes were not disposed",
    );
  },
);

console.log(
  `\n${failed === 0 ? "PASS" : "FAIL"}: ${passed.length} checks passed, ${failed} failed.`,
);
process.exit(failed === 0 ? 0 : 1);
