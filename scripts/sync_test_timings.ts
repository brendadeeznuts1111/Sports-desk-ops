#!/usr/bin/env bun
/**
 * Keep `config/test-timings.toml` (canonical, via Bun's native `TOML` namespace) and its generated
 * `config/test-timings.json` companion aligned.
 *
 * `bun test --timings` only accepts JSON (measured on Bun 1.4.5: a `.toml` timings file fails with
 * "is not valid JSON" and `--update-timings` writes JSON), so the TOML is the repo-facing manifest
 * and the JSON is regenerated from it in the same pass — never hand-edit the JSON. After a measured
 * run (`bun run test:timings`, which lets `bun test --update-timings` rewrite the JSON), pass
 * `--from-json` to import those durations back into the canonical TOML.
 *
 * The sync preserves existing entry order (the manifest is slowest-first, as Bun writes it), drops
 * stale entries whose test files no longer exist, drops invalid durations, normalizes the manifest
 * version to 1 (Bun rejects any other version in the JSON), and writes both files atomically.
 * Manifests are treated as untrusted input: keys must be discovered-shape test paths, durations
 * must be within [0, MAX_DURATION_MS], and files over MAX_MANIFEST_BYTES are refused outright.
 * Canonical TOML encodes each duration as an epoch-relative Temporal.Instant literal
 * (`1970-01-01T00:00:01.313Z` = 1313 ms — TOML date/time via Bun's TOML namespace; Duration has no
 * TOML form) while the JSON companion keeps millisecond integers for `bun test --timings`. It does
 * not invent entries for files Bun has never timed; those arrive through `--from-json` after a
 * measured run.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { TOML } from "bun";

/** Canonical timings manifest (TOML, via Bun's `TOML` namespace). */
export const TEST_TIMINGS_TOML_PATH = "config/test-timings.toml" as const;
/** Generated JSON companion consumed by `bun test --timings` (Bun only accepts JSON there). */
export const TEST_TIMINGS_JSON_PATH = "config/test-timings.json" as const;

const TEST_FILE_RE =
  /(?:\.(?:test|spec)\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)|_(?:test|spec)\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs))$/u;
/** Manifests hold hundreds of entries (tens of KiB); refuse to ingest anything bloated. */
export const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
/** Per-file durations beyond a day are corrupt data, not slow tests. */
export const MAX_DURATION_MS = 86_400_000;

function isValidTimingKey(key: string): boolean {
  // This repo sets no [test] root in bunfig.toml, so Bun discovers test
  // files repo-wide (tests/, lib/, scripts/, cli/): keys are repo-relative
  // test paths anywhere outside node_modules/.git/dist.
  return (
    !key.startsWith("/") &&
    !key.includes("\\") &&
    !key.startsWith("node_modules/") &&
    !key.includes("/node_modules/") &&
    !key.startsWith(".git/") &&
    !key.includes("/.git/") &&
    !key.startsWith("dist/") &&
    !key.includes("/dist/") &&
    TEST_FILE_RE.test(key)
  );
}

function isValidDuration(ms: number): boolean {
  return Number.isFinite(ms) && ms >= 0 && ms <= MAX_DURATION_MS;
}

// Canonical TOML stores durations as epoch-relative Temporal.Instant
// literals (`1970-01-01T00:00:01.313Z` for 1313 ms): TOML has native
// date/time types, Bun.TOML parses them to Temporal.Instant and stringifies
// them back, and Temporal.Duration itself throws (no TOML form). The JSON
// companion keeps plain millisecond integers — that is the schema
// `bun test --timings` consumes. Ingest accepts Instants, Dates, and legacy
// millisecond numbers; all normalize to integer ms internally.
interface TemporalInstantLike {
  readonly epochMilliseconds: number;
}
type TemporalInstantCtor = (new (...args: never[]) => TemporalInstantLike) & {
  from: (item: string) => TemporalInstantLike;
  fromEpochMilliseconds: (milliseconds: number) => TemporalInstantLike;
};
interface TemporalNamespaceLike {
  readonly Instant: TemporalInstantCtor;
}

function temporalNamespace(): TemporalNamespaceLike | null {
  const ns = (globalThis as { Temporal?: TemporalNamespaceLike }).Temporal;
  return ns && typeof ns.Instant?.fromEpochMilliseconds === "function"
    ? ns
    : null;
}

function isTemporalInstant(value: unknown): value is TemporalInstantLike {
  const ns = temporalNamespace();
  return ns !== null && value instanceof ns.Instant;
}

const ISO_INSTANT_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;

function durationFromManifestValue(value: unknown): number | null {
  if (typeof value === "number")
    return isValidDuration(value) ? Math.round(value) : null;
  if (isTemporalInstant(value))
    return isValidDuration(value.epochMilliseconds)
      ? Math.round(value.epochMilliseconds)
      : null;
  // Duck-type fallback: a parsed Temporal.Instant from a runtime without
  // the Temporal global still carries a numeric epochMilliseconds.
  if (value !== null && typeof value === "object") {
    const epochMs = (value as { epochMilliseconds?: unknown })
      .epochMilliseconds;
    if (typeof epochMs === "number")
      return isValidDuration(epochMs) ? Math.round(epochMs) : null;
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    return isValidDuration(ms) ? Math.round(ms) : null;
  }
  // Quoted ISO datetimes (hand-edited TOML, external writers, runtimes whose
  // TOML parser returns strings) ingest as their epoch-relative duration.
  if (typeof value === "string" && ISO_INSTANT_RE.test(value)) {
    const ns = temporalNamespace();
    let ms: number | null = null;
    if (ns) {
      try {
        ms = ns.Instant.from(value).epochMilliseconds;
      } catch {
        ms = null;
      }
    }
    if (ms === null) {
      const parsed = Date.parse(value);
      ms = Number.isFinite(parsed) ? parsed : null;
    }
    return ms !== null && isValidDuration(ms) ? Math.round(ms) : null;
  }
  return null;
}

function manifestValueForDuration(ms: number): number | TemporalInstantLike {
  const ns = temporalNamespace();
  // Runtimes without Temporal (pre-1.4.5 Bun) fall back to plain numbers,
  // which ingest accepts — the sync must not hard-fail on older Bun.
  return ns ? ns.Instant.fromEpochMilliseconds(ms) : ms;
}
const GIT_CONFLICT_MARKER_RE = /^(?:<<<<<<< |=======$|>>>>>>> )/mu;
const SALVAGE_JSON_TIMING_ENTRY_RE =
  /"([^"]+\.(?:test|spec)\.[^"]+)":\s*(\d+(?:\.\d+)?)/gu;
const SALVAGE_TOML_TIMING_ENTRY_RE =
  /["']([^"']+\.(?:test|spec)\.[^"']+)["']\s*=\s*(\d+(?:\.\d+)?)/gu;
const SALVAGE_TOML_INSTANT_ENTRY_RE =
  /["']([^"']+\.(?:test|spec)\.[^"']+)["']\s*=\s*(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))/gu;

export type TestTimingsSource = "toml" | "json";

export interface TestTimingsSyncOptions {
  readonly checkOnly?: boolean | undefined;
  /**
   * Which manifest supplies existing durations (default `"toml"`, falling back to the JSON
   * companion when the TOML is absent). Use `"json"` to import durations just measured by `bun test
   * --update-timings` back into the canonical TOML.
   */
  readonly source?: TestTimingsSource | undefined;
}

export interface TestTimingsSyncResult {
  readonly ok: boolean;
  readonly changed: boolean;
  readonly repairedConflict: boolean;
  readonly repairedFormat: boolean;
  readonly totalEntries: number;
  readonly removed: readonly string[];
  readonly invalidEntries: readonly string[];
}

/**
 * Discover test files repo-wide (sorted relative paths). This repo sets no
 * [test] root in bunfig.toml, so Bun's own discovery is repo-wide too;
 * node_modules/.git/dist and snapshots are skipped.
 */
export function discoverRepoTestFiles(cwd = process.cwd()): readonly string[] {
  const files: string[] = [];
  for (const rel of new Bun.Glob("**/*").scanSync({
    cwd,
    onlyFiles: true,
    followSymlinks: false,
  })) {
    const normalized = rel.replaceAll("\\", "/");
    if (normalized.endsWith(".snap")) continue;
    if (!isValidTimingKey(normalized)) continue;
    files.push(normalized);
  }
  return files.sort();
}

function readTextIfPresent(path: string): string {
  if (!existsSync(path)) return "";
  const size = statSync(path).size;
  if (size > MAX_MANIFEST_BYTES)
    throw new Error(
      `Test timings manifest too large: ${path} (${size} bytes > ${MAX_MANIFEST_BYTES} byte limit)`,
    );
  return readFileSync(path, "utf8");
}

function writeAtomic(path: string, payload: string): void {
  const tmpPath = join(
    dirname(path),
    `.${path.split("/").at(-1)}.tmp-${process.pid}-${crypto.randomUUID()}`,
  );
  try {
    writeFileSync(tmpPath, payload, "utf8");
    renameSync(tmpPath, path);
  } catch (error) {
    rmSync(tmpPath, { force: true });
    throw error;
  }
}

export function syncTestTimings(
  cwd = process.cwd(),
  options: TestTimingsSyncOptions = {},
): TestTimingsSyncResult {
  const tomlPath = resolve(cwd, TEST_TIMINGS_TOML_PATH);
  const jsonPath = resolve(cwd, TEST_TIMINGS_JSON_PATH);
  const discovered = discoverRepoTestFiles(cwd);
  const existingTomlRaw = readTextIfPresent(tomlPath);
  const existingJsonRaw = readTextIfPresent(jsonPath);

  // A Map, not a plain object: manifest keys are untrusted input and must
  // never reach prototype-adjacent properties like "__proto__".
  const existingMap = new Map<string, number>();
  const invalidEntries: string[] = [];
  let repairedConflict = false;
  let repairedFormat = false;

  const salvageEntries = (): void => {
    for (const raw of [existingTomlRaw, existingJsonRaw]) {
      for (const re of [
        SALVAGE_JSON_TIMING_ENTRY_RE,
        SALVAGE_TOML_TIMING_ENTRY_RE,
      ]) {
        for (const match of raw.matchAll(re)) {
          const key = match[1];
          const ms = Number(match[2]);
          if (key && isValidTimingKey(key) && isValidDuration(ms)) {
            existingMap.set(
              key,
              Math.max(existingMap.get(key) ?? 0, Math.round(ms)),
            );
          }
        }
      }
      const ns = temporalNamespace();
      if (ns) {
        for (const match of raw.matchAll(SALVAGE_TOML_INSTANT_ENTRY_RE)) {
          const key = match[1];
          const literal = match[2];
          if (!key || !literal || !isValidTimingKey(key)) continue;
          let ms: number;
          try {
            ms = ns.Instant.from(literal).epochMilliseconds;
          } catch {
            // ignore: unparseable Temporal literal is skipped during salvage ingestion
            continue;
          }
          if (isValidDuration(ms))
            existingMap.set(
              key,
              Math.max(existingMap.get(key) ?? 0, Math.round(ms)),
            );
        }
      }
    }
  };

  const ingestParsed = (parsed: {
    version?: unknown;
    files?: unknown;
  }): void => {
    // Bun test --timings only accepts version 1 in the JSON companion; never pass a
    // future/hand-edited version through or every test script breaks at startup.
    if (parsed.version !== 1 && parsed.version !== undefined)
      repairedFormat = true;
    if (
      parsed.files &&
      typeof parsed.files === "object" &&
      !Array.isArray(parsed.files)
    ) {
      for (const [key, value] of Object.entries(
        parsed.files as Record<string, unknown>,
      )) {
        const ms = durationFromManifestValue(value);
        if (isValidTimingKey(key) && ms !== null) {
          existingMap.set(key, ms);
        } else {
          invalidEntries.push(key);
        }
      }
    } else {
      repairedFormat = true;
      salvageEntries();
    }
  };

  const source: TestTimingsSource = options.source ?? "toml";
  const primaryRaw = source === "json" ? existingJsonRaw : existingTomlRaw;
  const fallbackRaw = source === "json" ? existingTomlRaw : existingJsonRaw;
  const effectiveRaw = primaryRaw !== "" ? primaryRaw : fallbackRaw;
  const effectiveIsToml =
    primaryRaw !== "" ? source === "toml" : source !== "toml";

  if (effectiveRaw !== "") {
    if (GIT_CONFLICT_MARKER_RE.test(`${existingTomlRaw}\n${existingJsonRaw}`)) {
      repairedConflict = true;
      salvageEntries();
    } else {
      try {
        const parsed = (
          effectiveIsToml ? TOML.parse(effectiveRaw) : JSON.parse(effectiveRaw)
        ) as {
          version?: unknown;
          files?: unknown;
        };
        ingestParsed(parsed);
      } catch {
        repairedConflict = true;
        salvageEntries();
      }
    }
  }

  // Empty discovery (wrong cwd, deleted tests/) must never prune: treat it
  // exactly like absent discovery and preserve every valid entry.
  const present =
    discovered === null || discovered.length === 0 ? null : new Set(discovered);
  const removed = [...existingMap.keys()]
    .filter((file) => present !== null && !present.has(file))
    .sort();
  const nextFiles: Record<string, number> = {};
  for (const [file, ms] of existingMap) {
    if (present === null || present.has(file)) nextFiles[file] = ms;
  }

  const tomlFiles: Record<string, unknown> = {};
  for (const [file, ms] of Object.entries(nextFiles))
    tomlFiles[file] = manifestValueForDuration(ms);
  const tomlText = TOML.stringify({ version: 1, files: tomlFiles }) ?? "";
  const tomlPayload =
    tomlText === "" || tomlText.endsWith("\n") ? tomlText : `${tomlText}\n`;
  const jsonPayload = `${JSON.stringify({ version: 1, files: nextFiles }, null, 2)}\n`;
  const structureChanged =
    repairedConflict ||
    repairedFormat ||
    invalidEntries.length > 0 ||
    removed.length > 0;
  const changed =
    structureChanged ||
    existingTomlRaw !== tomlPayload ||
    existingJsonRaw !== jsonPayload;

  if (changed && !options.checkOnly) {
    mkdirSync(dirname(tomlPath), { recursive: true });
    writeAtomic(tomlPath, tomlPayload);
    writeAtomic(jsonPath, jsonPayload);
  }

  return {
    ok: !options.checkOnly || !changed,
    changed,
    repairedConflict,
    repairedFormat,
    totalEntries: Object.keys(nextFiles).length,
    removed,
    invalidEntries,
  };
}

const USAGE = [
  "Usage: bun scripts/sync_test_timings.ts [--check] [--json] [--from-json] [-h|--help]",
  "",
  "Options:",
  "  --check       Exit 1 on drift without writing config/test-timings.toml/.json",
  "  --json        Emit structured JSON summary",
  "  --from-json   Import durations from the generated JSON companion (written by",
  "                `bun test --update-timings`) back into canonical config/test-timings.toml",
  "  -h, --help    Show this help",
].join("\n");

if (import.meta.main) {
  let values: {
    check: boolean;
    json: boolean;
    "from-json": boolean;
    help: boolean;
  };
  try {
    ({ values } = parseArgs({
      args: Bun.argv.slice(2),
      allowPositionals: false,
      options: {
        check: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        "from-json": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (error) {
    console.error(
      (error instanceof Error ? error.message : String(error)) + "\n" + USAGE,
    );
    process.exit(1);
  }
  if (values.help) {
    console.log(USAGE);
    process.exit(0);
  }
  const checkOnly = values.check;
  let res: ReturnType<typeof syncTestTimings>;
  try {
    res = syncTestTimings(process.cwd(), {
      checkOnly,
      source: values["from-json"] ? "json" : "toml",
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
  if (values.json) {
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.ok ? 0 : 1);
  }
  if (checkOnly && !res.ok) {
    console.error(
      `DRIFT: config/test-timings.toml/.json out of sync — run \`bun run test:timings:sync\``,
    );
    process.exit(1);
  }
  if (res.changed) {
    console.log(
      `SYNCED: config/test-timings.toml (+ generated config/test-timings.json) (${res.totalEntries} entries; -${res.removed.length} pruned, ${res.invalidEntries.length} invalid dropped).`,
    );
  } else {
    console.log(
      `OK: config/test-timings.toml already aligned (${res.totalEntries} entries; generated config/test-timings.json in sync).`,
    );
  }
}
