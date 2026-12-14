#!/usr/bin/env bun
/**
 * LinePros docs registry CLI.
 *
 *   bun run linepros:docs:ingest              # fetch docs.linepros.com, publish manifests/linepros-docs/latest
 *   bun run linepros:docs:ingest --dry-run    # fetch + validate + chunk in memory; no R2 credentials used
 *   bun run linepros:docs:status              # read the published manifest (needs R2 credentials)
 *
 * Flags: --json, --actor <name>, --version <commit-or-tag>, --help.
 *
 * R2 credentials are the usual scoped set (R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME,
 * CLOUDFLARE_ACCOUNT_ID or R2_ENDPOINT), normally loaded from the 0600 env file by the LaunchAgent
 * (infra/launchd/com.sportsdesk.linepros-docs-publish.plist) or via `dx exec --with r2`.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";
import {
  createScopedR2S3Client,
  mapR2ErrorExitCode,
  R2ManifestCasError,
} from "../lib/r2_manifest_cas.ts";
import {
  ingestLineProsLibraryToR2,
  LINEPROS_MANIFEST_KEY,
  type LineProsDocsManifest,
} from "../packages/sportsdesk-ops/src/catalog/linepros_docs_r2_ingest.ts";
import {
  createLineProsDocsR2Transport,
  createMemoryR2CasTransport,
} from "../packages/sportsdesk-ops/src/catalog/linepros_docs_r2_transport.ts";

const ROOT = resolve(import.meta.dir, "..");

const USAGE = `linepros-docs — publish the docs.linepros.com registry to R2

Usage:
  bun run linepros:docs:ingest [ingest] [--dry-run] [--json] [--actor <name>] [--version <ref>]
                                [--force] [--min-discovered-books <n>] [--allow-discovery-failure]
  bun run linepros:docs:status [--json]

Subcommands:
  ingest    Fetch the library root + books, verify the 11 Manager Tools anchors, chunk the
            markdown payload and CAS-promote ${LINEPROS_MANIFEST_KEY}. --dry-run skips R2.
            A run whose manifest identity matches the published one is a no-op (unchanged).
  status    Read the published manifest and print its generation/provenance (needs R2 creds).

Flags:
  --dry-run          Run ingest with the in-memory transport; no R2 reads or writes.
  --json             Machine-readable output.
  --actor <name>     Manifest actor (default: SPORTSDESK_ACTOR or linepros-docs-ingest).
  --version <ref>    Version tuple commit/tag (default: git short HEAD).
  --force            Ingest even when the manifest identity is unchanged (new generation).
  --min-discovered-books <n>
                     Fail if the library index lists fewer than n books (default 8; 0 = off).
  --allow-discovery-failure
                     If the index cannot be fetched or is below the floor, continue with the
                     three explicit books (manifest libraryRootSha256 is null).
  -h, --help         This help.
`;

interface CliOptions {
  readonly command: "ingest" | "status";
  readonly dryRun: boolean;
  readonly json: boolean;
  readonly actor: string;
  readonly version: string | null;
  readonly force: boolean;
  readonly minDiscoveredBooks: number | null;
  readonly allowDiscoveryFailure: boolean;
}

function parseNonNegativeInt(value: string, flag: string): number {
  if (!/^\d+$/.test(value)) {
    throw new Error(flag + " needs a non-negative integer, got: " + value);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(flag + " is out of range: " + value);
  }
  return parsed;
}

function parseArgs(argv: readonly string[]): CliOptions | null {
  let command: "ingest" | "status" = "ingest";
  let dryRun = false;
  let json = false;
  let actor = Bun.env.SPORTSDESK_ACTOR ?? "linepros-docs-ingest";
  let version: string | null = null;
  let force = false;
  let minDiscoveredBooks: number | null = null;
  let allowDiscoveryFailure = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") return null;
    if (arg === "--dry-run") dryRun = true;
    else if (arg === "--json") json = true;
    else if (arg === "--force") force = true;
    else if (arg === "--allow-discovery-failure") allowDiscoveryFailure = true;
    else if (arg === "--min-discovered-books") {
      const value = argv[index + 1];
      if (value === undefined) {
        throw new Error("--min-discovered-books needs a value");
      }
      minDiscoveredBooks = parseNonNegativeInt(value, "--min-discovered-books");
      index += 1;
    } else if (arg === "--actor") {
      const value = argv[index + 1];
      if (value === undefined) throw new Error("--actor needs a value");
      actor = value;
      index += 1;
    } else if (arg === "--version") {
      const value = argv[index + 1];
      if (value === undefined) throw new Error("--version needs a value");
      version = value;
      index += 1;
    } else if (arg === "ingest" || arg === "status") {
      command = arg;
    } else {
      throw new Error("unknown argument: " + arg);
    }
  }
  if (
    command === "status" &&
    (dryRun || force || minDiscoveredBooks !== null || allowDiscoveryFailure)
  ) {
    throw new Error(
      "--dry-run/--force/--min-discovered-books/--allow-discovery-failure only apply to ingest",
    );
  }
  return {
    command,
    dryRun,
    json,
    actor,
    version,
    force,
    minDiscoveredBooks,
    allowDiscoveryFailure,
  };
}

function gitShortRevision(): string {
  try {
    const proc = spawnSyncBounded(["git", "rev-parse", "--short", "HEAD"], {
      cwd: ROOT,
      stdout: "pipe",
      stderr: "ignore",
    });
    if (proc.exitCode === 0) {
      const text = proc.stdout.toString().trim();
      if (text !== "") return text;
    }
  } catch {
    // ignore: git unavailable falls back to GITHUB_SHA or "unknown"
  }
  const sha = Bun.env.GITHUB_SHA?.trim();
  return sha === undefined || sha === "" ? "unknown" : sha.slice(0, 12);
}

function bunLockSha256(): string {
  try {
    return new Bun.CryptoHasher("sha256")
      .update(readFileSync(resolve(ROOT, "bun.lock")))
      .digest("hex");
  } catch {
    // ignore: a missing bun.lock falls back to an "unknown" lock hash
    return "unknown";
  }
}

function printManifest(
  manifest: LineProsDocsManifest,
  opts: { json: boolean; dryRun: boolean },
): void {
  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          dryRun: opts.dryRun,
          manifestKey: LINEPROS_MANIFEST_KEY,
          generationU32: manifest.generationU32,
          publishedAtMs: manifest.publishedAtMs,
          totalBooks: manifest.totalBooks,
          totalSections: manifest.totalSections,
          chunkKeys: manifest.chunkKeys.length,
          payloadSha256: manifest.payloadSha256,
          sourcesTomlSha256: manifest.sourcesTomlSha256,
          libraryRootSha256: manifest.libraryRootSha256,
          unavailableBooks: manifest.unavailableBooks,
          unchanged: manifest.unchanged === true,
        },
        null,
        2,
      ),
    );
    return;
  }
  const heading =
    manifest.unchanged === true
      ? "LinePros docs unchanged (no writes)"
      : opts.dryRun
        ? "LinePros docs ingest (dry run)"
        : "LinePros docs published";
  console.log(heading + " -> " + LINEPROS_MANIFEST_KEY);
  console.log("  generation: " + manifest.generationU32);
  console.log(
    "  books/sections: " + manifest.totalBooks + " / " + manifest.totalSections,
  );
  console.log("  chunks: " + manifest.chunkKeys.length);
  console.log("  payloadSha256: " + manifest.payloadSha256);
  console.log("  sourcesTomlSha256: " + manifest.sourcesTomlSha256);
  console.log("  libraryRootSha256: " + (manifest.libraryRootSha256 ?? "null"));
  console.log(
    "  unavailableBooks: " + (manifest.unavailableBooks?.length ?? 0),
  );
  if (manifest.unchanged === true) {
    console.log(
      "  (manifest identical to the published one; no chunks or manifest written)",
    );
  } else if (opts.dryRun) {
    console.log("  (no R2 writes: in-memory transport)");
  }
}

async function runStatus(opts: CliOptions): Promise<number> {
  const s3 = createScopedR2S3Client(Bun.env);
  const etag = await s3.headEtag(LINEPROS_MANIFEST_KEY);
  if (etag === null) {
    console.error(LINEPROS_MANIFEST_KEY + " is not published yet");
    return 1;
  }
  const text = await s3.file(LINEPROS_MANIFEST_KEY).text();
  const manifest = JSON.parse(text) as Partial<LineProsDocsManifest>;
  const summary = {
    manifestKey: LINEPROS_MANIFEST_KEY,
    etag,
    generationU32: manifest.generationU32 ?? null,
    publishedAtMs: manifest.publishedAtMs ?? null,
    publishedAt:
      typeof manifest.publishedAtMs === "number"
        ? new Date(manifest.publishedAtMs).toISOString()
        : null,
    totalBooks: manifest.totalBooks ?? null,
    totalSections: manifest.totalSections ?? null,
    payloadSha256: manifest.payloadSha256 ?? null,
    sourcesTomlSha256: manifest.sourcesTomlSha256 ?? null,
    libraryRootSha256: manifest.libraryRootSha256 ?? null,
    actor: manifest.actor ?? null,
    unavailableBooks: manifest.unavailableBooks?.length ?? 0,
    chunkKeys: manifest.chunkKeys?.length ?? 0,
  };
  if (opts.json) console.log(JSON.stringify(summary, null, 2));
  else {
    console.log(LINEPROS_MANIFEST_KEY + " (etag " + etag + ")");
    console.log(
      "  generation: " +
        summary.generationU32 +
        " · published " +
        summary.publishedAt,
    );
    console.log(
      "  books/sections: " + summary.totalBooks + " / " + summary.totalSections,
    );
    console.log(
      "  chunks: " +
        summary.chunkKeys +
        " · unavailable: " +
        summary.unavailableBooks,
    );
    console.log("  payloadSha256: " + summary.payloadSha256);
    console.log("  sourcesTomlSha256: " + summary.sourcesTomlSha256);
    console.log("  actor: " + summary.actor);
  }
  return 0;
}

async function main(): Promise<number> {
  let opts: CliOptions | null;
  try {
    opts = parseArgs(Bun.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(USAGE);
    return 2;
  }
  if (opts === null) {
    console.log(USAGE);
    return 0;
  }
  try {
    if (opts.command === "status") return await runStatus(opts);
    const started = Date.now();
    let transport;
    if (opts.dryRun) {
      transport = createMemoryR2CasTransport().transport;
    } else {
      const s3 = createScopedR2S3Client(Bun.env);
      transport = createLineProsDocsR2Transport(s3);
    }
    const manifest = await ingestLineProsLibraryToR2({
      transport,
      clock: { nowMs: Date.now },
      versionTuple: [
        "sportsdesk-ops",
        opts.version ?? gitShortRevision(),
        new Date().toISOString().slice(0, 10),
      ],
      bunLockSha256: bunLockSha256(),
      actor: opts.actor,
      skipIfUnchanged: !opts.force,
      allowDiscoveryFailure: opts.allowDiscoveryFailure,
      ...(opts.minDiscoveredBooks === null
        ? {}
        : { minDiscoveredBooks: opts.minDiscoveredBooks }),
    });
    printManifest(manifest, { json: opts.json, dryRun: opts.dryRun });
    if (!opts.json) console.log("  elapsed: " + (Date.now() - started) + "ms");
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("linepros-docs: " + message);
    if (
      error instanceof R2ManifestCasError &&
      error.code === "ERR_CF_R2_CREDENTIALS_MISSING"
    ) {
      console.error(
        "hint: run with R2 credentials (dx exec --with r2 …) or use --dry-run for a no-write check",
      );
    }
    return mapR2ErrorExitCode(error);
  }
}

process.exit(await main());
