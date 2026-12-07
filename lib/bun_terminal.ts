/**
 * Bun.Terminal PTY helpers — spawn-scoped and reusable terminals.
 *
 * @see {@link BUN_TERMINAL_V14_BLOG_URL}
 * @see {@link BUN_TERMINAL_V14_BLOG_CAPABILITIES_URL} (write · resize · colored output · #25415 #29522)
 * @see {@link BUN_TERMINAL_DOCS}
 * @see tests/cli_terminal_automation.test.ts
 *
 * Security Audit (2026-11-09):
 * TerminalSession spaws subprocesses exclusively via array-form `Bun.spawn([...cmd], { terminal })`
 * calling direct execve syscalls. No shell wrappers (`sh -c` / `bash -c`) are invoked, rendering
 * shell metacharacter injections inert (regression guard: `tests/pty_injection.test.ts`).
 */

import { bunUrl, textFragment } from "./bun_urls.ts";
import { stripDisplayAnsi } from "./terminal_format.ts";
import {
  type Feature,
  type BuildTarget,
  BUILD_FEATURES,
} from "../types/features.ts";
import {
  createKillEscalation,
  type KillEscalation,
} from "./kill_escalation.ts";
import { createStateMachine, defineStateGraph } from "./state_machine.ts";

export const TERMINAL_SESSION_STATES = [
  "unstarted",
  "authorizing",
  "running",
  "stopping",
  "exited",
] as const;
export type TerminalSessionStateKind = (typeof TERMINAL_SESSION_STATES)[number];

export const TERMINAL_SESSION_GRAPH = defineStateGraph(
  "TerminalSession",
  TERMINAL_SESSION_STATES,
  {
    unstarted: ["authorizing", "running"],
    authorizing: ["unstarted", "running"],
    running: ["stopping", "exited"],
    stopping: ["stopping", "exited"],
    exited: [],
  },
);

export const BUN_TERMINAL_DOCS = bunUrl(
  "/docs/runtime/child-process#terminal-pty-support",
);

export const BUN_TERMINAL_WRITE_REF_URL = bunUrl(
  "/reference/bun/Terminal/write",
);

export const BUN_BUFFER_SOURCE_REF_URL = bunUrl("/reference/bun/BufferSource");

export const BUN_TERMINAL_V14_BLOG_URL = bunUrl("/blog/bun-v1.4#bun-terminal");

export const BUN_TERMINAL_V14_BLOG_SHIP_NOTE =
  "Bun.Terminal is a built-in pseudo-terminal, so you can drive bash, vim, or htop from JavaScript without node-pty. Pass terminal to Bun.spawn, write input, resize, and read the colored output. It works on Linux, macOS, and Windows." as const;

/** v1.4 blog capability line (#25415, #29522); {@link BUN_TERMINAL_V14_BLOG_CAPABILITIES_URL} links to it. */
export const BUN_TERMINAL_V14_BLOG_CAPABILITIES_SHIP_NOTE =
  "Pass terminal to Bun.spawn, write input, resize, and read the colored output. It works on Linux, macOS, and Windows. #25415 #29522" as const;

export const BUN_TERMINAL_V14_BLOG_CAPABILITIES_URL = bunUrl(
  `/blog/bun-v1.4#bun-terminal${textFragment({ start: BUN_TERMINAL_V14_BLOG_CAPABILITIES_SHIP_NOTE })}`,
);

/** Verbatim Bun v1.4 blog — {@link runBlogTerminalWriteHelloExample} implements the write line. */
export const BUN_TERMINAL_SPAWN_PTY_EXAMPLE =
  `const proc = Bun.spawn(["bash"], {
  terminal: {
    cols: 80,
    rows: 24,
    data(term, data) {
      process.stdout.write(data);
    },
  },
});

proc.terminal.write("echo Hello from PTY!\\n");` as const;

/** `proc.terminal.write(...)` payload from {@link BUN_TERMINAL_SPAWN_PTY_EXAMPLE}. */
export const BUN_TERMINAL_SPAWN_PTY_WRITE_PAYLOAD =
  "echo Hello from PTY!\n" as const;

type SpawnBaseOptions = Bun.SpawnOptions.BaseOptions<
  "ignore",
  "pipe",
  "inherit"
>;

export type TermiosFlags = Pick<
  Bun.Terminal,
  "inputFlags" | "outputFlags" | "localFlags" | "controlFlags"
>;

export type NativeSpawnPassThrough = Pick<
  SpawnBaseOptions,
  | "cwd"
  | "argv0"
  | "cgroup"
  | "ipc"
  | "serialization"
  | "killSignal"
  | "windowsHide"
  | "windowsVerbatimArguments"
  | "signal"
>;

/** Probe eager `new Bun.Terminal(...)` allocation synchronously (no child process spawned). */
export function canAllocatePty(): boolean {
  try {
    const probe = new Bun.Terminal({ cols: 80, rows: 24 });
    probe.close();
    return probe.closed;
  } catch {
    // ignore: PTY capability probe returns false when Bun.Terminal is unsupported
    return false;
  }
}

export interface SpawnInPtyOptions {
  readonly cwd?: SpawnBaseOptions["cwd"];
  readonly cols?: Bun.TerminalOptions["cols"];
  readonly rows?: Bun.TerminalOptions["rows"];
  /** Extra child environment; merged over Bun.env by TerminalSession. */
  readonly env?: SpawnBaseOptions["env"];
}

export interface PtyRunResult {
  readonly code: number;
  readonly out: string;
}

export interface SpawnInPtyUntilOptions extends SpawnInPtyOptions {
  /** Stop waiting after this many ms and SIGTERM the child (interactive TUIs). */
  readonly maxMs?: number;
  /** Resolve early when captured output matches (after ANSI strip). */
  readonly untilOutput?: RegExp;
}

/** PTY watch outcome — `killed` is meaningful only when `mode` is `watch`. */
export type PtyRunUntilResult = PtyRunResult & {
  readonly rawBytes: number;
} & (
    | { readonly mode: "simple"; readonly killed: false }
    | { readonly mode: "watch"; readonly killed: boolean }
  );

/** Accepted input data types for writing to a terminal (`string | BufferSource`). */
export type TerminalInputData = Parameters<Bun.Terminal["write"]>[0];

/**
 * Compute the exact byte count `Bun.Terminal.write(data)` will accept for any
 * `string | BufferSource` payload (UTF-8 byte length for strings, including
 * multi-byte code points and lone surrogates; `.byteLength` for views/buffers).
 */
export function terminalInputByteLength(data: TerminalInputData): number {
  return typeof data === "string"
    ? Buffer.byteLength(data, "utf8")
    : data.byteLength;
}

/** Narrow `proc.terminal` after `Bun.spawn({ terminal })` — boundary guard. */
export function requireSubprocessTerminal(proc: {
  readonly terminal?: unknown;
}): { write: (data: TerminalInputData) => number; close: () => void } {
  const terminal = proc.terminal;
  if (terminal === undefined || terminal === null) {
    throw new Error(
      "Subprocess has no terminal handle; pass terminal to Bun.spawn",
    );
  }
  return terminal as {
    write: (data: TerminalInputData) => number;
    close: () => void;
  };
}

/**
 * Strip CR and every ANSI sequence from PTY capture (assertions on plain text).
 *
 * `Bun.stripANSI` covers CSI beyond SGR (`\x1b[2K`) and OSC 8 hyperlinks, which the previous
 * `/\x1b\[[0-9;]*m/` regex left in the capture; CR is not an ANSI sequence, so it is removed
 * separately.
 */
export function stripPtyCapture(raw: string): string {
  return stripDisplayAnsi(raw).replace(/\r/g, "");
}

/** Runnable blog snippet — spawn bash PTY 80×24, write hello command, capture output. */
export async function runBlogTerminalWriteHelloExample(): Promise<PtyRunResult> {
  let raw = "";
  const proc = Bun.spawn(["bash"], {
    terminal: {
      cols: 80,
      rows: 24,
      data(_term, data) {
        raw += data;
      },
    },
  });
  const terminal = requireSubprocessTerminal(proc);
  terminal.write(BUN_TERMINAL_SPAWN_PTY_WRITE_PAYLOAD);
  // Blog leaves interactive bash at a prompt; tests send exit so proc.exited settles.
  terminal.write("exit\n");
  const code = await proc.exited;
  terminal.close();
  return { code, out: stripPtyCapture(raw) };
}

/** Run a command under a PTY; strip CR and ANSI escapes from captured output. */
export async function spawnInPty(
  cmd: readonly string[],
  options: SpawnInPtyOptions = {},
): Promise<PtyRunResult> {
  const run = await spawnInPtyUntil(cmd, options);
  return { code: run.code, out: run.out };
}

/**
 * PTY spawn for interactive programs — optional timeout/kill and early exit when output matches.
 */
export async function spawnInPtyUntil(
  cmd: readonly string[],
  options: SpawnInPtyUntilOptions = {},
): Promise<PtyRunUntilResult> {
  let raw = "";
  const defaultTerm =
    !Bun.env.TERM || Bun.env.TERM === "dumb" ? "xterm-256color" : Bun.env.TERM;
  const proc = Bun.spawn([...cmd], {
    cwd: options.cwd ?? process.cwd(),
    env: {
      ...Bun.env,
      TERM: defaultTerm,
      ...options.env,
    },
    terminal: {
      cols: options.cols ?? 120,
      rows: options.rows ?? 40,
      data(_terminal, data) {
        raw += data;
      },
    },
  });

  const maxMs = options.maxMs ?? 0;
  const needsWatch = maxMs > 0 || options.untilOutput !== undefined;
  let killed = false;

  if (needsWatch) {
    await Promise.race([
      proc.exited,
      new Promise<void>((resolve) => {
        const started = Date.now();
        const tick = (): void => {
          const plain = stripPtyCapture(raw);
          if (options.untilOutput?.test(plain)) {
            killed = true;
            proc.kill();
            resolve();
            return;
          }
          if (maxMs > 0 && Date.now() - started >= maxMs) {
            killed = true;
            proc.kill();
            resolve();
            return;
          }
          setTimeout(tick, 50);
        };
        tick();
      }),
    ]);
  }

  const code = await proc.exited;
  requireSubprocessTerminal(proc).close();
  const out = stripPtyCapture(raw);
  if (needsWatch) {
    return { code, out, rawBytes: raw.length, mode: "watch", killed };
  }
  return { code, out, rawBytes: raw.length, mode: "simple", killed: false };
}

/** Blog pattern: drive an shell with `terminal.write` lines (each should end with `\n`). */
export async function driveBashScript(
  lines: readonly string[],
  options?: SpawnInPtyOptions,
): Promise<PtyRunResult> {
  let raw = "";
  const proc = Bun.spawn(["bash"], {
    cwd: options?.cwd ?? process.cwd(),
    terminal: {
      cols: options?.cols ?? 80,
      rows: options?.rows ?? 24,
      data(_terminal, data) {
        raw += data;
      },
    },
  });
  const terminal = requireSubprocessTerminal(proc);
  for (const line of lines) {
    terminal.write(line.endsWith("\n") ? line : `${line}\n`);
  }
  const code = await proc.exited;
  terminal.close();
  return { code, out: stripPtyCapture(raw) };
}

export interface SpawnBunInPtyOptions extends SpawnInPtyOptions {
  readonly features?: readonly Feature[];
  readonly target?: BuildTarget;
}

/**
 * Spawns a Bun script inside a native Bun.Terminal PTY with type-safe compile-time feature flags.
 * Flags are placed before the script as `--feature=FLAG` to ensure safe CLI option parsing.
 */
export async function spawnBunInPty(
  scriptPath: string,
  scriptArgs: readonly string[] = [],
  options: SpawnBunInPtyOptions = {},
): Promise<PtyRunResult> {
  let resolvedFeatures: readonly Feature[] = [];
  if (options.target && Object.hasOwn(BUILD_FEATURES, options.target)) {
    resolvedFeatures = BUILD_FEATURES[options.target];
  } else if (options.features) {
    resolvedFeatures = options.features;
  }

  const featureArgs = resolvedFeatures.map((f) => `--feature=${f}`);
  const fullCmd = [process.execPath, ...featureArgs, scriptPath, ...scriptArgs];

  return await spawnInPty(fullCmd, options);
}

/** Thrown when a terminal session operation times out. */
export class TerminalTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TerminalTimeoutError";
  }
}

/** Thrown when a command is rejected by session authorization policy. */
export class TerminalUnauthorizedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TerminalUnauthorizedError";
  }
}

/** Audit event emitted by TerminalSession lifecycle transitions. */
export type TerminalAuditEvent =
  | {
      readonly type: "start";
      readonly cmd: readonly string[];
      readonly pid: number;
      readonly timestamp: number;
    }
  | {
      readonly type: "write";
      readonly bytes: number;
      readonly timestamp: number;
    }
  | {
      readonly type: "resize";
      readonly cols: number;
      readonly rows: number;
      readonly timestamp: number;
    }
  | {
      readonly type: "pty_close";
      readonly ptyCode: number;
      readonly signal: string | null;
      readonly timestamp: number;
    }
  | {
      readonly type: "exit";
      readonly exitCode: number;
      readonly durationMs: number;
      readonly timestamp: number;
    }
  | {
      readonly type: "stop";
      readonly signal: "SIGTERM" | "SIGKILL";
      readonly timestamp: number;
    }
  | {
      readonly type: "timeout";
      readonly timeoutMs: number;
      readonly timestamp: number;
    }
  | {
      readonly type: "kill_escalation";
      readonly graceMs: number;
      readonly timestamp: number;
    }
  | {
      readonly type: "output_limit";
      readonly maxOutputBytes: number;
      readonly timestamp: number;
    };

/** Options for configuring a TerminalSession instance. */
export interface TerminalSessionOptions extends NativeSpawnPassThrough {
  /** Initial columns (default: 80). */
  readonly cols?: Bun.TerminalOptions["cols"];
  /** Initial rows (default: 24). */
  readonly rows?: Bun.TerminalOptions["rows"];
  /** Terminal type name for PTY configuration (default: "xterm-256color"). */
  readonly name?: Bun.TerminalOptions["name"];
  /** Environment variables. TERM defaults to `name ?? "xterm-256color"`. */
  readonly env?: SpawnBaseOptions["env"];
  /** Overall session timeout in milliseconds (0 or undefined for no timeout). */
  readonly timeoutMs?: SpawnBaseOptions["timeout"];
  /**
   * Retain at most this many output bytes, keeping the tail (default unlimited).
   * Reading continues so the retained bytes are the END of the stream; the cap
   * bounds memory only. `timeoutMs` (with SIGTERM->SIGKILL escalation) bounds a
   * runaway producer's CPU.
   */
  readonly maxOutputBytes?: number;
  /** Grace between SIGTERM and SIGKILL in milliseconds (default 2000). */
  readonly killGraceMs?: number;
  /** Compile-time feature flags to forward when executing bun. */
  readonly features?: readonly Feature[];
  /** Compile-time build target to forward when executing bun. */
  readonly target?: BuildTarget;
  /** Callback fired on data received from PTY (multiplexed stdout and stderr). */
  readonly onData?: (chunk: string, rawBytes: Uint8Array) => void;
  /** Callback fired when the PTY write buffer finishes flushing. */
  readonly onDrain?: Bun.TerminalOptions["drain"];
  /** Callback fired when the PTY stream closes (ptyCode: 0 for EOF, 1 for error). */
  readonly onPtyClose?: (ptyCode: number, signal: string | null) => void;
  /** Authorization hook before process starts. Return false or throw to abort. */
  readonly authorize?: (cmd: readonly string[]) => boolean | Promise<boolean>;
  /** Audit log callback for session events. */
  readonly audit?: (event: TerminalAuditEvent) => void;
}

/**
 * TerminalSession provides an agent-friendly, interactive pseudo-terminal abstraction
 * with explicit lifecycle management: start, write, resize, stop, and async dispose.
 *
 * Distinctions preserved:
 * 1. Process vs PTY: `proc.exited` determines process completion; PTY `exit` callback
 *    only describes stream lifecycle (EOF vs error).
 * 2. Raw vs Text: stdout/stderr are combined in the raw PTY stream. Raw ANSI codes are
 *    preserved in `.raw` for terminal replay; `.text` strips escapes for assertions.
 * 3. Resource safety: implements `[Symbol.asyncDispose]` for seamless `await using`.
 */
type TerminalSessionSnapshot =
  | { readonly kind: "unstarted" }
  | { readonly kind: "authorizing" }
  | { readonly kind: "running" }
  | { readonly kind: "stopping" }
  | { readonly kind: "exited"; readonly exitCode: number };

export class TerminalSession implements AsyncDisposable {
  private readonly _machine = createStateMachine<TerminalSessionSnapshot>({
    graph: TERMINAL_SESSION_GRAPH,
    initial: { kind: "unstarted" },
  });
  private _proc: ReturnType<typeof Bun.spawn> | null = null;
  private _term: Bun.Terminal | null = null;
  private _raw: string = "";
  private readonly _retainedChunks: Uint8Array[] = [];
  private _retainedBytes = 0;
  private _totalOutputBytes = 0;
  private _truncated = false;
  private readonly _maxOutputBytes: number;
  private _killEscalation: KillEscalation | null = null;
  private readonly _decoder = new TextDecoder();
  private _decoderFlushed = false;
  private _exitCode: number | null = null;
  private _ptyExitCode: number | null = null;
  private _signalCode: Bun.Subprocess["signalCode"] = null;
  private _resourceUsage: Bun.ResourceUsage | undefined = undefined;
  private _spawnError: Error | undefined = undefined;
  private _termiosBeforeClose: TermiosFlags | null = null;
  private _startedAt: number = 0;
  private _exitedAt: number = 0;
  private _cmd: readonly string[] = [];
  private readonly _auditEvents: TerminalAuditEvent[] = [];
  private _timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly _listeners: Array<(chunk: string) => void> = [];
  private _ptyClosedPromise: Promise<void> | null = null;
  private _resolvePtyClosed: (() => void) | null = null;

  constructor(private readonly _options: TerminalSessionOptions = {}) {
    const cap = _options.maxOutputBytes ?? Number.POSITIVE_INFINITY;
    if (
      cap !== Number.POSITIVE_INFINITY &&
      (!Number.isFinite(cap) || cap <= 0)
    ) {
      throw new RangeError(
        `ERR_PTY_OUTPUT_LIMIT_INVALID: expected a positive finite byte count, got ${String(cap)}`,
      );
    }
    this._maxOutputBytes = cap;
  }

  /** Static factory to create and start a terminal session in one step. */
  static async start(
    cmd: readonly string[],
    options: TerminalSessionOptions = {},
  ): Promise<TerminalSession> {
    const session = new TerminalSession(options);
    await session.start(cmd);
    return session;
  }

  /**
   * Static factory to spawn a Bun script in a PTY with type-safe compile-time feature flags.
   */
  static async startBun(
    scriptPath: string,
    scriptArgs: readonly string[] = [],
    options: TerminalSessionOptions = {},
  ): Promise<TerminalSession> {
    let resolvedFeatures: readonly Feature[] = [];
    if (options.target && Object.hasOwn(BUILD_FEATURES, options.target)) {
      resolvedFeatures = BUILD_FEATURES[options.target];
    } else if (options.features) {
      resolvedFeatures = options.features;
    }
    const featureArgs = resolvedFeatures.map((f) => `--feature=${f}`);
    const fullCmd = [
      process.execPath,
      ...featureArgs,
      scriptPath,
      ...scriptArgs,
    ];
    return await TerminalSession.start(fullCmd, options);
  }

  /** Starts the subprocess attached to the PTY. */
  async start(cmd: readonly string[]): Promise<void> {
    const readState = (): TerminalSessionStateKind => this._machine.kind;
    if (readState() !== "unstarted") {
      throw new Error("TerminalSession is already started");
    }

    if (this._options.authorize) {
      this._machine.transition({ kind: "authorizing" }, "authorize_start");
      let allowed = false;
      try {
        allowed = await this._options.authorize(cmd);
      } catch (error) {
        if (readState() === "authorizing") {
          this._machine.transition({ kind: "unstarted" }, "authorize_error");
        }
        throw error;
      }
      if (!allowed) {
        if (readState() === "authorizing") {
          this._machine.transition({ kind: "unstarted" }, "authorize_denied");
        }
        throw new TerminalUnauthorizedError(
          `Command execution rejected by authorization policy: ${cmd.join(" ")}`,
        );
      }
    }

    this._cmd = [...cmd];
    this._startedAt = Date.now();
    this._ptyClosedPromise = new Promise<void>((resolve) => {
      this._resolvePtyClosed = resolve;
    });

    const terminalName = this._options.name ?? "xterm-256color";
    const terminalOptions: Bun.TerminalOptions = {
      cols: this._options.cols ?? 80,
      rows: this._options.rows ?? 24,
      name: terminalName,
      data: (_terminal, chunk) => {
        const bytes =
          chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
        this._totalOutputBytes += bytes.byteLength;
        const text = this._decoder.decode(bytes, { stream: true });
        this._options.onData?.(text, bytes);
        for (const listener of this._listeners) {
          listener(text);
        }

        if (this._maxOutputBytes === Number.POSITIVE_INFINITY) {
          this._raw += text;
          return;
        }
        // Keep a byte-accurate tail: the ring must never exceed the cap.
        // Reading continues after the cap so the retained bytes are the stream's end.
        this._retainedChunks.push(bytes.slice());
        this._retainedBytes += bytes.byteLength;
        while (this._retainedBytes > this._maxOutputBytes) {
          const first = this._retainedChunks[0];
          if (first === undefined) break;
          const excess = this._retainedBytes - this._maxOutputBytes;
          if (first.byteLength <= excess) {
            this._retainedChunks.shift();
            this._retainedBytes -= first.byteLength;
          } else {
            this._retainedChunks[0] = first.subarray(excess);
            this._retainedBytes -= excess;
          }
        }

        if (!this._truncated && this._totalOutputBytes > this._maxOutputBytes) {
          this._truncated = true;
          this._emitAudit({
            type: "output_limit",
            maxOutputBytes: this._maxOutputBytes,
            timestamp: Date.now(),
          });
        }
      },
      exit: (_terminal, ptyCode, signal) => {
        this._ptyExitCode = ptyCode;
        this._flushDecoderOnce();
        this._resolvePtyClosed?.();
        this._options.onPtyClose?.(ptyCode, signal);
        this._emitAudit({
          type: "pty_close",
          ptyCode,
          signal,
          timestamp: Date.now(),
        });
      },
    };
    if (this._options.onDrain !== undefined) {
      terminalOptions.drain = this._options.onDrain;
    }
    const term = new Bun.Terminal(terminalOptions);

    const env = {
      ...Bun.env,
      TERM: terminalName,
      ...this._options.env,
    };

    const spawnOptions: Bun.SpawnOptions.SpawnOptions<
      "ignore",
      "pipe",
      "inherit"
    > = {
      cwd: this._options.cwd ?? process.cwd(),
      env,
      killSignal: this._options.killSignal ?? "SIGTERM",
      terminal: term,
      onExit: (_subproc, _code, _sig, err) => {
        if (err) {
          this._spawnError =
            err instanceof Error ? err : new Error(String(err));
        }
      },
    };
    if (this._options.argv0 !== undefined) {
      spawnOptions.argv0 = this._options.argv0;
    }
    if (this._options.cgroup !== undefined) {
      spawnOptions.cgroup = this._options.cgroup;
    }
    if (this._options.ipc !== undefined) {
      spawnOptions.ipc = this._options.ipc;
    }
    if (this._options.serialization !== undefined) {
      spawnOptions.serialization = this._options.serialization;
    }
    if (this._options.windowsHide !== undefined) {
      spawnOptions.windowsHide = this._options.windowsHide;
    }
    if (this._options.windowsVerbatimArguments !== undefined) {
      spawnOptions.windowsVerbatimArguments =
        this._options.windowsVerbatimArguments;
    }
    if (this._options.signal !== undefined) {
      spawnOptions.signal = this._options.signal;
    }
    if (this._options.timeoutMs && this._options.timeoutMs > 0) {
      spawnOptions.timeout = this._options.timeoutMs;
    }

    let proc: ReturnType<typeof Bun.spawn>;
    try {
      proc = Bun.spawn([...cmd], spawnOptions);
    } catch (error) {
      try {
        term.close();
      } catch {
        // ignore: terminal handle may already be closed during cleanup
      }
      if (readState() === "authorizing") {
        this._machine.transition({ kind: "unstarted" }, "spawn_failed");
      }
      throw error;
    }

    this._proc = proc;
    this._term = term;
    this._machine.transition({ kind: "running" }, "spawned");
    this._killEscalation = createKillEscalation(proc, {
      graceMs: this._options.killGraceMs ?? 2_000,
      onEscalate: (graceMs) => {
        this._emitAudit({
          type: "kill_escalation",
          graceMs,
          timestamp: Date.now(),
        });
      },
    });

    this._emitAudit({
      type: "start",
      cmd: this._cmd,
      pid: proc.pid,
      timestamp: this._startedAt,
    });

    void proc.exited.then((code) => {
      this._killEscalation?.markExited();
      this._cleanupTimeout();
      this._exitCode = code;
      this._signalCode = proc.signalCode;
      this._resourceUsage = proc.resourceUsage();
      this._exitedAt = Date.now();
      if (this._ptyExitCode !== null) {
        this._flushDecoderOnce();
      }
      if (this._machine.kind !== "exited") {
        this._machine.transition(
          { kind: "exited", exitCode: code },
          "proc_exited",
        );
      }
      this._emitAudit({
        type: "exit",
        exitCode: code,
        durationMs: this._exitedAt - this._startedAt,
        timestamp: this._exitedAt,
      });
    });

    if (this._options.timeoutMs && this._options.timeoutMs > 0) {
      this._timeoutTimer = setTimeout(() => {
        if (this.active) {
          this._emitAudit({
            type: "timeout",
            timeoutMs: this._options.timeoutMs!,
            timestamp: Date.now(),
          });
          if (this._machine.kind === "running") {
            this._machine.transition({ kind: "stopping" }, "timeout");
          }
          this._killEscalation?.terminate();
        }
      }, this._options.timeoutMs);
    }
  }

  /** Write input string or buffer to the terminal. */
  write(data: TerminalInputData): number {
    if (!this._term || this._term.closed) {
      throw new Error("Cannot write to closed terminal session");
    }
    const bytes = this._term.write(data);
    this._emitAudit({
      type: "write",
      bytes,
      timestamp: Date.now(),
    });
    return bytes;
  }

  /** Write a line of input ending with a newline. */
  writeLine(line: string = ""): number {
    return this.write(`${line}\n`);
  }

  /** Resize the pseudo-terminal window dimensions. */
  resize(cols: number, rows: number): void {
    if (!this._term || this._term.closed) {
      throw new Error("Cannot resize closed terminal session");
    }
    this._term.resize(cols, rows);
    this._emitAudit({
      type: "resize",
      cols,
      rows,
      timestamp: Date.now(),
    });
  }

  /**
   * Wait for process exit, optionally enforcing a maximum duration.
   * Returns child process exit code (from proc.exited).
   */
  async wait(timeoutMs?: number): Promise<number> {
    if (!this._proc) {
      throw new Error("TerminalSession has not been started");
    }
    const effectiveTimeout = timeoutMs ?? this._options.timeoutMs;
    const drainPty = async (): Promise<void> => {
      if (!this._ptyClosedPromise) return;
      await Promise.race([this._ptyClosedPromise, Bun.sleep(25)]);
      this._flushDecoderOnce();
    };

    if (!effectiveTimeout || effectiveTimeout <= 0) {
      const code = await this._proc.exited;
      await drainPty();
      return code;
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        if (this._machine.kind === "running") {
          this._machine.transition({ kind: "stopping" }, "wait_timeout");
        }
        this._killEscalation?.terminate();
        reject(
          new TerminalTimeoutError(
            `Terminal session timed out after ${effectiveTimeout}ms waiting for process exit`,
          ),
        );
      }, effectiveTimeout);
    });

    try {
      const code = await Promise.race([this._proc.exited, timeoutPromise]);
      await drainPty();
      return code;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Wait until accumulated terminal output matches a regex or substring.
   * Useful for step-by-step TUI and interactive CLI orchestration.
   */
  async waitForOutput(
    pattern: RegExp | string,
    timeoutMs: number = 5000,
  ): Promise<string> {
    const matcher =
      typeof pattern === "string"
        ? (str: string) => str.includes(pattern)
        : (str: string) => pattern.test(str);

    if (matcher(this.text) || matcher(this.raw)) {
      return this.text;
    }

    if (!this.active) {
      throw new Error(
        `Process already exited (code ${this._exitCode}) without matching expected output`,
      );
    }

    return await new Promise<string>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      let onDataListener: ((chunk: string) => void) | null = null;

      const cleanup = (): void => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (onDataListener) {
          const idx = this._listeners.indexOf(onDataListener);
          if (idx !== -1) this._listeners.splice(idx, 1);
          onDataListener = null;
        }
      };

      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          cleanup();
          reject(
            new TerminalTimeoutError(
              `Timed out after ${timeoutMs}ms waiting for terminal output matching: ${pattern}`,
            ),
          );
        }, timeoutMs);
      }

      onDataListener = (_chunk: string) => {
        if (matcher(this.text) || matcher(this.raw)) {
          cleanup();
          resolve(this.text);
        } else if (!this.active) {
          cleanup();
          reject(
            new Error(
              `Process exited (code ${this._exitCode}) without matching expected output`,
            ),
          );
        }
      };

      this._listeners.push(onDataListener);

      if (this._proc) {
        void this._proc.exited.then(() => {
          if (!matcher(this.text) && !matcher(this.raw)) {
            cleanup();
            reject(
              new Error(
                `Process exited (code ${this._exitCode}) without matching expected output`,
              ),
            );
          }
        });
      }
    });
  }

  /** Send a termination signal to the subprocess. */
  stop(signal: "SIGTERM" | "SIGKILL" = "SIGTERM"): void {
    if (this._proc && this.active) {
      if (
        this._machine.kind === "running" ||
        this._machine.kind === "stopping"
      ) {
        this._machine.transition({ kind: "stopping" }, "stop");
      }
      this._emitAudit({
        type: "stop",
        signal,
        timestamp: Date.now(),
      });
      this._proc.kill(signal);
    }
  }

  /** Snapshot termios flags while the PTY fd is still open, then close the PTY. */
  close(): void {
    this._cleanupTimeout();
    if (this._term && !this._term.closed) {
      this._termiosBeforeClose = {
        inputFlags: this._term.inputFlags,
        outputFlags: this._term.outputFlags,
        localFlags: this._term.localFlags,
        controlFlags: this._term.controlFlags,
      };
      this._term.close();
    }
  }

  /** Synchronous dispose helper. */
  dispose(): void {
    if (this.active) {
      this.stop("SIGTERM");
    }
    this.close();
  }

  /** Async dispose for `await using session = await TerminalSession.start(...)`. */
  async [Symbol.asyncDispose](): Promise<void> {
    if (this.active && this._proc) {
      this.stop("SIGTERM");
      try {
        await Promise.race([this._proc.exited, Bun.sleep(300)]);
        if (this.active && this._proc) {
          this.stop("SIGKILL");
          await Promise.race([this._proc.exited, Bun.sleep(200)]);
        }
      } catch {
        // ignore: best-effort subprocess termination cleanup ignores exit race
      }
    }
    this.close();
  }

  /** Explicit lifecycle phase (`unstarted | authorizing | running | stopping | exited`). */
  get state(): TerminalSessionStateKind {
    return this._machine.kind;
  }

  /** Combined raw ANSI output (stdout + stderr multiplexed) preserved for accurate terminal replay. */
  get raw(): string {
    if (this._maxOutputBytes === Number.POSITIVE_INFINITY) return this._raw;
    return Buffer.concat(this._retainedChunks, this._retainedBytes).toString(
      "utf8",
    );
  }

  /** Plain text output with ANSI escapes and CRs stripped for assertions and log ingestion. */
  get text(): string {
    return stripPtyCapture(this.raw);
  }

  /** Retained output bytes: the byte-accurate length of `.raw` under a cap. */
  get rawBytes(): number {
    return this._maxOutputBytes === Number.POSITIVE_INFINITY
      ? Buffer.byteLength(this._raw, "utf8")
      : this._retainedBytes;
  }

  /** True when the output cap was hit and the tail was retained. */
  get truncated(): boolean {
    return this._truncated;
  }

  /** Total bytes produced by the child (before any cap), byte-accurate. */
  get totalOutputBytes(): number {
    return this._totalOutputBytes;
  }

  /** Subprocess exit code from `proc.exited`, or null if still running. */
  get exitCode(): number | null {
    return this._exitCode;
  }

  /** PTY lifecycle exit code (0 for clean EOF, 1 for read error), NOT the subprocess exit code. */
  get ptyExitCode(): number | null {
    return this._ptyExitCode;
  }

  /** Signal that terminated the subprocess (`NodeJS.Signals | number | null`). */
  get signalCode(): Bun.Subprocess["signalCode"] {
    return this._signalCode;
  }

  /** Kernel resource usage captured on subprocess exit (`cpuTime` fields are `bigint`). */
  get resourceUsage(): Bun.ResourceUsage | undefined {
    return this._resourceUsage;
  }

  /** Async OS/spawn error reported via `Bun.spawn({ onExit })`, if any. */
  get spawnError(): Error | undefined {
    return this._spawnError;
  }

  /** Termios bitmasks live from the open PTY, or the pre-close snapshot once closed. */
  get termios(): TermiosFlags | null {
    if (this._term && !this._term.closed) {
      return {
        inputFlags: this._term.inputFlags,
        outputFlags: this._term.outputFlags,
        localFlags: this._term.localFlags,
        controlFlags: this._term.controlFlags,
      };
    }
    return this._termiosBeforeClose;
  }

  /** Whether the subprocess is currently running. */
  get active(): boolean {
    return (
      this._machine.kind === "running" || this._machine.kind === "stopping"
    );
  }

  /** Process ID of the spawned child process. */
  get pid(): number | undefined {
    return this._proc?.pid;
  }

  /** Duration of execution in milliseconds. */
  get durationMs(): number {
    if (this._startedAt === 0) return 0;
    if (this._exitedAt > 0) return this._exitedAt - this._startedAt;
    return Date.now() - this._startedAt;
  }

  /** Underlying Bun.Terminal handle. */
  get terminal(): Bun.Terminal | null {
    return this._term;
  }

  /** Underlying Bun Subprocess handle. */
  get subprocess(): ReturnType<typeof Bun.spawn> | null {
    return this._proc;
  }

  /** Readonly log of all recorded audit events for this session. */
  get auditEvents(): readonly TerminalAuditEvent[] {
    return this._auditEvents;
  }

  private _flushDecoderOnce(): void {
    if (this._decoderFlushed) return;
    this._decoderFlushed = true;
    const final = this._decoder.decode();
    if (final && this._maxOutputBytes === Number.POSITIVE_INFINITY) {
      this._raw += final;
    }
  }

  private _cleanupTimeout(): void {
    if (this._timeoutTimer) {
      clearTimeout(this._timeoutTimer);
      this._timeoutTimer = null;
    }
  }

  private _emitAudit(event: TerminalAuditEvent): void {
    this._auditEvents.push(event);
    this._options.audit?.(event);
  }
}
