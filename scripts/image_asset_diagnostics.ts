#!/usr/bin/env bun
/**
 * @file scripts/image_asset_diagnostics.ts
 * @description Print `Bun.Image` asset attributes and optionally write deterministic WebP thumbnails.
 *
 * Metadata reads the header only, so the default scan does not decode pixels; `--placeholders`
 * opts into the ThumbHash decode and `--thumbs` opts into a resize + WebP encode. Entry and
 * thumbnail paths are masked per the selected visibility tier. Exit 1 when a file is oversized,
 * undecodable, or a thumbnail cannot be written, so the command can gate a build.
 *
 * Run: bun run assets:diagnostics [dir ...] [options]   (see --help)
 */

import { existsSync, statSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";

import { useColor } from "../lib/ansi_color.ts";
import {
  type BaselineCandidate,
  type BaselineDrift,
  buildAssetBaseline,
  compareAssetBaseline,
  readAssetBaseline,
  writeAssetBaseline,
} from "../lib/asset_baseline.ts";
import {
  type BunImageAssetFile,
  type BunImageAssetScanFailure,
  scanBunImageAssetFiles,
  scanBunImageAssetPaths,
} from "../lib/bun_image_assets.ts";
import {
  type BunImageBackend,
  DEFAULT_THUMBNAIL_EDGE,
  DEFAULT_THUMBNAIL_QUALITY,
  MAX_THUMBNAIL_EDGE,
  thumbnailDestination,
  writeWebpThumbnail,
} from "../lib/bun_thumbnail.ts";
import {
  hashFile,
  readThumbnailManifest,
  THUMBNAIL_MANIFEST_VERSION,
  thumbnailArtifactKey,
  type ThumbnailManifest,
  type ThumbnailManifestEntry,
  thumbnailManifestPath,
  thumbnailSourceKey,
  writeThumbnailManifest,
} from "../lib/bun_thumbnail_manifest.ts";
import { formatByteCount } from "../lib/format_bytes.ts";
import { maskAssetSource } from "../lib/inspect_diagnostics.ts";
import {
  INSPECT_VISIBILITIES,
  type InspectVisibility,
} from "../lib/inspect_redactor.ts";
import {
  DEFAULT_ASSET_ROOT,
  TOOL_VERSION,
  USAGE,
} from "./image_asset_cli_spec.ts";

const VISIBILITY_NAMES = new Set<string>(INSPECT_VISIBILITIES);
const SORT_MODES = ["name", "size"] as const;
type SortMode = (typeof SORT_MODES)[number];
const BACKEND_MODES = ["bun", "system"] as const;

interface ParsedArgs {
  readonly dirs: readonly string[];
  readonly json: boolean;
  readonly markdown: boolean;
  readonly summary: boolean;
  readonly limit: number | undefined;
  readonly maxBytes: number | undefined;
  readonly headerBytes: number | undefined;
  readonly budgetBytes: number | undefined;
  readonly maxDimension: number | undefined;
  readonly requireSibling: string | undefined;
  readonly baseline: string | undefined;
  readonly writeBaseline: string | undefined;
  readonly recursive: boolean;
  readonly filter: string | undefined;
  readonly exclude: string | undefined;
  readonly sort: SortMode;
  readonly placeholders: boolean;
  readonly visibility: InspectVisibility;
  readonly backend: BunImageBackend | undefined;
  readonly thumbs: number | null;
  readonly thumbsDir: string | undefined;
  readonly thumbsCheck: boolean;
  readonly thumbsForce: boolean;
  readonly thumbQuality: number;
  readonly fail: boolean;
  readonly color: boolean;
}

interface ThumbnailWritten {
  readonly ok: true;
  readonly skipped: false;
  readonly source: string;
  readonly destination: string;
  readonly bytes: number;
  readonly width: number;
  readonly height: number;
  readonly backend: string;
}

interface ThumbnailSkipped {
  readonly ok: true;
  readonly skipped: true;
  readonly source: string;
  readonly destination: string;
}

interface ThumbnailFailed {
  readonly ok: false;
  readonly source: string;
  readonly error: string;
}

type ThumbnailOutcome = ThumbnailWritten | ThumbnailSkipped | ThumbnailFailed;

interface DirectoryReport {
  readonly root: string;
  readonly total: number;
  readonly truncated: boolean;
  readonly failures: number;
  readonly files: readonly BunImageAssetFile[];
  readonly thumbnails: readonly ThumbnailOutcome[];
  readonly thumbnailFailures: number;
}

type ResolvedInput =
  | { readonly label: string; readonly kind: "dir"; readonly dir: string }
  | {
      readonly label: string;
      readonly kind: "paths";
      readonly paths: readonly string[];
    };

/** Positional args may be directories, single files, or globs already expanded by Bun.Glob. */
function resolveInputs(args: readonly string[]): readonly ResolvedInput[] {
  return args.map((arg): ResolvedInput => {
    let isDirectory = false;
    let isFile = false;
    try {
      const stat = statSync(arg);
      isDirectory = stat.isDirectory();
      isFile = stat.isFile();
    } catch {
      // ignore: non-existent CLI path argument is handled as a glob or missing target below
    }
    if (isDirectory) return { label: arg, kind: "dir", dir: arg };
    if (isFile) return { label: arg, kind: "paths", paths: [arg] };
    if (
      arg.includes("*") ||
      arg.includes("?") ||
      arg.includes("[") ||
      arg.includes("{")
    ) {
      const globAt = arg.search(/[*?[\]{}]/);
      const prefix = globAt === -1 ? arg : arg.slice(0, globAt);
      const slash = prefix.lastIndexOf("/");
      const base = slash === -1 ? "." : prefix.slice(0, slash) || "/";
      const pattern = slash === -1 ? arg : arg.slice(slash + 1);
      const matches = [
        ...new Bun.Glob(pattern).scanSync({
          cwd: base,
          onlyFiles: true,
          dot: false,
        }),
      ]
        .map((relative) => join(base, relative))
        .sort();
      return { label: arg, kind: "paths", paths: matches };
    }
    return { label: arg, kind: "dir", dir: arg };
  });
}

const BUDGET_CODE = "ERR_ASSET_BUDGET_EXCEEDED";
const DIMENSION_CODE = "ERR_ASSET_DIMENSION_EXCEEDED";
const SIBLING_CODE = "ERR_ASSET_SIBLING_MISSING";

interface ThumbnailCheckInput {
  readonly manifest: ThumbnailManifest | null;
  readonly configMatches: boolean;
  readonly entry: ThumbnailManifestEntry | undefined;
  readonly destination: string;
  readonly sourceBytes: number;
  readonly sourceMtimeMs: number;
}

/** Returns a failure code, or `null` when the manifest entry and artifact agree. */
async function checkThumbnailArtifact(
  input: ThumbnailCheckInput,
): Promise<string | null> {
  if (input.manifest === null) return "ERR_THUMBNAIL_MANIFEST_MISSING";
  if (!input.configMatches) return "ERR_THUMBNAIL_CONFIG_DRIFT";
  if (input.entry === undefined) return "ERR_THUMBNAIL_MISSING";
  if (
    input.entry.sourceBytes !== input.sourceBytes ||
    input.entry.sourceMtimeMs !== input.sourceMtimeMs
  ) {
    return "ERR_THUMBNAIL_STALE";
  }
  if (!(await Bun.file(input.destination).exists())) {
    return "ERR_THUMBNAIL_MISSING";
  }
  if ((await hashFile(input.destination)) !== input.entry.hash) {
    return "ERR_THUMBNAIL_HASH_MISMATCH";
  }
  return null;
}

/** Converts over-budget assets into failure entries, so the exit code follows the gate. */
function applyBudgets(
  file: BunImageAssetFile,
  args: ParsedArgs,
): BunImageAssetFile {
  if (file.entry.type !== "BunImageAssetDiagnostic") return file;
  let code: string | null = null;
  if (
    args.budgetBytes !== undefined &&
    (file.entry.bytes ?? 0) > args.budgetBytes
  ) {
    code = BUDGET_CODE;
  } else if (
    args.maxDimension !== undefined &&
    (file.entry.width > args.maxDimension ||
      file.entry.height > args.maxDimension)
  ) {
    code = DIMENSION_CODE;
  }
  if (code === null) return file;
  const entry: BunImageAssetScanFailure = Object.freeze({
    type: "BunImageAssetScanFailure",
    source: file.entry.source,
    code,
  });
  return Object.freeze({ path: file.path, entry });
}

/** Fails an asset when a sibling with the requested extension is missing. */
function applySiblingRequirement(
  file: BunImageAssetFile,
  extension: string | undefined,
): BunImageAssetFile {
  if (file.entry.type !== "BunImageAssetDiagnostic") return file;
  if (extension === undefined || extension === "") return file;
  const current = extname(file.path).toLowerCase().replace(/^\./, "");
  if (current === extension) return file;
  const stem =
    current === "" ? file.path : file.path.slice(0, -(current.length + 1));
  if (existsSync(`${stem}.${extension}`)) return file;
  const entry: BunImageAssetScanFailure = Object.freeze({
    type: "BunImageAssetScanFailure",
    source: file.entry.source,
    code: SIBLING_CODE,
  });
  return Object.freeze({ path: file.path, entry });
}

function isVisibility(value: string): value is InspectVisibility {
  return VISIBILITY_NAMES.has(value);
}

function isSortMode(value: string): value is SortMode {
  return (SORT_MODES as readonly string[]).includes(value);
}

function isBackend(value: string): value is BunImageBackend {
  return (BACKEND_MODES as readonly string[]).includes(value);
}

function intInRange(
  name: string,
  raw: string,
  minimum: number,
  maximum: number,
): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(
      `${name} must be an integer in ${minimum}..${maximum}, got "${raw}"`,
    );
  }
  return value;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  const dirs: string[] = [];
  let json = false;
  let markdown = false;
  let summary = false;
  let limit: number | undefined;
  let maxBytes: number | undefined;
  let headerBytes: number | undefined;
  let budgetBytes: number | undefined;
  let maxDimension: number | undefined;
  let requireSibling: string | undefined;
  let baseline: string | undefined;
  let writeBaseline: string | undefined;
  let recursive = false;
  let filter: string | undefined;
  let exclude: string | undefined;
  let sort: SortMode = "name";
  let placeholders = false;
  let visibility: InspectVisibility = "RISK_MANAGER";
  let backend: BunImageBackend | undefined;
  let thumbs: number | null = null;
  let thumbsDir: string | undefined;
  let thumbsCheck = false;
  let thumbsForce = false;
  let thumbQuality = DEFAULT_THUMBNAIL_QUALITY;
  let thumbQualitySet = false;
  let fail = true;
  let color = true;

  for (const arg of argv) {
    if (arg === "-h" || arg === "--help") {
      continue; // handled before parsing
    } else if (arg === "-v" || arg === "--version") {
      continue; // handled before parsing
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--markdown") {
      markdown = true;
    } else if (arg === "--summary") {
      summary = true;
    } else if (arg === "--recursive" || arg === "-r") {
      recursive = true;
    } else if (arg === "--placeholders") {
      placeholders = true;
    } else if (arg === "--no-fail") {
      fail = false;
    } else if (arg === "--no-color") {
      color = false;
    } else if (arg === "--thumbs") {
      thumbs = DEFAULT_THUMBNAIL_EDGE;
    } else if (arg === "--thumbs-check") {
      thumbsCheck = true;
    } else if (arg === "--thumbs-force") {
      thumbsForce = true;
    } else if (arg.startsWith("--thumbs=")) {
      thumbs = intInRange(
        "--thumbs",
        arg.slice("--thumbs=".length),
        1,
        MAX_THUMBNAIL_EDGE,
      );
    } else if (arg.startsWith("--thumbs-dir=")) {
      const value = arg.slice("--thumbs-dir=".length).trim();
      if (value === "") throw new Error("--thumbs-dir must not be empty");
      thumbsDir = value;
    } else if (arg.startsWith("--thumb-quality=")) {
      thumbQuality = intInRange(
        "--thumb-quality",
        arg.slice("--thumb-quality=".length),
        1,
        100,
      );
      thumbQualitySet = true;
    } else if (arg.startsWith("--limit=")) {
      limit = intInRange("--limit", arg.slice("--limit=".length), 1, 100);
    } else if (arg.startsWith("--max-bytes=")) {
      maxBytes = intInRange(
        "--max-bytes",
        arg.slice("--max-bytes=".length),
        1,
        Number.MAX_SAFE_INTEGER,
      );
    } else if (arg.startsWith("--header-bytes=")) {
      headerBytes = intInRange(
        "--header-bytes",
        arg.slice("--header-bytes=".length),
        1,
        Number.MAX_SAFE_INTEGER,
      );
    } else if (arg.startsWith("--filter=")) {
      const value = arg.slice("--filter=".length).trim();
      filter = value === "" ? undefined : value;
    } else if (arg.startsWith("--exclude=")) {
      const value = arg.slice("--exclude=".length).trim();
      exclude = value === "" ? undefined : value;
    } else if (arg.startsWith("--budget-bytes=")) {
      budgetBytes = intInRange(
        "--budget-bytes",
        arg.slice("--budget-bytes=".length),
        1,
        Number.MAX_SAFE_INTEGER,
      );
    } else if (arg.startsWith("--max-dimension=")) {
      maxDimension = intInRange(
        "--max-dimension",
        arg.slice("--max-dimension=".length),
        1,
        MAX_THUMBNAIL_EDGE,
      );
    } else if (arg.startsWith("--require-sibling=")) {
      const value = arg
        .slice("--require-sibling=".length)
        .trim()
        .replace(/^\./, "")
        .toLowerCase();
      if (!/^[a-z0-9]{1,8}$/.test(value)) {
        throw new Error(
          `--require-sibling must be a file extension like webp, got "${value}"`,
        );
      }
      requireSibling = value;
    } else if (arg.startsWith("--baseline=")) {
      const value = arg.slice("--baseline=".length).trim();
      if (value === "") throw new Error("--baseline must name a file");
      baseline = value;
    } else if (arg.startsWith("--write-baseline=")) {
      const value = arg.slice("--write-baseline=".length).trim();
      if (value === "") throw new Error("--write-baseline must name a file");
      writeBaseline = value;
    } else if (arg.startsWith("--sort=")) {
      const value = arg.slice("--sort=".length);
      if (!isSortMode(value)) {
        throw new Error(
          `--sort must be one of ${SORT_MODES.join(", ")}, got "${value}"`,
        );
      }
      sort = value;
    } else if (arg.startsWith("--visibility=")) {
      const value = arg.slice("--visibility=".length);
      if (!isVisibility(value)) {
        throw new Error(
          `--visibility must be one of ${INSPECT_VISIBILITIES.join(", ")}, got "${value}"`,
        );
      }
      visibility = value;
    } else if (arg.startsWith("--backend=")) {
      const value = arg.slice("--backend=".length);
      if (!isBackend(value)) {
        throw new Error(
          `--backend must be one of ${BACKEND_MODES.join(", ")}, got "${value}"`,
        );
      }
      backend = value;
    } else if (arg.startsWith("-")) {
      throw new Error(`unknown option "${arg}"`);
    } else {
      dirs.push(arg);
    }
  }

  if (thumbsDir !== undefined && thumbs === null) {
    throw new Error("--thumbs-dir requires --thumbs");
  }
  if (thumbsCheck && thumbs === null) {
    throw new Error("--thumbs-check requires --thumbs");
  }
  if (thumbsForce && thumbs === null) {
    throw new Error("--thumbs-force requires --thumbs");
  }
  if (thumbQualitySet && thumbs === null) {
    throw new Error("--thumb-quality requires --thumbs");
  }
  if (headerBytes !== undefined && placeholders) {
    throw new Error("--header-bytes cannot be combined with --placeholders");
  }
  if (baseline !== undefined && writeBaseline !== undefined) {
    throw new Error("--baseline and --write-baseline are mutually exclusive");
  }
  if (markdown && json) {
    throw new Error("--markdown and --json are mutually exclusive");
  }

  return {
    dirs: dirs.length === 0 ? [DEFAULT_ASSET_ROOT] : dirs,
    json,
    markdown,
    summary,
    limit,
    maxBytes,
    headerBytes,
    budgetBytes,
    maxDimension,
    requireSibling,
    baseline,
    writeBaseline,
    recursive,
    filter,
    exclude,
    sort,
    placeholders,
    visibility,
    backend,
    thumbs,
    thumbsDir,
    thumbsCheck,
    thumbsForce,
    thumbQuality,
    fail,
    color,
  };
}

function bytesOf(file: BunImageAssetFile): number {
  return file.entry.type === "BunImageAssetScanFailure"
    ? 0
    : (file.entry.bytes ?? 0);
}

/** Error codes only: a raw message can quote the absolute destination path. */
function errorCodeOf(error: unknown): string {
  if (error instanceof Error && "code" in error) {
    const code = (error as { readonly code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return "ERR_THUMBNAIL_WRITE";
}

async function buildReport(
  input: ResolvedInput,
  args: ParsedArgs,
): Promise<DirectoryReport> {
  // A size sort must see every candidate before the requested limit is applied.
  const scanLimit = args.sort === "size" ? 100 : args.limit;
  const scanOptions = {
    limit: scanLimit,
    maxBytes: args.maxBytes,
    headerBytes: args.headerBytes,
    visibility: args.visibility,
    placeholders: args.placeholders,
  };
  const scan =
    input.kind === "dir"
      ? await scanBunImageAssetFiles(input.dir, {
          ...scanOptions,
          recursive: args.recursive,
          filter: args.filter,
          exclude: args.exclude,
        })
      : await scanBunImageAssetPaths(input.paths, scanOptions);
  const ordered =
    args.sort === "size"
      ? [...scan.files].sort((a, b) => bytesOf(b) - bytesOf(a))
      : scan.files;
  const limited =
    args.limit === undefined ? ordered : ordered.slice(0, args.limit);
  const files = limited
    .map((file) => applyBudgets(file, args))
    .map((file) => applySiblingRequirement(file, args.requireSibling));

  let failures = 0;
  for (const file of files) {
    if (file.entry.type === "BunImageAssetScanFailure") failures += 1;
  }

  const thumbnails: ThumbnailOutcome[] = [];
  let thumbnailFailures = 0;
  if (args.thumbs !== null) {
    const thumbsRoot =
      input.kind === "dir" ? input.dir : dirname(input.paths[0] ?? ".");
    const thumbsDir = args.thumbsDir ?? join(thumbsRoot, ".thumbs");
    const backend = args.backend ?? "bun";
    const manifest = await readThumbnailManifest(thumbsDir);
    const configMatches =
      manifest !== null &&
      manifest.maxEdge === args.thumbs &&
      manifest.quality === args.thumbQuality &&
      manifest.backend === backend;
    const nextEntries: Record<string, ThumbnailManifestEntry> = {
      ...manifest?.entries,
    };
    // Keys seen in this scan; anything else in the manifest is an orphan from a
    // deleted or renamed source and is dropped before writing, so the manifest
    // tracks the tree instead of only growing.
    const seenKeys = new Set<string>();
    let wroteArtifact = false;

    for (const file of files) {
      if (file.entry.type !== "BunImageAssetDiagnostic") continue;
      const destination = thumbnailDestination(
        thumbsRoot,
        file.path,
        thumbsDir,
      );
      // Keyed relative to the manifest's own directory (`<root>/.thumbs` -> root),
      // so the entry is the same whichever directory the CLI runs from.
      const key = thumbnailSourceKey(file.path, dirname(thumbsDir));
      seenKeys.add(key);
      try {
        const sourceStat = statSync(file.path);
        const sourceMtimeMs = sourceStat.mtimeMs;
        const sourceBytes = sourceStat.size;
        const entry = manifest?.entries[key];

        if (args.thumbsCheck) {
          const error = await checkThumbnailArtifact({
            manifest,
            configMatches,
            entry,
            destination,
            sourceBytes,
            sourceMtimeMs,
          });
          if (error !== null) {
            thumbnailFailures += 1;
            thumbnails.push(
              Object.freeze({
                ok: false as const,
                source: file.path,
                error,
              }),
            );
          } else {
            thumbnails.push(
              Object.freeze({
                ok: true as const,
                skipped: true as const,
                source: file.path,
                destination,
              }),
            );
          }
          continue;
        }

        let fresh = false;
        if (
          !args.thumbsForce &&
          configMatches &&
          entry !== undefined &&
          entry.sourceBytes === sourceBytes &&
          entry.sourceMtimeMs === sourceMtimeMs &&
          (await Bun.file(destination).exists())
        ) {
          fresh = (await hashFile(destination)) === entry.hash;
        }
        if (fresh) {
          thumbnails.push(
            Object.freeze({
              ok: true as const,
              skipped: true as const,
              source: file.path,
              destination,
            }),
          );
          continue;
        }

        const thumb = await writeWebpThumbnail(file.path, destination, {
          maxEdge: args.thumbs,
          quality: args.thumbQuality,
          backend,
        });
        nextEntries[key] = Object.freeze({
          source: key,
          thumb: thumbnailArtifactKey(thumbsDir, destination),
          sourceBytes,
          sourceMtimeMs,
          width: thumb.width,
          height: thumb.height,
          bytes: thumb.bytesWritten,
          hash: await hashFile(destination),
        });
        wroteArtifact = true;
        thumbnails.push(
          Object.freeze({
            ok: true as const,
            skipped: false as const,
            source: file.path,
            destination,
            bytes: thumb.bytesWritten,
            width: thumb.width,
            height: thumb.height,
            backend: thumb.backend,
          }),
        );
      } catch (error) {
        thumbnailFailures += 1;
        thumbnails.push(
          Object.freeze({
            ok: false as const,
            source: file.path,
            error: errorCodeOf(error),
          }),
        );
      }
    }

    // Pruning is only sound when the scan saw the whole tree. A --limit run, an
    // explicit path list, or a filter/exclude/max-bytes narrowing all hide live
    // sources, so their manifest entries must survive untouched.
    const completeScan =
      input.kind === "dir" &&
      args.filter === undefined &&
      args.exclude === undefined &&
      args.maxBytes === undefined &&
      scan.total === files.length;
    const orphanCount =
      completeScan && manifest !== null
        ? Object.keys(manifest.entries).filter((key) => !seenKeys.has(key))
            .length
        : 0;
    const manifestDirty =
      manifest === null || !configMatches || wroteArtifact || orphanCount > 0;

    if (!args.thumbsCheck && manifestDirty) {
      try {
        const pruned: Record<string, ThumbnailManifestEntry> = {};
        for (const [key, entry] of Object.entries(nextEntries)) {
          if (completeScan && !seenKeys.has(key)) continue;
          pruned[key] = entry;
        }
        await writeThumbnailManifest(thumbsDir, {
          version: THUMBNAIL_MANIFEST_VERSION,
          generatedAt: new Date().toISOString(),
          maxEdge: args.thumbs,
          quality: args.thumbQuality,
          backend,
          entries: pruned,
        });
      } catch (error) {
        thumbnailFailures += 1;
        thumbnails.push(
          Object.freeze({
            ok: false as const,
            source: thumbnailManifestPath(thumbsDir),
            error: errorCodeOf(error),
          }),
        );
      }
    }
  }

  return {
    root: input.label,
    total: scan.total,
    truncated: scan.total > files.length,
    failures,
    files,
    thumbnails,
    thumbnailFailures,
  };
}

function printText(
  reports: readonly DirectoryReport[],
  args: ParsedArgs,
  color: boolean,
): void {
  for (const report of reports) {
    const suffix = report.truncated
      ? ` (showing ${report.files.length} of ${report.total})`
      : "";
    console.log(
      `Image assets · ${report.root} · ${report.files.length}${suffix} · visibility=${args.visibility}` +
        (args.headerBytes === undefined
          ? ""
          : ` · header≤${args.headerBytes} B`),
    );
    if (args.summary) {
      const written = report.thumbnails.filter(
        (thumb) => thumb.ok && !thumb.skipped,
      ).length;
      const skipped = report.thumbnails.filter(
        (thumb) => thumb.ok && thumb.skipped,
      ).length;
      const thumbs =
        args.thumbs === null
          ? ""
          : ` · thumbnails=${written}` +
            (skipped > 0 ? ` skipped=${skipped}` : "") +
            (report.thumbnailFailures > 0
              ? ` thumbFailures=${report.thumbnailFailures}`
              : "");
      console.log(
        `  total=${report.total} · failures=${report.failures} · shown=${report.files.length}${thumbs}`,
      );
      console.log("");
      continue;
    }
    for (const file of report.files) {
      console.log(Bun.inspect(file.entry, { colors: color, depth: 2 }));
      console.log("");
    }
    if (args.thumbs !== null && report.thumbnails.length > 0) {
      console.log("Thumbnails");
      for (const thumb of report.thumbnails) {
        const source = maskAssetSource(thumb.source, args.visibility);
        if (thumb.ok) {
          const destination = maskAssetSource(
            thumb.destination,
            args.visibility,
          );
          if (thumb.skipped) {
            console.log(`  ${source} → ${destination} (fresh, skipped)`);
          } else {
            console.log(
              `  ${source} → ${destination} (${thumb.width}×${thumb.height}, ${formatByteCount(thumb.bytes)})`,
            );
          }
        } else {
          console.log(`  ${source} → failed: ${thumb.error}`);
        }
      }
      console.log("");
    }
  }
  const failures = reports.reduce(
    (sum, report) => sum + report.failures + report.thumbnailFailures,
    0,
  );
  if (failures > 0) {
    console.log(
      `${failures} asset(s) failed a decode, budget or thumbnail check.`,
    );
  }
}

function markdownCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function markdownCode(value: string): string {
  return `\`${value.replace(/`/g, "\\`")}\``;
}

/** Markdown summary for CI step summaries; sources are already masked. */
function printMarkdown(
  reports: readonly DirectoryReport[],
  args: ParsedArgs,
): void {
  console.log("# Image assets");
  console.log("");
  console.log(`- visibility: ${markdownCode(args.visibility)}`);
  console.log(`- backend: ${markdownCode(Bun.Image.backend)}`);
  console.log(`- generated: ${new Date().toISOString()}`);
  if (args.headerBytes !== undefined) {
    console.log(`- header budget: ${args.headerBytes} B`);
  }
  console.log("");

  for (const report of reports) {
    console.log(`## ${markdownCell(report.root)}`);
    console.log("");
    const suffix = report.truncated
      ? ` · truncated (${report.total} total)`
      : "";
    console.log(`shown ${report.files.length}${suffix}`);
    console.log("");
    console.log("| Source | Format | Dimensions | Bytes | Status |");
    console.log("| --- | --- | --- | --- | --- |");
    for (const file of report.files) {
      const entry = file.entry;
      if (entry.type === "BunImageAssetScanFailure") {
        console.log(
          `| ${markdownCell(entry.source)} | — | — | — | ${markdownCode(entry.code)} |`,
        );
        continue;
      }
      const bytes = entry.bytes === null ? "—" : formatByteCount(entry.bytes);
      console.log(
        `| ${markdownCell(entry.source)} | ${entry.format} | ${entry.width}×${entry.height} | ${bytes} | ok |`,
      );
    }
    console.log("");

    if (args.thumbs !== null && report.thumbnails.length > 0) {
      console.log("### Thumbnails");
      console.log("");
      console.log("| Source | Thumbnail | Dimensions | Bytes | Status |");
      console.log("| --- | --- | --- | --- | --- |");
      for (const thumb of report.thumbnails) {
        const source = markdownCell(
          maskAssetSource(thumb.source, args.visibility),
        );
        if (!thumb.ok) {
          console.log(
            `| ${source} | — | — | — | ${markdownCode(thumb.error)} |`,
          );
          continue;
        }
        const destination = markdownCell(
          maskAssetSource(thumb.destination, args.visibility),
        );
        if (thumb.skipped) {
          console.log(`| ${source} | ${destination} | — | — | skipped |`);
          continue;
        }
        console.log(
          `| ${source} | ${destination} | ${thumb.width}×${thumb.height} | ${formatByteCount(thumb.bytes)} | written |`,
        );
      }
      console.log("");
    }
  }
}

function printBaselineReport(
  args: ParsedArgs,
  baselineDrift: BaselineDrift | null,
  baselineError: string | null,
  candidateCount: number,
  markdown: boolean,
): void {
  const prefix = markdown ? "- " : "";
  if (args.writeBaseline !== undefined) {
    console.log(
      `${prefix}Baseline ${baselineError === null ? "written" : "write failed"} · ` +
        `${markdown ? markdownCode(args.writeBaseline) : args.writeBaseline} · ${candidateCount} asset(s)` +
        (baselineError === null ? "" : ` · ${baselineError}`),
    );
  }
  if (args.baseline === undefined) return;
  if (baselineDrift === null) {
    console.log(
      `${prefix}Baseline unreadable · ${markdown ? markdownCode(args.baseline) : args.baseline} · ${baselineError}`,
    );
    return;
  }
  console.log(
    `${prefix}Baseline drift · compared=${baselineDrift.compared} ` +
      `added=${baselineDrift.added.length} ` +
      `removed=${baselineDrift.removed.length} ` +
      `changed=${baselineDrift.changed.length}`,
  );
  for (const key of baselineDrift.added) {
    console.log(markdown ? `  - added: ${markdownCode(key)}` : `  + ${key}`);
  }
  for (const key of baselineDrift.removed) {
    console.log(markdown ? `  - removed: ${markdownCode(key)}` : `  - ${key}`);
  }
  for (const key of baselineDrift.changed) {
    console.log(markdown ? `  - changed: ${markdownCode(key)}` : `  ~ ${key}`);
  }
}

async function main(argv: readonly string[]): Promise<number> {
  if (argv.includes("-h") || argv.includes("--help")) {
    console.log(USAGE);
    return 0;
  }
  if (argv.includes("-v") || argv.includes("--version")) {
    console.log(`image_asset_diagnostics ${TOOL_VERSION} (Bun ${Bun.version})`);
    return 0;
  }

  let args: ParsedArgs;
  try {
    args = parseArgs(argv);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`image_asset_diagnostics: ${message}`);
    console.error(USAGE);
    return 2;
  }

  if (args.backend !== undefined) {
    Bun.Image.backend = args.backend;
  }

  const reports: DirectoryReport[] = [];
  for (const input of resolveInputs(args.dirs)) {
    reports.push(await buildReport(input, args));
  }

  const candidates: BaselineCandidate[] = [];
  for (const report of reports) {
    for (const file of report.files) {
      if (file.entry.type === "BunImageAssetDiagnostic") {
        candidates.push({
          path: file.path,
          format: file.entry.format,
          width: file.entry.width,
          height: file.entry.height,
          bytes: file.entry.bytes ?? 0,
        });
      }
    }
  }

  let baselineDrift: BaselineDrift | null = null;
  let baselineError: string | null = null;
  if (args.writeBaseline !== undefined) {
    try {
      await writeAssetBaseline(
        args.writeBaseline,
        buildAssetBaseline(
          candidates,
          args.visibility,
          dirname(resolve(args.writeBaseline)),
        ),
      );
    } catch (error) {
      baselineError = errorCodeOf(error);
    }
  }
  if (args.baseline !== undefined) {
    const baseline = await readAssetBaseline(args.baseline);
    if (baseline === null) {
      baselineError = "ERR_ASSET_BASELINE_MISSING";
    } else {
      baselineDrift = compareAssetBaseline(
        baseline,
        candidates,
        dirname(resolve(args.baseline)),
      );
    }
  }
  const driftFailures =
    baselineDrift === null
      ? 0
      : baselineDrift.added.length +
        baselineDrift.removed.length +
        baselineDrift.changed.length;
  const baselineFailures = driftFailures + (baselineError === null ? 0 : 1);

  const failures =
    reports.reduce(
      (sum, report) => sum + report.failures + report.thumbnailFailures,
      0,
    ) + baselineFailures;

  if (args.json) {
    console.log(
      JSON.stringify(
        {
          ok: failures === 0,
          generatedAt: new Date().toISOString(),
          visibility: args.visibility,
          backend: Bun.Image.backend,
          headerBytes: args.headerBytes ?? null,
          recursive: args.recursive,
          filter: args.filter ?? null,
          exclude: args.exclude ?? null,
          sort: args.sort,
          budgetBytes: args.budgetBytes ?? null,
          maxDimension: args.maxDimension ?? null,
          requireSibling: args.requireSibling ?? null,
          baseline: baselineDrift,
          baselineError,
          baselineWritten: args.writeBaseline ?? null,
          failures,
          thumbnails:
            args.thumbs === null
              ? { enabled: false }
              : {
                  enabled: true,
                  mode: args.thumbsCheck ? "check" : "write",
                  force: args.thumbsForce,
                  maxEdge: args.thumbs,
                  quality: args.thumbQuality,
                  backend: args.backend ?? "bun",
                },
          directories: reports.map((report) => ({
            root: report.root,
            total: report.total,
            truncated: report.truncated,
            count: report.files.length,
            assets: report.files.map((file) => file.entry),
            thumbnails: report.thumbnails.map((thumb) => {
              if (!thumb.ok) {
                return {
                  source: maskAssetSource(thumb.source, args.visibility),
                  error: thumb.error,
                };
              }
              const path = maskAssetSource(thumb.destination, args.visibility);
              if (thumb.skipped) {
                return {
                  source: maskAssetSource(thumb.source, args.visibility),
                  path,
                  skipped: true,
                };
              }
              return {
                source: maskAssetSource(thumb.source, args.visibility),
                path,
                bytes: thumb.bytes,
                width: thumb.width,
                height: thumb.height,
                backend: thumb.backend,
              };
            }),
          })),
        },
        null,
        2,
      ),
    );
  } else if (args.markdown) {
    printMarkdown(reports, args);
    printBaselineReport(
      args,
      baselineDrift,
      baselineError,
      candidates.length,
      true,
    );
  } else {
    printText(
      reports,
      args,
      args.color &&
        useColor({ env: Bun.env, isTTY: process.stdout.isTTY === true }),
    );
    printBaselineReport(
      args,
      baselineDrift,
      baselineError,
      candidates.length,
      false,
    );
  }

  if (failures > 0 && args.fail) return 1;
  return 0;
}

process.exit(await main(Bun.argv.slice(2)));
