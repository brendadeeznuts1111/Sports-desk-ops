/**
 * Sandboxed desk-spine Code Mode factory — MCP / desk spine only.
 * Executes guest cells inside the QuickJS WASM sandbox (`lib/codemode_macro_sandbox.ts`)
 * via `CodeModeRunner` with zero network/fs/env globals. Profile snapshot tools live in
 * the dedicated profile guest path (`lib/quickjs_code_mode.ts`), not here.
 */
import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { z } from "zod";
import {
  runCheckSorSlippageTool,
  runDecodeNshFrameTool,
  runGetActiveBetBlotterTool,
  runGetBridgeChannelCatalogTool,
  runGetChannelProvenanceTool,
  runGetLiabilityAndPolymarketLiquidityTool,
  runGetLiveLineTradingBoardTool,
  runGetTradingDeskKpisAndSportTreeTool,
} from "./sportsdesk_mcp_server.ts";
import {
  computeWagerSoAMetrics,
  type WagerSoAMetrics,
} from "./bridge_3c_reader.ts";
import { CodeModeRunner } from "./code_mode.ts";
import { McpToolHandler } from "./mcp_tool_handler.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const MAX_HOST_JSON_FILE_BYTES = 2 * 1024 * 1024;

/**
 * Explicit allowlisted workspace directories reachable by the `read_json_file`
 * host binding. Guest code has zero direct filesystem access; only `.json`
 * artifacts inside these directories may be read.
 */
const CODE_MODE_HOST_ALLOWED_JSON_DIRS = [
  "data",
  "docs",
  "config",
  "tests/fixtures",
  "scratch",
  "dist",
] as const;

const FORBIDDEN_JSON_FILENAME_PATTERN =
  /(?:^|\/)(?:\.env(?:\.|$)|cloudflare\.env$|.*(?:secret|token|credential|password|keychain).*)/iu;

function isInsideAllowedDir(relPosixPath: string): boolean {
  return CODE_MODE_HOST_ALLOWED_JSON_DIRS.some(
    (dir) => relPosixPath === dir || relPosixPath.startsWith(`${dir}/`),
  );
}

/**
 * Validate and resolve a `read_json_file` path against the explicit
 * allowlisted workspace directories. Fails closed on path traversal,
 * symlink escape, non-JSON extensions, and credential-shaped filenames.
 */
function resolveAllowlistedJsonPath(
  rawPath: string,
  repoRoot: string = REPO_ROOT,
): string {
  const trimmed = rawPath.trim();
  if (
    trimmed === "" ||
    trimmed.includes("\0") ||
    /^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed)
  ) {
    throw new Error(
      "ERR_CODE_MODE_PATH_FORBIDDEN: Invalid JSON file path supplied to read_json_file.",
    );
  }
  const normalizedSegments = trimmed.replaceAll("\\", "/").split("/");
  if (normalizedSegments.includes("..")) {
    throw new Error(
      "ERR_CODE_MODE_PATH_FORBIDDEN: Path traversal ('..') is forbidden in read_json_file.",
    );
  }
  if (!trimmed.toLowerCase().endsWith(".json")) {
    throw new Error(
      "ERR_CODE_MODE_PATH_FORBIDDEN: read_json_file only permits .json files.",
    );
  }
  if (FORBIDDEN_JSON_FILENAME_PATTERN.test(trimmed.replaceAll("\\", "/"))) {
    throw new Error(
      "ERR_CODE_MODE_PATH_FORBIDDEN: Credential- or secret-named paths are forbidden in read_json_file.",
    );
  }

  const rootReal = realpathSync(repoRoot);
  const candidate = isAbsolute(trimmed)
    ? resolve(trimmed)
    : resolve(rootReal, trimmed);
  const relCandidate = relative(rootReal, candidate).replaceAll("\\", "/");
  if (
    relCandidate === "" ||
    relCandidate.startsWith("..") ||
    isAbsolute(relCandidate) ||
    !isInsideAllowedDir(relCandidate)
  ) {
    throw new Error(
      `ERR_CODE_MODE_PATH_FORBIDDEN: Path must resolve inside allowlisted directories (${CODE_MODE_HOST_ALLOWED_JSON_DIRS.join(", ")}).`,
    );
  }

  if (existsSync(candidate)) {
    const resolvedReal = realpathSync(candidate);
    const relReal = relative(rootReal, resolvedReal).replaceAll("\\", "/");
    if (
      relReal.startsWith("..") ||
      isAbsolute(relReal) ||
      !isInsideAllowedDir(relReal) ||
      FORBIDDEN_JSON_FILENAME_PATTERN.test(relReal)
    ) {
      throw new Error(
        "ERR_CODE_MODE_PATH_FORBIDDEN: Symlink target escapes allowlisted JSON directories.",
      );
    }
    return resolvedReal;
  }

  return candidate;
}

/**
 * Sandboxed desk-spine runner: strips TypeScript via `Bun.Transpiler` and
 * executes cells inside the isolated QuickJS WASM sandbox (`CodeModeRunner`),
 * exposing only the 10 explicit allowlisted read-only desk/data bindings below.
 */
export function createSportsdeskCodeModeHostRunner(): CodeModeRunner {
  const runner = new CodeModeRunner();

  runner.registerTool({
    name: "get_channel_provenance",
    description:
      "Resolves signal channel code to provenance badge, category, color, and transport table.",
    parameters: z.object({
      channel: z.string(),
      includeTransportSpecs: z.boolean().optional(),
    }),
    handler: (args) => runGetChannelProvenanceTool(args as never),
  });

  runner.registerTool({
    name: "get_bridge_channel_catalog",
    description:
      "Inspects the 10 operational bridges (00..09) and active signal channels.",
    parameters: z.object({
      transportBridge: z.string().optional(),
      signalChannel: z.string().optional(),
    }),
    handler: (args) => runGetBridgeChannelCatalogTool(args as never),
  });

  runner.registerTool({
    name: "check_sor_slippage",
    description:
      "Evaluates SOR execution decision slippage in basis points against soft warning (25 bps) and hard rejection (200 bps).",
    parameters: z.object({
      intendedCents: z.number(),
      executedCents: z.number(),
      sport: z.string().optional(),
    }),
    handler: (args) => runCheckSorSlippageTool(args as never),
  });

  runner.registerTool({
    name: "decode_nsh_frame",
    description:
      "Decodes 64-byte NSH binary telemetry frame hex string into fields.",
    parameters: z.object({
      frameHex: z.string(),
    }),
    handler: (args) => runDecodeNshFrameTool(args as never),
  });

  runner.registerTool({
    name: "get_trading_desk_kpis_and_sport_tree",
    description: "Returns top KPI strip and active sport taxonomy tree.",
    parameters: z.object({}),
    handler: (args) => runGetTradingDeskKpisAndSportTreeTool(args as never),
  });

  runner.registerTool({
    name: "get_live_line_trading_board",
    description:
      "Returns live line trading board ladder and key numbers for specified sport.",
    parameters: z.object({
      sport: z.string().optional(),
    }),
    handler: (args) => runGetLiveLineTradingBoardTool(args as never),
  });

  runner.registerTool({
    name: "get_active_bet_blotter",
    description:
      "Returns read-only active bet blotter wagers and filter counts.",
    parameters: z.object({
      limit: z.number().optional(),
      channel: z.string().optional(),
    }),
    handler: (args) => runGetActiveBetBlotterTool(args as never),
  });

  runner.registerTool({
    name: "get_liability_and_polymarket_liquidity",
    description:
      "Computes book liability vs Polymarket CLOB depth for cross-venue hedging.",
    parameters: z.object({
      marketId: z.string().optional(),
      side: z.string().optional(),
    }),
    handler: (args) => runGetLiabilityAndPolymarketLiquidityTool(args as never),
  });

  runner.registerTool({
    name: "read_json_file",
    description:
      "Allowlisted host binding: reads and parses a .json file confined to approved workspace data directories (data/, docs/, config/, tests/fixtures/, scratch/, dist/; max 2 MiB).",
    parameters: z.object({
      path: z.string(),
    }),
    handler: async (args: { path: string }) => {
      const safePath = resolveAllowlistedJsonPath(args.path, REPO_ROOT);
      const file = Bun.file(safePath);
      if (!(await file.exists())) {
        throw new Error(
          McpToolHandler.redactErrorText(
            `ERR_CODE_MODE_FILE_NOT_FOUND: File not found: ${args.path}`,
          ),
        );
      }
      if (file.size > MAX_HOST_JSON_FILE_BYTES) {
        throw new Error(
          `ERR_CODE_MODE_FILE_TOO_LARGE: JSON file exceeds ${MAX_HOST_JSON_FILE_BYTES} byte limit.`,
        );
      }
      return file.json();
    },
  });

  runner.registerTool({
    name: "compute_wager_metrics",
    description:
      "Computes single-pass analytic reductions over SoA wager columns with zero collection allocations.",
    parameters: z.object({
      spreads: z.array(z.number()),
      totals: z.array(z.number()),
      odds: z.array(z.number()),
    }),
    handler: (args: {
      spreads: number[];
      totals: number[];
      odds: number[];
    }): WagerSoAMetrics => {
      const length = Math.min(
        args.spreads.length,
        args.totals.length,
        args.odds.length,
      );
      const spreadCol = new Int32Array(length);
      const totalCol = new Int32Array(length);
      const oddsCol = new Int32Array(length);
      spreadCol.set(args.spreads.slice(0, length));
      totalCol.set(args.totals.slice(0, length));
      oddsCol.set(args.odds.slice(0, length));

      return computeWagerSoAMetrics(
        {
          capacity: length,
          spreadCol: spreadCol as never,
          totalCol: totalCol as never,
          oddsCol: oddsCol as never,
        },
        length,
      );
    },
  });

  return runner;
}

/**
 * @deprecated Use {@link createSportsdeskCodeModeHostRunner}. Removal: first release after
 * **2026-06-01** (target sportsdesk-ops **v0.2.0**). Tracked: https://github.com/bw496915-cmyk/Sports-desk-ops/issues/227
 * Before deleting, grep for `createSportsdeskCodeModeRunner` and
 * update the allowlist in the same commit.
 */
export const createSportsdeskCodeModeRunner =
  createSportsdeskCodeModeHostRunner;
