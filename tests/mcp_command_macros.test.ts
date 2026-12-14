import { describe, expect, test } from "bun:test";
import {
  CODEMODE_RUNTIME_NOTE,
  CodemodeMacroSandbox,
  CodemodeSandboxError,
} from "../lib/codemode_macro_sandbox.ts";
import {
  CODEMODE_MACRO_TOOL_ALLOWLIST,
  MCP_COMMAND_MACROS_SCHEMA_VERSION,
  MCP_COMMAND_MACRO_NAMES,
  McpCommandMacroError,
  McpCommandMacroRegistry,
} from "../lib/mcp_command_macros.ts";
import { runDeskMacroTool } from "../scripts/mcp_desk_server.ts";

describe("CodemodeMacroSandbox", () => {
  test("generates typed @cloudflare/codemode-style TypeScript declarations from JSON Schema", () => {
    const types = CodemodeMacroSandbox.generateTypeDeclarations({
      sportsdesk_search: {
        description: "Search docs/agent-index.json",
        parameters: {
          properties: {
            kinds: {
              type: "array",
              items: { type: "string", enum: ["skill", "runbook"] },
            },
            limit: { type: "integer" },
            query: { type: "string" },
          },
          required: ["query"],
          additionalProperties: false,
        },
      },
      sportsdesk_status: {
        description: "Read-only checkout status",
        parameters: {
          properties: {
            service: { type: "boolean" },
          },
          additionalProperties: false,
        },
      },
    });

    expect(types).toContain("declare const codemode: {");
    expect(types).toContain("readonly sportsdesk_search: (args: {");
    expect(types).toContain(
      'readonly kinds?: readonly ("skill" | "runbook")[]',
    );
    expect(types).toContain("readonly limit?: number");
    expect(types).toContain("readonly query: string");
    expect(types).toContain("readonly sportsdesk_status: (args?: {");
    expect(types).toContain("readonly service?: boolean");
  }, 30_000);

  test("executes async tool compositions, freezes codemode/input, and redacts console logs", async () => {
    const calls: Array<{
      tool: string;
      args: Readonly<Record<string, unknown>>;
    }> = [];
    const execution = await CodemodeMacroSandbox.execute(
      `
          console.log("Bearer secret-log-token-12345 at /home/ci/private.log");
          const first = await codemode.step_one({ query: input.query });
          const second = await codemode.step_two({ id: first.id });
          let mutateBlocked = false;
          try {
            codemode.step_one = () => {};
          } catch (_err) {
            mutateBlocked = true;
          }
          return { first, second, mutateBlocked };
        `,
      {
        step_one: async (args) => {
          calls.push({ tool: "step_one", args });
          return { id: `res:${String(args.query)}` };
        },
        step_two: async (args) => {
          calls.push({ tool: "step_two", args });
          return { fetched: args.id, ok: true };
        },
      },
      {
        input: { query: "weblog" },
        maxToolCalls: 4,
        timeoutMs: 3_000,
        perCallTimeoutMs: 1_500,
      },
    );

    expect(calls).toEqual([
      { tool: "step_one", args: { query: "weblog" } },
      { tool: "step_two", args: { id: "res:weblog" } },
    ]);
    expect(execution.toolCalls).toBe(2);
    expect(execution.outputBytes).toBeGreaterThan(0);
    expect(execution.result).toEqual({
      first: { id: "res:weblog" },
      second: { fetched: "res:weblog", ok: true },
      mutateBlocked: true,
    });
    expect(execution.logs.length).toBe(1);
    expect(execution.logs[0]).not.toContain("secret-log-token-12345");
    expect(execution.logs[0]).not.toContain("/home/ci/private.log");
    expect(execution.logs[0]).toContain("Bearer [REDACTED]");
    expect(execution.logs[0]).toContain("[REDACTED_PATH]");
  }, 30_000);

  test("interrupts CPU-bound infinite loops via QuickJS deadline handler", async () => {
    let caught: unknown;
    try {
      await CodemodeMacroSandbox.execute(
        `while (true) {}`,
        {},
        { timeoutMs: 80 },
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CodemodeSandboxError);
    expect((caught as CodemodeSandboxError).errorCode).toBe(
      "ERR_CODEMODE_TIMEOUT",
    );
  }, 30_000);

  test("rejects non-object tool arguments with ERR_CODEMODE_SERIALIZATION_FAILED", async () => {
    let caught: unknown;
    try {
      await CodemodeMacroSandbox.execute(
        `return await codemode.ping("not-an-object");`,
        { ping: async () => ({ ok: true }) },
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CodemodeSandboxError);
    expect((caught as CodemodeSandboxError).errorCode).toBe(
      "ERR_CODEMODE_SERIALIZATION_FAILED",
    );
  }, 30_000);
});

describe("McpCommandMacroRegistry", () => {
  const stubBindings = {
    sportsdesk_status: async (args: Readonly<Record<string, unknown>>) => ({
      repo: { branch: "main", dirty: false },
      service: { skipped: args.service !== true, reachable: null },
      nextStep: "ready",
    }),
    sportsdesk_data: async () => ({
      datasets: [
        { name: "agent-index", exists: true },
        { name: "missing-feed", exists: false },
      ],
    }),
    sportsdesk_wagers: async (args: Readonly<Record<string, unknown>>) => ({
      available: false,
      reason: "artifact_missing",
      report: args.report,
    }),
    sportsdesk_search: async (args: Readonly<Record<string, unknown>>) => ({
      total: 1,
      results: [
        {
          id: "runbook:weblog",
          kind: "runbook",
          name: "capture_weblog",
          path: "docs/runbooks/capture_weblog.md",
          score: 12,
          query: args.query,
        },
      ],
    }),
    sportsdesk_endpoints: async (args: Readonly<Record<string, unknown>>) => ({
      available: true,
      report: args.report,
      counts: { operations: 42 },
      sources: { ledger: "docs/evidence/ledger.json" },
    }),
    sportsdesk_links: async (args: Readonly<Record<string, unknown>>) => ({
      links: { player: `https://example.invalid/${String(args.customerId)}` },
    }),
    sportsdesk_weblogs: async () => ({
      available: true,
      corpus: "account-scoped",
      counts: { rows: 7 },
    }),
    sportsdesk_ticker: async () => ({
      available: true,
      returnedGames: 7,
      games: [{ id: 1 }, { id: 2 }],
    }),
    sportsdesk_markets: async (args: Readonly<Record<string, unknown>>) => ({
      available: true,
      generatedAtIso: "2026-12-08T00:00:00Z",
      totals: { rows: 5, report: args.report },
    }),
  };

  test("lists macros and generated types with explicit runtime note", () => {
    const listed = McpCommandMacroRegistry.list(
      {
        sportsdesk_search: {
          description: "Search index",
          parameters: {
            properties: { query: { type: "string" } },
            additionalProperties: false,
          },
        },
        sportsdesk_dev: {
          description: "Closed tool that must be filtered out",
          parameters: { properties: {}, additionalProperties: false },
        },
      },
      true,
    );

    expect(listed.ok).toBe(true);
    expect(listed.schemaVersion).toBe(MCP_COMMAND_MACROS_SCHEMA_VERSION);
    expect(listed.runtimeNote).toBe(CODEMODE_RUNTIME_NOTE);
    expect(listed.allowlistedTools).toEqual([...CODEMODE_MACRO_TOOL_ALLOWLIST]);
    expect(listed.macros.map((m) => m.name)).toEqual([
      ...MCP_COMMAND_MACRO_NAMES,
    ]);
    expect(listed.types).toContain("sportsdesk_search");
    expect(listed.types).not.toContain("sportsdesk_dev");
  });

  test("executes all four registered read-only macros inside the sandbox", async () => {
    const triage = await McpCommandMacroRegistry.execute(
      "desk_triage_brief",
      { includeService: false, wagersReport: "summary" },
      stubBindings,
    );
    expect(triage.ok).toBe(true);
    expect(triage.toolCalls).toBe(3);
    expect(
      (triage.result as { datasetSummary: { missingDatasets: string[] } })
        .datasetSummary.missingDatasets,
    ).toEqual(["missing-feed"]);

    const surface = await McpCommandMacroRegistry.execute(
      "search_and_inspect_surface",
      { query: "weblog", endpointReport: "summary", limit: 5 },
      stubBindings,
    );
    expect(surface.ok).toBe(true);
    expect(surface.toolCalls).toBe(2);
    expect((surface.result as { totalHits: number }).totalHits).toBe(1);

    const customer = await McpCommandMacroRegistry.execute(
      "customer_investigation_pack",
      { customerId: "DEMO001", agent: "AGENT_DEMO", tickerLimit: 5 },
      stubBindings,
    );
    expect(customer.ok).toBe(true);
    expect(customer.toolCalls).toBe(3);
    expect(customer.result).toMatchObject({
      weblogs: { scope: "corpus" },
      pendingTicker: { scope: "agent", rowCount: 7 },
    });
    const unavailable = await McpCommandMacroRegistry.execute(
      "customer_investigation_pack",
      { customerId: "DEMO001" },
      {
        ...stubBindings,
        sportsdesk_ticker: async () => ({
          available: false,
          reason: "ticker_missing",
        }),
      },
    );
    expect(unavailable.result).toMatchObject({
      pendingTicker: { scope: "desk", rowCount: null },
    });
    expect((customer.result as { customerId: string }).customerId).toBe(
      "DEMO001",
    );

    const market = await McpCommandMacroRegistry.execute(
      "market_and_ops_discovery",
      { report: "bridge", limit: 10 },
      stubBindings,
    );
    expect(market.ok).toBe(true);
    expect(market.toolCalls).toBe(2);
    expect((market.result as { report: string }).report).toBe("bridge");
  }, 30_000);

  test("fails closed on unknown macro name, invalid strict Zod params, and missing tool bindings", async () => {
    let unknownErr: unknown;
    try {
      await McpCommandMacroRegistry.execute("not_a_macro", {}, stubBindings);
    } catch (error) {
      unknownErr = error;
    }
    expect(unknownErr).toBeInstanceOf(McpCommandMacroError);
    expect((unknownErr as McpCommandMacroError).errorCode).toBe(
      "ERR_MCP_MACRO_UNKNOWN",
    );

    let invalidErr: unknown;
    try {
      await McpCommandMacroRegistry.execute(
        "desk_triage_brief",
        { unexpectedField: true },
        stubBindings,
      );
    } catch (error) {
      invalidErr = error;
    }
    expect(invalidErr).toBeInstanceOf(McpCommandMacroError);
    expect((invalidErr as McpCommandMacroError).errorCode).toBe(
      "ERR_MCP_INVALID_INPUT",
    );

    let missingBindingErr: unknown;
    try {
      await McpCommandMacroRegistry.execute(
        "market_and_ops_discovery",
        { report: "bridge" },
        { sportsdesk_search: stubBindings.sportsdesk_search },
      );
    } catch (error) {
      missingBindingErr = error;
    }
    expect(missingBindingErr).toBeInstanceOf(CodemodeSandboxError);
    expect((missingBindingErr as CodemodeSandboxError).errorCode).toBe(
      "ERR_CODEMODE_UNKNOWN_TOOL",
    );
  });

  test("generates nested object, enum, and empty-object TypeScript declarations", () => {
    const types = CodemodeMacroSandbox.generateTypeDeclarations(
      {
        sportsdesk_links: {
          description: "Canonical links */ with comment terminator",
          parameters: {
            properties: {
              customerId: { type: "string" },
              filters: {
                type: "object",
                properties: {
                  agent: { type: "string" },
                  period: { type: "string", enum: ["0", "1"] },
                },
                required: ["agent"],
                additionalProperties: false,
              },
              emptyStrict: {
                type: "object",
                additionalProperties: false,
              },
              emptyOpen: {
                type: "object",
              },
            },
            required: ["customerId"],
            additionalProperties: false,
          },
        },
      },
      "customNs",
    );

    expect(types).toContain("declare const customNs: {");
    expect(types).toContain("Canonical links *\\/ with comment terminator");
    expect(types).toContain('readonly period?: "0" | "1"');
    expect(types).toContain("readonly agent: string");
    expect(types).toContain("readonly emptyStrict?: Record<string, never>");
    expect(types).toContain("readonly emptyOpen?: Record<string, unknown>");
  });

  test("enforces per-macro timeout, maxOutputBytes override, console log cap, and McpCommandMacroRegistry.get", async () => {
    const spec = McpCommandMacroRegistry.get("desk_triage_brief");
    expect(spec.name).toBe("desk_triage_brief");
    expect(spec.readOnly).toBe(true);
    expect(() => McpCommandMacroRegistry.get("does_not_exist")).toThrow(
      /ERR_MCP_MACRO_UNKNOWN|Unknown command macro/u,
    );

    let timeoutErr: unknown;
    try {
      await McpCommandMacroRegistry.execute(
        "market_and_ops_discovery",
        { report: "bridge" },
        {
          sportsdesk_search: () => new Promise(() => {}),
          sportsdesk_markets: stubBindings.sportsdesk_markets,
        },
        { timeoutMs: 80, perCallTimeoutMs: 40 },
      );
    } catch (error) {
      timeoutErr = error;
    }
    expect(timeoutErr).toBeInstanceOf(CodemodeSandboxError);
    expect((timeoutErr as CodemodeSandboxError).errorCode).toBe(
      "ERR_CODEMODE_TIMEOUT",
    );

    let capErr: unknown;
    try {
      await McpCommandMacroRegistry.execute(
        "market_and_ops_discovery",
        { report: "bridge" },
        stubBindings,
        { maxOutputBytes: 16 },
      );
    } catch (error) {
      capErr = error;
    }
    expect(capErr).toBeInstanceOf(CodemodeSandboxError);
    expect((capErr as CodemodeSandboxError).errorCode).toBe(
      "ERR_CODEMODE_OUTPUT_TOO_LARGE",
    );

    const noisy = await CodemodeMacroSandbox.execute(
      `
          for (let i = 0; i < 80; i += 1) {
            console.warn("line", i);
          }
          return { done: true };
        `,
      {},
    );
    expect(noisy.logs.length).toBe(50);
    expect(noisy.result).toEqual({ done: true });
  }, 30_000);

  test("runDeskMacroTool validates inputs, runs macros, and redacts thrown host errors", async () => {
    const listed = await runDeskMacroTool(
      { action: "list", includeTypes: false },
      { schemas: {}, bindings: stubBindings },
    );
    expect(listed.isError).not.toBe(true);
    const listPayload = JSON.parse(
      (listed.content[0] as { text: string }).text,
    ) as { ok: boolean; macros: unknown[] };
    expect(listPayload.ok).toBe(true);
    expect(listPayload.macros.length).toBe(MCP_COMMAND_MACRO_NAMES.length);

    const leakyRun = await runDeskMacroTool(
      {
        action: "run",
        macro: "market_and_ops_discovery",
        params: { report: "bridge" },
      },
      {
        schemas: {},
        bindings: {
          sportsdesk_search: async () => {
            throw new Error(
              "failed Bearer top-secret-token-88888 reading /Users/operator/creds.json",
            );
          },
          sportsdesk_markets: stubBindings.sportsdesk_markets,
        },
      },
    );
    expect(leakyRun.isError).toBe(true);
    const errText = (leakyRun.content[0] as { text: string }).text;
    expect(errText).not.toContain("top-secret-token-88888");
    expect(errText).not.toContain("/Users/operator/creds.json");
    expect(errText).toContain("Bearer [REDACTED]");
    expect(errText).toContain("[REDACTED_PATH]");

    const rejectedExtraKey = await runDeskMacroTool(
      { action: "list", bogus: "nope" },
      { schemas: {}, bindings: stubBindings },
    );
    expect(rejectedExtraKey.isError).toBe(true);
    expect((rejectedExtraKey.content[0] as { text: string }).text).toContain(
      "ERR_MCP_INVALID_INPUT",
    );
  }, 30_000);
});
