/**
 * @file tests/f402_ticker_telegram_daemon.test.ts
 * @description CLI contract for `scripts/f402_ticker_telegram_daemon.ts`, the entry point
 * under test as a process. The library behavior (filtering, batching, backoff) is covered
 * by `lib/f402_ticker_telegram.test.ts`; this suite pins the daemon's own surface:
 * help, env-only configuration (no login-bearing argv flags), the refusal paths that
 * must exit 2 before any network call, and a fixture dry-run that prints the filtered
 * card. Hermetic: no F402 session, no Telegram credentials, no network.
 */

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describeOn } from "./fixtures.ts";

const ROOT = join(import.meta.dir, "..");
const DAEMON = join(ROOT, "scripts", "f402_ticker_telegram_daemon.ts");

interface CliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

function runDaemon(
  args: readonly string[],
  env: Readonly<Record<string, string>>,
): CliResult {
  const proc = Bun.spawnSync([process.execPath, DAEMON, ...args], {
    cwd: ROOT,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      NO_COLOR: "1",
      FORCE_COLOR: "0",
      // Hermetic baseline: no credentials or session unless a case opts in.
      TELEGRAM_TICKER_BOT_TOKEN: "",
      TELEGRAM_TICKER_CHAT_ID: "",
      TELEGRAM_TICKER_WATCH_LOGINS: "",
      F402_AGENT_ID: "",
      F402_BASE_URL: "",
      BUN_CONFIG_VERBOSE_FETCH: "",
      ...env,
    },
  });
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

let fixtureDir = "";
let fixturePath = "";

beforeAll(() => {
  fixtureDir = mkdtempSync(join(tmpdir(), "f402-ticker-daemon-test-"));
  fixturePath = join(fixtureDir, "ticker.json");
  writeFileSync(
    fixturePath,
    JSON.stringify({
      LIST: [
        {
          Login: "WATCH1",
          CustomerID: "WATCH1",
          AgentID: "AGENT01",
          AgentLogin: "AGENT01",
          TicketWriter: "Internet",
          WagerNumber: "9101",
          WagerType: "P",
          ShortDesc:
            "S:Basketball #540 Lakers -5.5 / Game / Spread / Lakers -5.5",
          InsertDateTime: "2026-12-09 14:32:11",
          VIP: "",
          AmountWagered: 3500,
          ToWinAmount: 2188,
          VolumeAmount: 3500,
        },
        {
          Login: "OTHER9",
          CustomerID: "OTHER9",
          AgentID: "AGENT01",
          AgentLogin: "AGENT01",
          TicketWriter: "Internet",
          WagerNumber: "9102",
          WagerType: "S",
          ShortDesc: "S:Hockey #12 Bruins ML / Game / Moneyline / Bruins",
          InsertDateTime: "2026-12-09 14:32:20",
          VIP: "",
          AmountWagered: 500,
          ToWinAmount: 450,
          VolumeAmount: 500,
        },
      ],
    }),
  );
});

afterAll(() => {
  if (fixtureDir !== "") rmSync(fixtureDir, { recursive: true, force: true });
});

// The daemon targets launchd/macOS hosts; gate the whole contract suite on
// the platforms it can actually run on (shared helper from tests/fixtures.ts).
describeOn("darwin", "linux")("f402_ticker_telegram_daemon CLI", () => {
  test("--help exits 0 and documents env-only configuration", () => {
    const result = runDaemon(["--help"], {});
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Usage: bun run telegram:ticker");
    expect(result.stdout).toContain("TELEGRAM_TICKER_WATCH_LOGINS");
  });

  test.each([{ flag: "--logins" }, { flag: "--agent" }])(
    "removed flag $flag is rejected (env-only by design)",
    ({ flag }) => {
      const result = runDaemon([flag, "WHATEVER"], {});
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain(`Unknown option '${flag}'`);
    },
  );

  test("missing watch logins is a usage error naming the env var", () => {
    const result = runDaemon(["--once"], {});
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain(
      "no watched logins: set TELEGRAM_TICKER_WATCH_LOGINS",
    );
  });

  test("missing F402_BASE_URL is a usage error naming the env var", () => {
    const result = runDaemon(["--once"], {
      TELEGRAM_TICKER_WATCH_LOGINS: "WATCH1",
      F402_AGENT_ID: "AGENT01",
      TELEGRAM_TICKER_BOT_TOKEN: "dummy",
      TELEGRAM_TICKER_CHAT_ID: "123",
    });
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("no portal: set F402_BASE_URL");
  });

  test("malformed F402_BASE_URL is refused before any network call", () => {
    for (const base of [
      "not-a-url",
      "ftp://www.fantasy402.net",
      "https://www.fantasy402.net/foo",
      "https://www.fantasy402.net/?agent=1",
    ]) {
      const result = runDaemon(["--once"], {
        TELEGRAM_TICKER_WATCH_LOGINS: "WATCH1",
        F402_AGENT_ID: "AGENT01",
        TELEGRAM_TICKER_BOT_TOKEN: "dummy",
        TELEGRAM_TICKER_CHAT_ID: "123",
        F402_BASE_URL: base,
      });
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain("F402_BASE_URL must be");
    }
  });

  test("fixture replay without --dry-run refuses before sending", () => {
    // Standalone refusal case: with credentials configured, --from-body must
    // still refuse. The allowed --dry-run path is covered by its own test below.
    const refused = runDaemon(["--once", "--from-body", fixturePath], {
      TELEGRAM_TICKER_WATCH_LOGINS: "WATCH1",
      TELEGRAM_TICKER_BOT_TOKEN: "dummy",
      TELEGRAM_TICKER_CHAT_ID: "123",
    });
    expect(refused.exitCode).toBe(2);
    expect(refused.stderr).toContain("--from-body requires --dry-run");
  });

  test("daemon refresh opts into live login and wires it into the transport", async () => {
    // Regression pin (2026-12-13 unauthorized loop): the daemon's refresh
    // called refreshF402Session() bare, so it always threw at the
    // F402_LIVE_LOGIN gate — recovery could never mint a session. The daemon
    // is trusted automation (like cron's allowLiveLogin), so its refresh must
    // opt in explicitly, and the transport must remint through the same path.
    const source = await Bun.file(DAEMON).text();
    expect(source).toContain('F402_LIVE_LOGIN: "1"');
    expect(source).toContain("refreshSession:");
  });

  test("fixture dry-run prints only the watched login's card", () => {
    const result = runDaemon(["--dry-run", "--from-body", fixturePath], {
      TELEGRAM_TICKER_WATCH_LOGINS: "WATCH1",
      // A trailing slash is normalized to the bare origin, not rejected.
      F402_BASE_URL: "https://www.fantasy402.net/",
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("would send (wager 9101)");
    expect(result.stdout).toContain("<b>Account:</b> WATCH1");
    expect(result.stdout).toContain("<blockquote expandable>");
    expect(result.stdout).not.toContain("OTHER9");
    expect(result.stderr).toContain("baseline watched=1 rows=2");
  });

  test.each([
    {
      label: "non-numeric chat id",
      args: ["--test-send"],
      env: {
        TELEGRAM_TICKER_BOT_TOKEN: "dummy",
        TELEGRAM_TICKER_CHAT_ID: "@somechannel",
      },
      expected: "invalid TELEGRAM_TICKER_CHAT_ID",
    },
    {
      label: "verbose-fetch with secrets",
      args: ["--discover-chat"],
      env: {
        TELEGRAM_TICKER_BOT_TOKEN: "dummy",
        BUN_CONFIG_VERBOSE_FETCH: "1",
      },
      expected: "BUN_CONFIG_VERBOSE_FETCH is set",
    },
  ])("refused pre-network: $label", ({ args, env, expected }) => {
    const result = runDaemon(args, env);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain(expected);
  });
});
