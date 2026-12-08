import { describe, expect, test } from "bun:test";
import type { WagerSoAMetrics } from "../lib/bridge_3c_reader.ts";
import {
  CodeModeRunner,
  createSportsdeskCodeModeRunner,
} from "../lib/code_mode.ts";
import { executeProfileCodeMode } from "../lib/code_mode_profile.ts";

describe("CodeModeRunner", () => {
  test("executes multiple tools with in-memory filtering and token reduction telemetry", async () => {
    const runner = new CodeModeRunner();

    runner.registerTool({
      name: "fetchUsers",
      description: "Fetches user records",
      handler: () => [
        { id: 1, name: "Alice", active: true, balance: 5000 },
        { id: 2, name: "Bob", active: false, balance: 100 },
        { id: 3, name: "Charlie", active: true, balance: 9500 },
      ],
    });

    runner.registerTool({
      name: "getExchangeRate",
      description: "Fetches current USD conversion rate",
      handler: () => ({ rate: 1.25 }),
    });

    const script = `
      interface User { id: number; name: string; active: boolean; balance: number; }
      const users: User[] = await tools.fetchUsers();
      const { rate } = await tools.getExchangeRate();

      const highValueActive = users
        .filter((u: User) => u.active && u.balance > 1000)
        .map((u: User) => ({ name: u.name, eur: u.balance * rate }));

      return highValueActive;
    `;

    const result = await runner.execute(script);

    expect(result.success).toBe(true);
    expect(result.result).toEqual([
      { name: "Alice", eur: 6250 },
      { name: "Charlie", eur: 11875 },
    ]);
    expect(result.telemetry.totalToolCalls).toBe(2);
    expect(result.telemetry.rawToolBytes).toBeGreaterThan(0);
    expect(result.telemetry.outputBytes).toBeGreaterThan(0);
    expect(result.telemetry.tokenSavingsRatio).toBeGreaterThan(1);
  });

  test("captures console logs without polluting stdout", async () => {
    const runner = new CodeModeRunner();
    runner.registerTool({
      name: "ping",
      description: "Ping tool",
      handler: () => "pong",
    });

    const script = `
      console.log("Starting execution...");
      const res = await tools.ping();
      console.log("Ping response:", res);
      return res;
    `;

    const result = await runner.execute(script);
    expect(result.success).toBe(true);
    expect(result.result).toBe("pong");
    expect(result.logs.length).toBe(2);
    expect(result.logs[0]).toBe("Starting execution...");
    expect(result.logs[1]).toBe("Ping response: pong");
  });

  test("enforces execution timeout guard", async () => {
    const runner = new CodeModeRunner();
    runner.registerTool({
      name: "hang",
      description: "Simulates hung tool",
      handler: () => new Promise((resolve) => setTimeout(resolve, 500)),
    });

    const script = `
      await tools.hang();
      return "done";
    `;

    const result = await runner.execute(script, { timeoutMs: 50 });
    expect(result.success).toBe(false);
    expect(result.error?.message).toContain("ERR_CODE_MODE_TIMEOUT");
  });

  test("guards against runaway tool call loops via maxToolCalls", async () => {
    const runner = new CodeModeRunner();
    let count = 0;
    runner.registerTool({
      name: "tick",
      description: "Increment counter",
      handler: () => ++count,
    });

    const script = `
      while (true) {
        await tools.tick();
      }
    `;

    const result = await runner.execute(script, { maxToolCalls: 5 });
    expect(result.success).toBe(false);
    expect(result.error?.message).toContain("ERR_CODE_MODE_MAX_CALLS_EXCEEDED");
    expect(result.telemetry.totalToolCalls).toBe(5);
  });

  test("generates ambient TypeScript definitions (.d.ts) for prompt injection", () => {
    const runner = new CodeModeRunner();
    runner.registerTool({
      name: "queryPositions",
      description: "Queries open trading desk positions",
      handler: () => [],
    });

    const dts = runner.generateTypeDeclarations();
    expect(dts).toContain("declare namespace tools {");
    expect(dts).toContain(
      "queryPositions(args?: Record<string, unknown>): Promise<any>;",
    );
  });

  test("query_profiles + get_profile in one guest cell (sentinels opt-in)", async () => {
    const script = `
      const def = await tools.query_profiles({ field: "clv", limit: 20 });
      const all = await tools.query_profiles({
        field: "clv",
        limit: 20,
        includeSentinels: true,
      });
      const sentinelIds = all.rows.filter((r) => r.sentinel).map((r) => r.id);
      const firstId = def.rows[0].id;
      const profile = await tools.get_profile({ id: firstId });
      return {
        defaultCount: def.rows.length,
        withSentinels: all.rows.length,
        sentinelCount: sentinelIds.length,
        profileFound: typeof profile.vol === "number",
        sentinelSuperset: all.rows.length >= def.rows.length,
      };
    `;
    const result = await executeProfileCodeMode(script, "guest");
    expect(result).toMatchObject({
      profileFound: true,
      sentinelSuperset: true,
    });
    expect((result as { sentinelCount: number }).sentinelCount).toBeGreaterThan(
      0,
    );
  });

  test("desk host runner does not register profile tools", () => {
    const runner = createSportsdeskCodeModeRunner();
    const names = new Set(runner.listTools().map((t) => t.name));
    expect(names.has("query_profiles")).toBe(false);
    expect(names.has("get_profile")).toBe(false);
    expect(names.has("get_profile_summary")).toBe(false);
  });

  test("executes pre-wired sportsdesk toolset", async () => {
    const runner = createSportsdeskCodeModeRunner();
    const script = `
      const prov = await tools.get_channel_provenance({ channel: 'GSLIVE' });
      const channels = prov.structuredContent.channels;
      return channels.find(c => c.channelCode === 'GSLIVE')?.operationalRole;
    `;

    const result = await runner.execute(script);
    expect(result.success).toBe(true);
    expect(result.result).toBe("Whale Sizing Anomaly & In-Play Live Move");
  });

  test("isolates guest scripts from Bun/process/fetch/fs/env and redacts console logs", async () => {
    const runner = new CodeModeRunner();
    const script = `
      console.log("Bearer secret-console-token-77777 at /home/ci/private.env");
      return {
        bun: typeof globalThis.Bun,
        process: typeof globalThis.process,
        fetch: typeof globalThis.fetch,
        require: typeof globalThis.require,
        fs: typeof globalThis.fs,
        env: typeof globalThis.env,
      };
    `;
    const result = await runner.execute<Record<string, string>>(script);
    expect(result.success).toBe(true);
    expect(result.result).toEqual({
      bun: "undefined",
      process: "undefined",
      fetch: "undefined",
      require: "undefined",
      fs: "undefined",
      env: "undefined",
    });
    expect(result.logs[0]).not.toContain("secret-console-token-77777");
    expect(result.logs[0]).not.toContain("/home/ci/private.env");
    expect(result.logs[0]).toContain("Bearer [REDACTED]");
    expect(result.logs[0]).toContain("[REDACTED_PATH]");
  });

  test("executes namespaced mcp.<server>.<tool> calls and fails closed on unknown tools", async () => {
    const runner = new CodeModeRunner();
    runner.registerMcpServer("desk", [
      {
        name: "echo",
        description: "Echo input message",
        handler: (args) => ({ echoed: args.msg }),
      },
    ]);

    const ok = await runner.execute(
      `return await mcp.desk.echo({ msg: "hello" });`,
    );
    expect(ok.success).toBe(true);
    expect(ok.result).toEqual({ echoed: "hello" });
    expect(ok.telemetry.totalToolCalls).toBe(1);
    expect(ok.telemetry.toolCalls[0]?.tool).toBe("mcp.desk.echo");

    const missing = await runner.execute(`return await mcp.desk.nope({});`);
    expect(missing.success).toBe(false);
    expect(missing.error?.message).toContain("ERR_CODE_MODE_TOOL_NOT_FOUND");
  });

  test("supports AbortSignal cancellation and enforces maxOutputBytes", async () => {
    const runner = new CodeModeRunner();
    runner.registerTool({
      name: "ping",
      description: "Ping",
      handler: () => ({ ok: true }),
    });

    const controller = new AbortController();
    controller.abort("cancelled by operator");
    const aborted = await runner.execute(`return await tools.ping();`, {
      signal: controller.signal,
    });
    expect(aborted.success).toBe(false);
    expect(aborted.error?.code).toBe("ERR_CODE_MODE_ABORTED");

    const oversized = await runner.execute(
      `return { payload: "z".repeat(1024) };`,
      { maxOutputBytes: 128 },
    );
    expect(oversized.success).toBe(false);
    expect(oversized.error?.code).toBe("ERR_CODE_MODE_OUTPUT_TOO_LARGE");
  });

  test("read_json_file host binding reads allowlisted JSON and blocks path escape", async () => {
    const runner = createSportsdeskCodeModeRunner();
    const ok = await runner.execute<{ schemaVersion: number }>(`
      const idx = await tools.read_json_file({ path: "docs/agent-index.json" });
      return { schemaVersion: idx.schemaVersion };
    `);
    expect(ok.success).toBe(true);
    expect(ok.result?.schemaVersion).toBe(1);

    const blocked = await runner.execute(`
      return await tools.read_json_file({ path: "../package.json" });
    `);
    expect(blocked.success).toBe(false);
    expect(blocked.error?.message).toContain("ERR_CODE_MODE_PATH_FORBIDDEN");
  });

  test("handles transpile errors, perCallTimeoutMs, console levels, read-only namespaces, and compute_wager_metrics", async () => {
    const runner = new CodeModeRunner();
    runner.registerTool({
      name: "slow_call",
      description: "Hangs past per-call timeout",
      handler: () => new Promise(() => {}),
    });

    const syntaxErr = await runner.execute(`const broken = (((;`);
    expect(syntaxErr.success).toBe(false);
    expect(syntaxErr.error?.code).toBe("ERR_CODE_MODE_TRANSPILE");

    const perCallTimedOut = await runner.execute(
      `return await tools.slow_call();`,
      { timeoutMs: 2_000, perCallTimeoutMs: 40 },
    );
    expect(perCallTimedOut.success).toBe(false);
    expect(perCallTimedOut.error?.code).toBe("ERR_CODE_MODE_TIMEOUT");

    const consoleAndFreeze = await runner.execute<{
      unknownMcp: string;
      toolsFrozen: boolean;
      mcpFrozen: boolean;
    }>(`
      console.info("info msg");
      console.warn("warn Bearer secret-warn-token-11111");
      console.error("err /Users/operator/secret.key");
      let toolsFrozen = false;
      try { tools.injected = () => {}; } catch (_e) { toolsFrozen = true; }
      let mcpFrozen = false;
      try { mcp.injected = {}; } catch (_e) { mcpFrozen = true; }
      return { unknownMcp: typeof mcp.nonexistent, toolsFrozen, mcpFrozen };
    `);
    expect(consoleAndFreeze.success).toBe(true);
    expect(consoleAndFreeze.result).toEqual({
      unknownMcp: "undefined",
      toolsFrozen: true,
      mcpFrozen: true,
    });
    expect(consoleAndFreeze.logs[0]).toBe("info msg");
    expect(consoleAndFreeze.logs[1]).toContain("[WARN]");
    expect(consoleAndFreeze.logs[1]).toContain("Bearer [REDACTED]");
    expect(consoleAndFreeze.logs[2]).toContain("[ERROR]");
    expect(consoleAndFreeze.logs[2]).toContain("[REDACTED_PATH]");

    const desk = createSportsdeskCodeModeRunner();
    const metrics = await desk.execute<WagerSoAMetrics>(`
      return await tools.compute_wager_metrics({
        spreads: [-3, 7],
        totals: [45, 52],
        odds: [-110, -105],
      });
    `);
    expect(metrics.success).toBe(true);
    expect(metrics.result?.rowCount).toBe(2);
    expect(metrics.result?.minSpread).toBe(-3);
    expect(metrics.result?.maxSpread).toBe(7);
    expect(metrics.result?.avgSpread).toBe(2);
  });
});
