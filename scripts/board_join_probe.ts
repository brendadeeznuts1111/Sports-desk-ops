#!/usr/bin/env bun
/**
 * Reports how many live-wager legs resolve to a board event by team pair
 * (`lib/wager_board_join.ts`) and optionally evaluates closing-line CLV
 * (`lib/wager_clv_evaluator.ts`).
 *
 *   bun run board:join-probe --wagers <live-wagers.json>
 *     (--fixtures <allEvents.json> | --catalog <catalog.json> | --from-r2)
 *     [--lines <lines.ndjson>] [--line-events <ids.json | lines.ndjson>]
 *     [--clv] [--allow-latest-tick] [--lines-flavor <live|prematch|both>]
 *     [--max-chunks N] [--samples N]
 *
 * Prints one PII-free JSON report. Exit 2 on usage errors, 1 on read/parse failures.
 */

import { parseArgs } from "node:util";
import { readWagerList } from "../lib/live_wagers.ts";
import { parsePpmAllEvents } from "../lib/ppm_live_feed.ts";
import {
  DEFAULT_MAX_LINE_CHUNKS,
  PpmR2CatalogReader,
  type PpmCatalogFixtureRef,
  type PpmCatalogSnapshot,
  type PpmR2Flavor,
  type PpmR2LineTickRow,
} from "../lib/ppm_r2_catalog_reader.ts";
import { createScopedR2S3Client } from "../lib/r2_manifest_cas.ts";
import { errorMessage, isRecord } from "../lib/shared_primitives.ts";
import {
  WagerBoardJoin,
  type BoardFixtureRef,
} from "../lib/wager_board_join.ts";
import { WagerClosingLineClv } from "../lib/wager_clv_evaluator.ts";

const USAGE =
  "usage: bun run board:join-probe --wagers <file> (--fixtures <file> | --catalog <file> | --from-r2) [--lines <file>] [--line-events <file>] [--clv] [--allow-latest-tick] [--lines-flavor <live|prematch|both>] [--max-chunks N] [--samples N]";

function usage(message: string): never {
  console.error(`${message}\n${USAGE}`);
  process.exit(2);
}

export function parseLineEventIds(text: string): Set<number> {
  const ids = new Set<number>();
  const trimmed = text.trim();
  if (trimmed.startsWith("[")) {
    const parsed: unknown = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) throw new Error("expected a JSON array");
    for (const value of parsed) {
      if (!Number.isSafeInteger(value)) {
        throw new Error(`event id ${JSON.stringify(value)} is not an integer`);
      }
      ids.add(value as number);
    }
    return ids;
  }
  let lineNumber = 0;
  for (const line of trimmed.split("\n")) {
    lineNumber++;
    if (line.trim() === "") continue;
    const row: unknown = JSON.parse(line);
    const eventId = isRecord(row) ? row.event_id : undefined;
    if (!Number.isSafeInteger(eventId)) {
      throw new Error(`NDJSON line ${lineNumber} has no integer event_id`);
    }
    ids.add(eventId as number);
  }
  return ids;
}

async function readTextStrict(path: string, flag: string): Promise<string> {
  const file = Bun.file(path);
  if (!(await file.exists())) {
    console.error(`board:join-probe: ${flag} ${path} does not exist`);
    process.exit(1);
  }
  const bytes = await file.bytes();
  if (
    bytes.byteLength >= 3 &&
    bytes[0] === 0xef &&
    bytes[1] === 0xbb &&
    bytes[2] === 0xbf
  ) {
    throw new Error(`${flag} ${path} starts with disallowed UTF-8 BOM`);
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

async function readJson(path: string, flag: string): Promise<unknown> {
  const text = await readTextStrict(path, flag);
  return JSON.parse(text);
}

function mergeCatalogSnapshotsToFixtures(
  snapshots: readonly PpmCatalogSnapshot[],
): {
  readonly fixtures: readonly PpmCatalogFixtureRef[];
  readonly unresolvedCount: number;
} {
  // Deterministic prematch-then-live merge matching readCombinedCatalogs.
  const ordered = [...snapshots].sort((a, b) => {
    if (a.flavor === b.flavor) return 0;
    return a.flavor === "prematch" ? -1 : 1;
  });
  const byEventId = new Map<number, PpmCatalogFixtureRef>();
  let totalEventsCount = 0;

  for (const snap of ordered) {
    totalEventsCount += snap.events.length;
    const projected = PpmR2CatalogReader.toBoardFixtures(snap);
    for (const fixture of projected) {
      byEventId.set(fixture.eventId, fixture);
    }
  }

  const fixtures = [...byEventId.values()].sort(
    (a, b) => a.eventId - b.eventId,
  );
  return {
    fixtures,
    unresolvedCount: Math.max(0, totalEventsCount - fixtures.length),
  };
}

function loadCatalogFixturesFromText(rawText: string): {
  readonly fixtures: readonly PpmCatalogFixtureRef[];
  readonly unresolvedCount: number;
} {
  const parsed: unknown = JSON.parse(rawText);
  if (Array.isArray(parsed)) {
    const snapshots = parsed.map((item, idx) =>
      PpmR2CatalogReader.parseCatalogSnapshot(
        JSON.stringify(item),
        undefined,
        `catalog[${idx}]`,
      ),
    );
    return mergeCatalogSnapshotsToFixtures(snapshots);
  }
  if (
    isRecord(parsed) &&
    parsed.schema_version !== 1 &&
    (parsed.live !== undefined || parsed.prematch !== undefined)
  ) {
    const snapshots: PpmCatalogSnapshot[] = [];
    if (parsed.prematch !== undefined && parsed.prematch !== null) {
      snapshots.push(
        PpmR2CatalogReader.parseCatalogSnapshot(
          JSON.stringify(parsed.prematch),
          undefined,
          "catalog.prematch",
        ),
      );
    }
    if (parsed.live !== undefined && parsed.live !== null) {
      snapshots.push(
        PpmR2CatalogReader.parseCatalogSnapshot(
          JSON.stringify(parsed.live),
          undefined,
          "catalog.live",
        ),
      );
    }
    if (snapshots.length === 0) {
      throw new Error(
        "combined catalog object contains neither live nor prematch snapshots",
      );
    }
    return mergeCatalogSnapshotsToFixtures(snapshots);
  }
  const snapshot = PpmR2CatalogReader.parseCatalogSnapshot(
    rawText,
    undefined,
    "catalog",
  );
  const fixtures = PpmR2CatalogReader.toBoardFixtures(snapshot);
  return {
    fixtures,
    unresolvedCount: Math.max(0, snapshot.events.length - fixtures.length),
  };
}

if (import.meta.main) {
  let values: {
    wagers?: string;
    fixtures?: string;
    catalog?: string;
    "from-r2"?: boolean;
    lines?: string;
    "line-events"?: string;
    clv?: boolean;
    "allow-latest-tick"?: boolean;
    "lines-flavor"?: string;
    "max-chunks"?: string;
    samples?: string;
  };
  try {
    ({ values } = parseArgs({
      args: Bun.argv.slice(2),
      options: {
        wagers: { type: "string" },
        fixtures: { type: "string" },
        catalog: { type: "string" },
        "from-r2": { type: "boolean" },
        lines: { type: "string" },
        "line-events": { type: "string" },
        clv: { type: "boolean" },
        "allow-latest-tick": { type: "boolean" },
        "lines-flavor": { type: "string" },
        "max-chunks": { type: "string" },
        samples: { type: "string" },
      },
      strict: true,
    }));
  } catch (error) {
    usage(errorMessage(error));
  }

  if (values.wagers === undefined) usage("--wagers is required");

  const fromR2 = values["from-r2"] === true;
  const fixtureSourceCount =
    (values.fixtures !== undefined ? 1 : 0) +
    (values.catalog !== undefined ? 1 : 0) +
    (fromR2 ? 1 : 0);
  if (fixtureSourceCount === 0) {
    usage("one of --fixtures, --catalog, or --from-r2 is required");
  }
  if (fixtureSourceCount > 1) {
    usage("--fixtures, --catalog, and --from-r2 are mutually exclusive");
  }

  const enableClv = values.clv === true;
  if (enableClv && values.lines === undefined && !fromR2) {
    usage("--clv requires --lines <file> or --from-r2");
  }

  const sampleLimit =
    values.samples === undefined ? undefined : Number(values.samples);
  if (
    sampleLimit !== undefined &&
    (!Number.isInteger(sampleLimit) || sampleLimit < 0)
  ) {
    usage(`--samples must be a non-negative integer, got ${values.samples}`);
  }

  const maxChunks =
    values["max-chunks"] === undefined
      ? DEFAULT_MAX_LINE_CHUNKS
      : Number(values["max-chunks"]);
  if (!Number.isInteger(maxChunks) || maxChunks <= 0) {
    usage(
      `--max-chunks must be a positive integer, got ${values["max-chunks"]}`,
    );
  }

  const linesFlavorRaw = values["lines-flavor"] ?? "both";
  if (
    linesFlavorRaw !== "live" &&
    linesFlavorRaw !== "prematch" &&
    linesFlavorRaw !== "both"
  ) {
    usage(
      `--lines-flavor must be live, prematch, or both, got ${linesFlavorRaw}`,
    );
  }
  const linesFlavor: PpmR2Flavor | "both" = linesFlavorRaw;

  try {
    const wagers = readWagerList(await readJson(values.wagers, "--wagers"));

    let fixtures: readonly BoardFixtureRef[];
    let unresolvedFixtures = 0;
    let fixtureSourceLabel: string;
    let r2Client: ReturnType<typeof createScopedR2S3Client> | null = null;

    if (values.fixtures !== undefined) {
      const snapshot = parsePpmAllEvents(
        await readJson(values.fixtures, "--fixtures"),
      );
      fixtures = snapshot.fixtures;
      unresolvedFixtures = snapshot.counts.unresolved;
      fixtureSourceLabel = values.fixtures;
    } else if (values.catalog !== undefined) {
      const catalogRaw = await readTextStrict(values.catalog, "--catalog");
      const loaded = loadCatalogFixturesFromText(catalogRaw);
      fixtures = loaded.fixtures;
      unresolvedFixtures = loaded.unresolvedCount;
      fixtureSourceLabel = values.catalog;
    } else {
      r2Client = createScopedR2S3Client();
      const combined = await PpmR2CatalogReader.readCombinedCatalogs(r2Client);
      fixtures = combined.fixtures;
      unresolvedFixtures = combined.skippedIncompleteEvents;
      fixtureSourceLabel = "r2";
    }

    let lineRows: readonly PpmR2LineTickRow[] | undefined;
    let lineChunksRead: number | undefined;
    if (values.lines !== undefined) {
      const linesRaw = await readTextStrict(values.lines, "--lines");
      lineRows = PpmR2CatalogReader.parseLineTicksNdjson(
        linesRaw,
        undefined,
        values.lines,
      );
    } else if (enableClv && r2Client !== null) {
      const recent = await PpmR2CatalogReader.readRecentLineTicks(r2Client, {
        flavor: linesFlavor,
        maxChunks,
      });
      lineRows = recent.rows;
      lineChunksRead = recent.chunksRead;
    }

    const linePath = values["line-events"];
    let lineEventIds: ReadonlySet<number> | undefined;
    if (linePath !== undefined) {
      lineEventIds = parseLineEventIds(
        await readTextStrict(linePath, "--line-events"),
      );
    } else if (lineRows !== undefined) {
      lineEventIds = new Set(lineRows.map((row) => row.event_id));
    }

    const report = WagerBoardJoin.probe(wagers, fixtures, {
      ...(lineEventIds === undefined ? {} : { lineEventIds }),
      ...(sampleLimit === undefined ? {} : { sampleLimit }),
    });

    const clvReport =
      enableClv && lineRows !== undefined
        ? WagerClosingLineClv.evaluateWagers(wagers, fixtures, lineRows, {
            allowLatestTickFallback: values["allow-latest-tick"] === true,
          })
        : undefined;

    const isLegacyFixturesMode =
      values.fixtures !== undefined && values.lines === undefined && !enableClv;

    const output: Record<string, unknown> = {
      inputs: {
        wagers: values.wagers,
        fixtures: fixtureSourceLabel,
        unresolvedFixtures,
        lineEvents: linePath ?? null,
        ...(isLegacyFixturesMode
          ? {}
          : {
              source: fromR2
                ? "r2"
                : values.catalog !== undefined
                  ? "catalog"
                  : "allEvents",
              lines: values.lines ?? (fromR2 && enableClv ? "r2" : null),
              linesFlavor: fromR2 && enableClv ? linesFlavor : null,
              lineChunksRead: lineChunksRead ?? null,
              allowLatestTick: values["allow-latest-tick"] === true,
            }),
      },
      ...report,
      ...(clvReport === undefined ? {} : { clv: clvReport }),
    };

    console.log(JSON.stringify(output, null, 2));
  } catch (error) {
    console.error(`board:join-probe: ${errorMessage(error)}`);
    process.exit(1);
  }
}
