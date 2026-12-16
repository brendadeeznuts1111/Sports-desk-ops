#!/usr/bin/env bun
/**
 * @file bookdeskops_cli.ts
 * @description `bookdeskops rejected export|columns`: read the live-wagers and f402-bet-ticker
 * snapshots (R2 read-only via Bun.S3Client, or a local mirror), load them into bun:sqlite, and
 * export rejected wagers as JSONL. Logic lives in lib/wager_snapshot_store.ts; this file only
 * parses argv and maps errors to exit codes.
 *
 *   bookdeskops rejected export --partner 118 --from 2026-12-09 --to 2026-12-16 --format jsonl
 *   bookdeskops rejected columns [--snapshot-dir <dir>]
 */

import type { Database } from "bun:sqlite";
import {
  RejectedWagerExport,
  WAGER_SNAPSHOT_BUCKET,
  WAGER_SNAPSHOT_EXIT_CODES,
  WagerSnapshotError,
  WagerSnapshotSource,
  WagerSnapshotStore,
} from "../lib/wager_snapshot_store.ts";

export const USAGE = [
  "Usage:",
  "  bookdeskops rejected export --partner <id> --from <YYYY-MM-DD> --to <YYYY-MM-DD> --format jsonl",
  "                              [--snapshot-dir <dir>] [--bucket <name>] [--db <path>]",
  "  bookdeskops rejected columns [--snapshot-dir <dir>] [--bucket <name>]",
  "",
  "Sources: live-wagers/latest.json and f402-bet-ticker/latest.json in " +
    WAGER_SNAPSHOT_BUCKET,
  "(R2 read-only via Bun.S3Client), or <dir>/<key> with --snapshot-dir.",
  "State is fixed to rejected. Dates are inclusive and compare the date part of InsertDateTime.",
].join("\n");

type Command = "export" | "columns";

const OPTION_FLAGS: Readonly<Record<Command, readonly string[]>> = {
  export: [
    "--partner",
    "--from",
    "--to",
    "--format",
    "--snapshot-dir",
    "--bucket",
    "--db",
  ],
  columns: ["--snapshot-dir", "--bucket"],
};
const REQUIRED_FLAGS: Readonly<Record<Command, readonly string[]>> = {
  export: ["--partner", "--from", "--to", "--format"],
  columns: [],
};
const SUPPORTED_FORMATS = ["jsonl"] as const;

export interface CliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

export class BookdeskopsCli {
  /** Parses `--flag value` and `--flag=value`; anything not in the command's set is an error. */
  static parseFlags(
    command: Command,
    args: readonly string[],
  ): Map<string, string> {
    const flags = new Map<string, string>();
    const supported = OPTION_FLAGS[command];
    for (let i = 0; i < args.length; i++) {
      const token = args[i]!;
      if (!token.startsWith("--"))
        throw new WagerSnapshotError(
          "ERR_UNSUPPORTED_FILTER",
          "unexpected argument " + JSON.stringify(token),
        );
      const eq = token.indexOf("=");
      const name = eq === -1 ? token : token.slice(0, eq);
      if (!supported.includes(name))
        throw new WagerSnapshotError(
          "ERR_UNSUPPORTED_FILTER",
          "unsupported filter " +
            name +
            " for 'rejected " +
            command +
            "'" +
            (name === "--state" ? " (state is fixed to rejected)" : "") +
            ". Supported: " +
            supported.join(", "),
        );
      const value = eq === -1 ? args[++i] : token.slice(eq + 1);
      if (
        value === undefined ||
        value === "" ||
        (eq === -1 && value.startsWith("--"))
      )
        throw new WagerSnapshotError(
          "ERR_INVALID_FILTER",
          name + " requires a value",
        );
      if (flags.has(name))
        throw new WagerSnapshotError(
          "ERR_INVALID_FILTER",
          name + " was given more than once",
        );
      flags.set(name, value);
    }
    const missing = REQUIRED_FLAGS[command].filter((name) => !flags.has(name));
    if (missing.length > 0)
      throw new WagerSnapshotError(
        "ERR_INVALID_FILTER",
        "missing required " + missing.join(", "),
      );
    const format = flags.get("--format");
    if (
      format !== undefined &&
      !(SUPPORTED_FORMATS as readonly string[]).includes(format)
    )
      throw new WagerSnapshotError(
        "ERR_UNSUPPORTED_FILTER",
        "unsupported --format " +
          format +
          ". Supported: " +
          SUPPORTED_FORMATS.join(", "),
      );
    return flags;
  }

  static async loadStore(flags: Map<string, string>): Promise<Database> {
    const dir = flags.get("--snapshot-dir");
    const bucket = flags.get("--bucket");
    const snapshots =
      dir === undefined
        ? await WagerSnapshotSource.pullFromR2(
            bucket === undefined ? {} : { bucket },
          )
        : await WagerSnapshotSource.readFromDir(dir);
    const db = WagerSnapshotStore.open(flags.get("--db"));
    WagerSnapshotStore.load(db, snapshots);
    return db;
  }

  static async run(argv: readonly string[], io: CliIo): Promise<number> {
    const [group, command, ...rest] = argv;
    if (group === undefined || group === "--help" || group === "-h") {
      io.stdout(USAGE + "\n");
      return group === undefined ? 2 : 0;
    }
    try {
      if (
        group !== "rejected" ||
        (command !== "export" && command !== "columns")
      )
        throw new WagerSnapshotError(
          "ERR_UNSUPPORTED_FILTER",
          "unknown command " +
            JSON.stringify([group, command].filter(Boolean).join(" ")) +
            ". Supported: rejected export, rejected columns",
        );
      const flags = BookdeskopsCli.parseFlags(command, rest);
      const query =
        command === "export"
          ? {
              partner: flags.get("--partner")!,
              from: flags.get("--from")!,
              to: flags.get("--to")!,
            }
          : null;
      // Bad filter values fail before any snapshot is read.
      if (query !== null) RejectedWagerExport.validate(query);
      const db = await BookdeskopsCli.loadStore(flags);
      try {
        if (query === null) {
          io.stdout(
            JSON.stringify(WagerSnapshotStore.columns(db), null, 2) + "\n",
          );
          return 0;
        }
        const rows = RejectedWagerExport.run(db, query);
        io.stdout(RejectedWagerExport.toJsonl(rows));
        io.stderr("exported " + rows.length + " rejected wagers\n");
        return 0;
      } finally {
        db.close();
      }
    } catch (error) {
      if (error instanceof WagerSnapshotError) {
        io.stderr(error.code + ": " + error.message + "\n");
        return WAGER_SNAPSHOT_EXIT_CODES[error.code];
      }
      throw error;
    }
  }
}

if (import.meta.main) {
  process.exitCode = await BookdeskopsCli.run(Bun.argv.slice(2), {
    stdout: (text) => void process.stdout.write(text),
    stderr: (text) => void process.stderr.write(text),
  });
}
