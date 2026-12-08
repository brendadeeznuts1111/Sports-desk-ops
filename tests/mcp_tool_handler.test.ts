import { describe, expect, test } from "bun:test";
import { z } from "zod";
import {
  DEFAULT_MCP_TOOL_TIMEOUT_MS,
  McpToolHandler,
  McpToolTimeoutError,
} from "../lib/mcp_tool_handler.ts";

describe("McpToolHandler", () => {
  test("ok builds a JSON text content + structuredContent CallToolResult", () => {
    const result = McpToolHandler.ok({ ok: true, count: 3 });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({ ok: true, count: 3 });
    expect(result.content).toEqual([
      { type: "text", text: JSON.stringify({ ok: true, count: 3 }) },
    ]);
  });

  test("redactErrorText scrubs bearer tokens, credentialed URLs, long hex, and home paths", () => {
    const raw = [
      "Authorization: Bearer super-secret-jwt.payload.sig",
      "https://operator:pa55word@internal.example.com/api",
      "token=deadbeef0123456789abcdef0123456789abcdef012345",
      "file:///Users/someone/secrets/.env",
      "open /home/example/.config/f402/session.json failed",
    ].join(" | ");
    const scrubbed = McpToolHandler.redactErrorText(raw);

    expect(scrubbed).not.toContain("super-secret-jwt");
    expect(scrubbed).not.toContain("pa55word");
    expect(scrubbed).not.toContain("deadbeef0123456789");
    expect(scrubbed).not.toContain("/Users/someone");
    expect(scrubbed).not.toContain("/home/example");
    expect(scrubbed).toContain("Bearer [REDACTED]");
    expect(scrubbed).toContain("https://[REDACTED]@internal.example.com/api");
    expect(scrubbed).toContain("[REDACTED_HEX]");
    expect(scrubbed).toContain("[REDACTED_PATH]");
  });

  test("errorResult redacts message and exposes uniform JSON error envelope", () => {
    const result = McpToolHandler.errorResult(
      new Error("failed with Bearer abc123xyz at /Users/me/key.pem"),
      "ERR_DEMO",
    );
    expect(result.isError).toBe(true);
    const first = result.content[0];
    expect(first?.type).toBe("text");
    const body = JSON.parse(first?.type === "text" ? first.text : "{}");
    expect(body).toEqual({
      ok: false,
      errorCode: "ERR_DEMO",
      message: "failed with Bearer [REDACTED] at [REDACTED_PATH]",
    });

    const plain = McpToolHandler.errorResult(new Error("unused"), "ERR_DEMO", {
      plainText: "denied Bearer topsecret99999 at /home/user/x",
    });
    expect(plain.isError).toBe(true);
    expect(plain.content).toEqual([
      { type: "text", text: "denied Bearer [REDACTED] at [REDACTED_PATH]" },
    ]);
  });

  test("withTimeout resolves fast work and rejects slow work with McpToolTimeoutError", async () => {
    expect(DEFAULT_MCP_TOOL_TIMEOUT_MS).toBe(30_000);
    await expect(
      McpToolHandler.withTimeout("fast_tool", 500, () => Promise.resolve(42)),
    ).resolves.toBe(42);

    let caught: unknown;
    try {
      await McpToolHandler.withTimeout(
        "slow_tool",
        20,
        () => new Promise(() => {}),
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(McpToolTimeoutError);
    expect((caught as McpToolTimeoutError).errorCode).toBe(
      "ERR_MCP_TOOL_TIMEOUT",
    );
    expect((caught as McpToolTimeoutError).toolName).toBe("slow_tool");
    expect((caught as McpToolTimeoutError).timeoutMs).toBe(20);
  });

  test("jsonSchemaToZodShape recursively enforces nested strict objects, enums, and arrays", () => {
    const shape = McpToolHandler.jsonSchemaToZodShape({
      properties: {
        mode: { type: "string", enum: ["fast", "deep"] },
        tags: { type: "array", items: { type: "string" } },
        filters: {
          type: "object",
          additionalProperties: false,
          required: ["agent"],
          properties: {
            agent: { type: "string" },
            limit: { type: "number" },
          },
        },
      },
      required: ["mode"],
    });
    const schema = z.object(shape).strict();

    expect(
      schema.safeParse({
        mode: "fast",
        tags: ["a", "b"],
        filters: { agent: "AGENT_DEMO", limit: 5 },
      }).success,
    ).toBe(true);

    expect(
      schema.safeParse({
        mode: "fast",
        filters: { agent: "AGENT_DEMO", extra: "nope" },
      }).success,
    ).toBe(false);

    expect(
      schema.safeParse({
        mode: "fast",
        filters: {},
      }).success,
    ).toBe(false);

    expect(
      schema.safeParse({
        mode: "invalid",
      }).success,
    ).toBe(false);
  });

  test("execute validates inputs, bounds timeouts, and maps errors to CallToolResult", async () => {
    const inputSchema = { id: z.string().min(1) };

    const invalid = await McpToolHandler.execute(
      {
        toolName: "demo_tool",
        inputSchema,
        fallbackErrorCode: "ERR_DEMO",
        handler: () => ({ ok: true }),
      },
      { id: "" },
    );
    expect(invalid.isError).toBe(true);
    const invalidFirst = invalid.content[0];
    expect(
      JSON.parse(invalidFirst?.type === "text" ? invalidFirst.text : "{}")
        .errorCode,
    ).toBe("ERR_MCP_INVALID_INPUT");

    const timedOut = await McpToolHandler.execute(
      {
        toolName: "demo_tool",
        inputSchema,
        fallbackErrorCode: "ERR_DEMO",
        timeoutMs: 20,
        handler: () => new Promise(() => {}),
      },
      { id: "ok" },
    );
    expect(timedOut.isError).toBe(true);
    const timeoutFirst = timedOut.content[0];
    expect(
      JSON.parse(timeoutFirst?.type === "text" ? timeoutFirst.text : "{}")
        .errorCode,
    ).toBe("ERR_MCP_TOOL_TIMEOUT");

    const ok = await McpToolHandler.execute<{ id: string }>(
      {
        toolName: "demo_tool",
        inputSchema,
        fallbackErrorCode: "ERR_DEMO",
        handler: (parsed) => ({ ok: true, id: parsed.id }),
      },
      { id: "abc" },
    );
    expect(ok.isError).toBeUndefined();
    expect(ok.structuredContent).toEqual({ ok: true, id: "abc" });
  });
});
