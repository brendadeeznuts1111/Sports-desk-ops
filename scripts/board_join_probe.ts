#!/usr/bin/env bun
/**
 * Reports how many live-wager legs resolve to a board event by team pair (`lib/wager_board_join.ts`).
 *
 *   bun run board:join-probe --wagers <live-wagers.json> --fixtures <allEvents.json>
 *                            [--line-events <ids.json | lines.ndjson>] [--samples N]
 *
 * --wagers       a `{ LIST: [...] }` live wager list (`data/live-wagers.json` shape)
 * --fixtures     a fixture snapshot payload (`GET /live/allEvents` shape, `lib/ppm_live_feed.ts`)
 * --line-events  optional: a JSON array of event ids, or NDJSON line rows carrying `event_id`
 *                (the `ppm-live-lines` chunk shape); adds `matchedWithLine`
 *
 * Local files only; prints one JSON report. The report carries game texts, never customer fields.
 * Exit 2 on usage errors, 1 when an input cannot be read or parsed.
 */

import { parseArgs } from "node:util";
import { readWagerList } from "../lib/live_wagers.ts";
import { parsePpmAllEvents } from "../lib/ppm_live_feed.ts";
import { WagerBoardJoin } from "../lib/wager_board_join.ts";

const USAGE =
  "usage: bun run board:join-probe --wagers <file> --fixtures <file> [--line-events <file>] [--samples N]";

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
    const eventId =
      row !== null && typeof row === "object"
        ? (row as Record<string, unknown>).event_id
        : undefined;
    if (!Number.isSafeInteger(eventId)) {
      throw new Error(`NDJSON line ${lineNumber} has no integer event_id`);
    }
    ids.add(eventId as number);
  }
  return ids;
}

async function readJson(path: string, flag: string): Promise<unknown> {
  const file = Bun.file(path);
  if (!(await file.exists())) {
    console.error(`board:join-probe: ${flag} ${path} does not exist`);
    process.exit(1);
  }
  return file.json();
}

if (import.meta.main) {
  let values: {
    wagers?: string;
    fixtures?: string;
    "line-events"?: string;
    samples?: string;
  };
  try {
    ({ values } = parseArgs({
      args: Bun.argv.slice(2),
      options: {
        wagers: { type: "string" },
        fixtures: { type: "string" },
        "line-events": { type: "string" },
        samples: { type: "string" },
      },
      strict: true,
    }));
  } catch (error) {
    usage(error instanceof Error ? error.message : String(error));
  }
  if (values.wagers === undefined) usage("--wagers is required");
  if (values.fixtures === undefined) usage("--fixtures is required");
  const sampleLimit =
    values.samples === undefined ? undefined : Number(values.samples);
  if (
    sampleLimit !== undefined &&
    (!Number.isInteger(sampleLimit) || sampleLimit < 0)
  ) {
    usage(`--samples must be a non-negative integer, got ${values.samples}`);
  }

  try {
    const wagers = readWagerList(await readJson(values.wagers, "--wagers"));
    const snapshot = parsePpmAllEvents(
      await readJson(values.fixtures, "--fixtures"),
    );
    const linePath = values["line-events"];
    const lineEventIds =
      linePath === undefined
        ? undefined
        : parseLineEventIds(await Bun.file(linePath).text());
    const report = WagerBoardJoin.probe(wagers, snapshot.fixtures, {
      ...(lineEventIds === undefined ? {} : { lineEventIds }),
      ...(sampleLimit === undefined ? {} : { sampleLimit }),
    });
    console.log(
      JSON.stringify(
        {
          inputs: {
            wagers: values.wagers,
            fixtures: values.fixtures,
            unresolvedFixtures: snapshot.counts.unresolved,
            lineEvents: linePath ?? null,
          },
          ...report,
        },
        null,
        2,
      ),
    );
  } catch (error) {
    console.error(
      `board:join-probe: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}
