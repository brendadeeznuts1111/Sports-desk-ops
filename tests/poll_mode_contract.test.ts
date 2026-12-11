import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSyncBounded } from "../lib/spawn_sync_bounded.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");

/**
 * `sync:board` must not grow a second live-feed reader. The only runtime read of
 * `SPORTSDESK_XML_FEED_URL` is the xml-ingest publisher. Two older texts name the
 * variable in help or a decision record and do not read it.
 */
const TEXT_MENTIONS = [
  "docs/decisions/xml-line-unit.md",
  "packages/sportsdesk-ops/src/bin/xml-ingest.ts",
  "scripts/xml_ingest_cli.ts",
] as const;

/** This file names the variable in order to search for it. It is not a reader. */
const SELF = "tests/poll_mode_contract.test.ts";

describe("poll mode contract", () => {
  test("only the xml-ingest publisher reads SPORTSDESK_XML_FEED_URL", () => {
    const listed = spawnSyncBounded(["git", "ls-files"], {
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(listed.exitCode).toBe(0);
    const files = new TextDecoder()
      .decode(listed.stdout)
      .split("\n")
      .filter(
        (file) =>
          file.endsWith(".ts") || file.endsWith(".tsx") || file.endsWith(".md"),
      );
    const mentions: string[] = [];
    const readers: string[] = [];
    for (const file of files) {
      if (file === SELF) continue;
      const text = readFileSync(resolve(REPO_ROOT, file), "utf8");
      if (!text.includes("SPORTSDESK_XML_FEED_URL")) continue;
      mentions.push(file);
      if (
        /Bun\.env\.SPORTSDESK_XML_FEED_URL|process\.env\.SPORTSDESK_XML_FEED_URL/.test(
          text,
        )
      ) {
        readers.push(file);
      }
    }
    expect(mentions.sort()).toEqual([...TEXT_MENTIONS].sort());
    expect(readers).toEqual(["packages/sportsdesk-ops/src/bin/xml-ingest.ts"]);
    const syncBoard = readFileSync(
      resolve(REPO_ROOT, "scripts/sync_board.ts"),
      "utf8",
    );
    expect(syncBoard.includes("SPORTSDESK_XML_FEED_URL")).toBe(false);
    expect(syncBoard.includes(".delete(")).toBe(false);
    expect(syncBoard.includes(".unlink(")).toBe(false);
  });
});
