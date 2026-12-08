/**
 * @file lib/keychain_guard.ts
 * @description Test-time enforcement of "tests never read the real keychain".
 *
 * `tests/support/keychain_guard_preload.ts` (bunfig `[test] preload`) installs this in every
 * `bun test` process: `Bun.secrets` becomes a deny-all stand-in, and `Bun.spawn` /
 * `Bun.spawnSync` (which `node:child_process` delegates to) refuse the keychain CLIs
 * (`security`, `op`, and either one inside `sh -c`). Children inherit the guard through
 * `BUN_OPTIONS=--preload=…child.ts`, so `dx exec --with` or a spawned script that falls through
 * to the keychain fails as well. Every attempt is recorded before it throws, so code that
 * swallows the error (a "locked keychain is null" fallback) still fails the test that reached it.
 */
import { appendFileSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, resolve } from "node:path";

export const KEYCHAIN_GUARD_ERROR = "ERR_TEST_REAL_KEYCHAIN";
export const KEYCHAIN_GUARD_LOG_ENV = "SPORTSDESK_KEYCHAIN_GUARD_LOG";

/**
 * The one service a test may write: `tests/bun_eval_patterns.test.ts` round-trips a uniquely
 * named dummy entry here to measure `Bun.secrets` itself. It never holds a credential.
 */
const KEYCHAIN_PROBE_SERVICE = "dx-probe";

export const KEYCHAIN_GUARD_STRICT_ENV = "SPORTSDESK_KEYCHAIN_GUARD_STRICT";

export interface KeychainGuardBaselineEntry {
  readonly path: string;
  readonly via: string;
}

const WEBVIEW_HEALTH =
  "services/sportsdesk_webview_server.ts boot + /health -> lib/desk_enhanced_health.ts secretPresent(getSecretBounded(Bun.secrets))";

/**
 * Test files whose code under test still defaults to the real `Bun.secrets`. They are denied too
 * (a read answers `null`, as on a runner with no keychain) but not failed, so the list is debt,
 * not permission: it may only shrink. `tests/keychain_guard.test.ts` runs every entry with
 * {@link KEYCHAIN_GUARD_STRICT_ENV}=1 and fails when one no longer reaches the keychain.
 */
export const KEYCHAIN_GUARD_BASELINE: readonly KeychainGuardBaselineEntry[] = [
  { path: "tests/dashboard_flags.test.ts", via: WEBVIEW_HEALTH },
  { path: "tests/desk_enhanced_health.test.ts", via: WEBVIEW_HEALTH },
  { path: "tests/graph_summary_api.test.ts", via: WEBVIEW_HEALTH },
  { path: "tests/kpis_bridge_field.test.ts", via: WEBVIEW_HEALTH },
  { path: "tests/live_bets_endpoint.test.ts", via: WEBVIEW_HEALTH },
  { path: "tests/live_ticker_route.test.ts", via: WEBVIEW_HEALTH },
  { path: "tests/route_method_table.test.ts", via: WEBVIEW_HEALTH },
  { path: "tests/server_cors.test.ts", via: WEBVIEW_HEALTH },
  { path: "tests/server_endpoint_smoke.test.ts", via: WEBVIEW_HEALTH },
  { path: "tests/server_headers.test.ts", via: WEBVIEW_HEALTH },
  { path: "tests/server_ingress.test.ts", via: WEBVIEW_HEALTH },
  { path: "tests/server_port.test.ts", via: WEBVIEW_HEALTH },
  { path: "tests/webview_bridge_ws.test.ts", via: WEBVIEW_HEALTH },
  {
    path: "tests/server_request_shape.test.ts",
    via: "services/sportsdesk_telegram_bot.ts TELEGRAM_* keychain reads",
  },
  {
    path: "tests/telegram_bot.test.ts",
    via: "services/sportsdesk_telegram_bot.ts TELEGRAM_* keychain reads",
  },
  {
    path: "tests/health_watcher.test.ts",
    via: "lib/telegram_alert_sender.ts getSecretBounded(Bun.secrets) over legacy services",
  },
  {
    path: "tests/gslive_auto_session.test.ts",
    via: "lib/gslive_auto_session.ts getSecretBounded/setSecretBounded(Bun.secrets)",
  },
  {
    path: "tests/explicit_state_machines_regression.test.ts",
    via: "lib/manager_session.ts GSID keychain read before the env fallback",
  },
  {
    path: "tests/verify_gslive_tickets.test.ts",
    via: "scripts/verify-gslive-tickets.ts SecretsService.delete(Bun.secrets, F402_AUTH_JWT)",
  },
  {
    path: "tests/bet_flags_file_source.test.ts",
    via: "spawned CLI -> lib/kalshi_live_execution.ts readSecretOrNull (child process)",
  },
];

const KEYCHAIN_BINARIES = new Set(["security", "op"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash"]);
const BUN_SELF_CONTAINED_SUBCOMMANDS = new Set([
  "build",
  "test",
  "install",
  "i",
  "add",
  "remove",
  "pm",
  "x",
  "link",
  "unlink",
  "upgrade",
  "create",
  "init",
  "fmt",
  "lint",
  "check",
  "publish",
  "outdated",
  "audit",
  "update",
]);
const SHELL_KEYCHAIN_COMMAND =
  /(?:^|[\s;&|(`$])(?:\/usr\/bin\/)?(?:security\s+(?:find|add|delete|dump|unlock|export|import|set)-[a-z-]+|op\s+(?:read|run|inject|item|document|signin|whoami|vault|account)\b)/;

type SpawnOptions = { env?: Record<string, string | undefined>; cwd?: string };
type SecretsSurface = Pick<typeof Bun.secrets, "get" | "set" | "delete">;

export class KeychainGuardError extends Error {
  readonly code = KEYCHAIN_GUARD_ERROR;
  constructor(detail: string) {
    super(
      `${KEYCHAIN_GUARD_ERROR}: ${detail} — tests must inject a fake keychain provider (see lib/keychain_guard.ts)`,
    );
    this.name = "KeychainGuardError";
  }
}

export class KeychainGuard {
  private static violations: string[] = [];
  private static installed = false;
  private static logOffset = 0;

  /**
   * Why spawning `argv` would reach a real keychain, or `null` when it would not. A `security`
   * or `op` binary that resolves under the temp dir or `tests/fixtures/` is a test fake.
   */
  static classifySpawn(
    argv: readonly string[],
    options: SpawnOptions = {},
    repoRoot: string = resolve(import.meta.dir, ".."),
  ): string | null {
    const command = argv[0];
    if (command === undefined) return null;
    const name = basename(command);
    if (SHELLS.has(name)) {
      const flag = argv.findIndex((arg, i) => i > 0 && /^-\w*c$/.test(arg));
      const script = flag === -1 ? undefined : argv[flag + 1];
      return script !== undefined && SHELL_KEYCHAIN_COMMAND.test(script)
        ? `${name} -c runs a keychain CLI: ${script.slice(0, 80)}`
        : null;
    }
    if (!KEYCHAIN_BINARIES.has(name)) return null;
    if (
      name === "op" &&
      argv.length === 2 &&
      /^--?(?:version|help|v)$/.test(argv[1] ?? "")
    ) {
      return null;
    }
    const resolved = isAbsolute(command)
      ? command
      : Bun.which(command, {
          PATH: options.env?.["PATH"] ?? process.env["PATH"] ?? "",
          cwd: options.cwd ?? process.cwd(),
        });
    if (resolved !== null && KeychainGuard.isFakePath(resolved, repoRoot)) {
      return null;
    }
    return `spawn ${[name, ...argv.slice(1, 3)].join(" ")} (${resolved ?? "unresolved"})`;
  }

  static isFakePath(path: string, repoRoot: string): boolean {
    const temp = tmpdir();
    const roots = [temp, realpathSync(temp)].map((r) => resolve(r));
    roots.push(resolve(repoRoot, "tests/fixtures"));
    const abs = resolve(path);
    return roots.some((root) => abs.startsWith(`${root}/`));
  }

  /** Record, then throw: a caller that swallows the error is still reported by {@link drain}. */
  static deny(what: string): never {
    const detail = `${what}${KeychainGuard.callerFrames()}`;
    KeychainGuard.violations.push(detail);
    const log = process.env[KEYCHAIN_GUARD_LOG_ENV];
    if (log !== undefined && log !== "") {
      try {
        appendFileSync(
          log,
          `${JSON.stringify({ pid: process.pid, detail })}\n`,
        );
      } catch {
        // ignore: best-effort log append; the in-process violation record above still fails the test
      }
    }
    throw new KeychainGuardError(what);
  }

  /** The nearest repository frames that led to the attempt, so the report names the call site. */
  private static callerFrames(): string {
    const root = resolve(import.meta.dir, "..");
    const frames = (new Error().stack ?? "")
      .split("\n")
      .map((line) => /\(?((?:\/|[A-Z]:)[^()\s]+?):(\d+):\d+\)?\s*$/.exec(line))
      .filter((m): m is RegExpExecArray => m !== null)
      .map((m) => ({ file: m[1] ?? "", line: m[2] ?? "" }))
      .filter(
        ({ file }) =>
          file.startsWith(`${root}/`) &&
          !file.includes("/node_modules/") &&
          !file.endsWith("/lib/keychain_guard.ts"),
      )
      .slice(0, 3)
      .map(({ file, line }) => `${file.slice(root.length + 1)}:${line}`);
    return frames.length === 0 ? "" : ` via ${frames.join(" <- ")}`;
  }

  /** The running test file relative to the repository (`Bun.main` under `bun test`). */
  static currentTestFile(
    repoRoot: string = resolve(import.meta.dir, ".."),
  ): string {
    const main = resolve(Bun.main);
    return main.startsWith(`${repoRoot}/`)
      ? main.slice(repoRoot.length + 1)
      : main;
  }

  /** Whether the running test file is on the {@link KEYCHAIN_GUARD_BASELINE} and strict mode is off. */
  static baselined(): boolean {
    if (process.env[KEYCHAIN_GUARD_STRICT_ENV] === "1") return false;
    const file = KeychainGuard.currentTestFile();
    return KEYCHAIN_GUARD_BASELINE.some((entry) => entry.path === file);
  }

  /** Violations recorded in this process or a guarded child since the last drain. */
  static drain(): string[] {
    const out = KeychainGuard.violations;
    KeychainGuard.violations = [];
    const log = process.env[KEYCHAIN_GUARD_LOG_ENV];
    if (log === undefined || log === "") return out;
    let text: string;
    try {
      text = readFileSync(log, "utf8");
    } catch {
      // ignore: child violation log file is created lazily on the first child denial
      return out;
    }
    const fresh = text.slice(KeychainGuard.logOffset);
    KeychainGuard.logOffset = text.length;
    for (const line of fresh.split("\n")) {
      if (line === "") continue;
      const { pid, detail } = JSON.parse(line) as {
        pid: number;
        detail: string;
      };
      if (pid !== process.pid && !KeychainGuard.baselined()) {
        out.push(`child ${pid}: ${detail}`);
      }
    }
    return out;
  }

  /** A `Bun.secrets` stand-in that forwards only {@link KEYCHAIN_PROBE_SERVICE}. */
  static deniedSecrets(real: SecretsSurface): SecretsSurface {
    const gate = <K extends keyof SecretsSurface>(op: K): SecretsSurface[K] =>
      ((options: { service?: string; name?: string }, ...rest: unknown[]) => {
        if (options?.service === KEYCHAIN_PROBE_SERVICE) {
          return (real[op] as (...a: unknown[]) => unknown).call(
            real,
            options,
            ...rest,
          );
        }
        if (KeychainGuard.baselined()) {
          return Promise.resolve(
            op === "get" ? null : op === "delete" ? false : undefined,
          );
        }
        return KeychainGuard.deny(
          `Bun.secrets.${op}(${options?.service ?? "?"}/${options?.name ?? "?"})`,
        );
      }) as SecretsSurface[K];
    return Object.freeze({
      get: gate("get"),
      set: gate("set"),
      delete: gate("delete"),
    });
  }

  /**
   * Whether a child runs repository code under Bun and so should inherit the guard. `bun build`,
   * a nested `bun test` (which loads this preload from bunfig itself) and compiled executables
   * are left alone: they either never reach a keychain or assert on their own `BUN_OPTIONS`.
   */
  static runsRepoBun(argv: readonly string[], repoRoot: string): boolean {
    const command = argv[0];
    if (command === undefined) return false;
    const name = basename(command);
    if (/\.(?:[cm]?[jt]s|tsx)$/.test(name)) return true;
    if (
      isAbsolute(command) &&
      resolve(command).startsWith(`${resolve(repoRoot, "bin")}/`)
    ) {
      return true;
    }
    if (command !== process.execPath && !/^bun(?:-canary.*)?$/.test(name))
      return false;
    const sub = argv.slice(1).find((arg) => !arg.startsWith("-"));
    return sub === undefined || !BUN_SELF_CONTAINED_SUBCOMMANDS.has(sub);
  }

  /** Child env with the guard preload appended to `BUN_OPTIONS` and the violation log carried. */
  static childEnv(
    env: Record<string, string | undefined>,
    childPreload: string,
  ): Record<string, string | undefined> {
    const base = { ...env };
    const flag = `--preload=${childPreload}`;
    const current = base["BUN_OPTIONS"] ?? "";
    if (!current.includes(flag)) {
      base["BUN_OPTIONS"] = current === "" ? flag : `${current} ${flag}`;
    }
    const log = process.env[KEYCHAIN_GUARD_LOG_ENV];
    if (log !== undefined && base[KEYCHAIN_GUARD_LOG_ENV] === undefined) {
      base[KEYCHAIN_GUARD_LOG_ENV] = log;
    }
    return base;
  }

  /** Idempotent: replaces `Bun.secrets` and wraps `Bun.spawn` / `Bun.spawnSync` in this process. */
  static install(childPreload: string): void {
    if (KeychainGuard.installed) return;
    KeychainGuard.installed = true;
    const repoRoot = resolve(import.meta.dir, "..");
    // Bun.spawn without `env` uses the launch environment, not later process.env writes.
    const launchEnv: Record<string, string | undefined> = { ...process.env };
    Reflect.set(Bun, "secrets", KeychainGuard.deniedSecrets(Bun.secrets));
    for (const key of ["spawn", "spawnSync"] as const) {
      const original = Reflect.get(Bun, key) as (...args: unknown[]) => unknown;
      const guarded = (argv: string[], options: SpawnOptions): SpawnOptions => {
        const reason = KeychainGuard.classifySpawn(argv, options, repoRoot);
        if (reason !== null) KeychainGuard.deny(reason);
        if (!KeychainGuard.runsRepoBun(argv, repoRoot)) return options;
        return {
          ...options,
          env: KeychainGuard.childEnv(options.env ?? launchEnv, childPreload),
        };
      };
      Reflect.set(Bun, key, (first: unknown, second?: unknown) => {
        if (Array.isArray(first)) {
          return original(
            first,
            guarded(first as string[], (second ?? {}) as SpawnOptions),
          );
        }
        const options = (first ?? {}) as SpawnOptions & { cmd?: string[] };
        return original(guarded(options.cmd ?? [], options));
      });
    }
  }
}
