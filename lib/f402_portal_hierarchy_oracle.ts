/**
 * Runnable sandbox for portal `baseHeriarchy` / `setCompleteHeriarchy`
 * (extracted from pinned manager.js — see verification/manager-boot-oracle/).
 */

import { join } from "node:path";
import {
  getQuickJS,
  shouldInterruptAfterDeadline,
  type QuickJSWASMModule,
} from "quickjs-emscripten";

import type { ListAgentsByAgentGeneralWireRow } from "./f402_list_agents_by_agent.ts";

const ORACLE_SANDBOX_MEMORY_LIMIT_BYTES = 64 * 1024 * 1024;
const ORACLE_SANDBOX_STACK_LIMIT_BYTES = 1024 * 1024;
const ORACLE_SANDBOX_TIMEOUT_MS = 10_000;

let quickJsModulePromise: Promise<QuickJSWASMModule> | undefined;

function loadQuickJs(): Promise<QuickJSWASMModule> {
  quickJsModulePromise ??= getQuickJS();
  return quickJsModulePromise;
}

export interface PortalGeneralRow {
  AgentID: string;
  Login: string;
  Level: number;
  AgentType: string;
  SeqNumber?: number;
  Master?: string;
  [key: string]: unknown;
}

/** Wire GENERAL rows → rows `baseHeriarchy` can walk (it calls `.toString()` on AgentID/Login). */
export function parsePortalGeneralRows(
  rows: readonly ListAgentsByAgentGeneralWireRow[],
): PortalGeneralRow[] {
  return rows.map((row, index) => {
    const { AgentID, Login, Level, AgentType } = row;
    if (
      typeof AgentID !== "string" ||
      typeof Login !== "string" ||
      typeof Level !== "number" ||
      typeof AgentType !== "string"
    ) {
      throw new Error(
        `GENERAL[${index}] needs string AgentID, Login, AgentType and numeric Level`,
      );
    }
    return { ...row, AgentID, Login, Level, AgentType };
  });
}

export interface PortalUtilStub {
  readonly isGotamSkin: () => boolean;
  readonly isOnlyMobile: () => boolean;
  readonly typeAgent: { readonly MASTER: string };
}

export interface PortalOracleContext {
  readonly MASTER_ID: string | number;
  readonly accountInfo: { readonly Login: string };
  readonly type: string;
  readonly isClassicSkin: () => boolean;
}

export interface BaseHeriarchyResult {
  readonly nested: unknown;
  readonly completeHeriarchy: unknown;
  readonly completeHeriarchyLength: number;
}

const EXTRACTED_DIR = join(
  import.meta.dir,
  "../verification/manager-boot-oracle/extracted",
);

let bodiesCache: {
  baseHeriarchy: string;
  buildTree: string;
  findInTree: string;
  setCompleteHeriarchy: string;
} | null = null;

async function loadBodies(): Promise<NonNullable<typeof bodiesCache>> {
  if (bodiesCache !== null) return bodiesCache;
  const [baseHeriarchy, buildTree, findInTree, setCompleteHeriarchy] =
    await Promise.all([
      Bun.file(join(EXTRACTED_DIR, "baseHeriarchy.body.min.js")).text(),
      Bun.file(join(EXTRACTED_DIR, "buildTree.body.min.js")).text(),
      Bun.file(join(EXTRACTED_DIR, "findInTree.body.min.js")).text(),
      Bun.file(join(EXTRACTED_DIR, "setCompleteHeriarchy.body.min.js")).text(),
    ]);
  bodiesCache = { baseHeriarchy, buildTree, findInTree, setCompleteHeriarchy };
  return bodiesCache;
}

function buildSliceFunctionSource(
  sliced: string,
  extraParams: readonly string[] = [],
): string {
  let rest = sliced.trim();
  let paramList = "e";
  const amd = rest.match(/^[\w$]+:function\(([^)]*)\)/);
  if (amd !== null) {
    paramList = amd[1] ?? "e";
    const closeParen = rest.indexOf(")", amd.index ?? 0);
    rest = rest.slice(closeParen + 1);
  } else {
    const legacy = rest.match(/^([^({]+)\{/);
    if (legacy !== null) {
      paramList = legacy[1]?.replace(/\)+$/, "").trim() ?? "e";
    }
  }
  const open = rest.indexOf("{");
  if (open < 0) throw new Error("invalid sliced method");
  const params =
    paramList === "" || paramList === "e"
      ? ["e", ...extraParams]
      : [...paramList.split(",").map((p) => p.trim()), ...extraParams];
  const inner = rest.endsWith("}")
    ? rest.slice(open + 1, -1)
    : rest.slice(open + 1);
  return `(function(${params.join(",")}){\n${inner}\n})`;
}

export function defaultPortalUtilStub(): PortalUtilStub {
  return {
    isGotamSkin: () => false,
    isOnlyMobile: () => false,
    typeAgent: { MASTER: "M" },
  };
}

export async function runPortalHierarchyOracle(
  general: readonly PortalGeneralRow[],
  options?: {
    readonly util?: PortalUtilStub;
    readonly context?: Partial<PortalOracleContext>;
    readonly runSetComplete?: boolean;
  },
): Promise<BaseHeriarchyResult> {
  const bodies = await loadBodies();
  const util = options?.util ?? defaultPortalUtilStub();
  const guestPayload = {
    general: [...general],
    util: {
      isGotamSkin: util.isGotamSkin(),
      isOnlyMobile: util.isOnlyMobile(),
      typeAgentMaster: util.typeAgent.MASTER,
    },
    context: {
      MASTER_ID: options?.context?.MASTER_ID ?? "MASTER1",
      accountLogin: options?.context?.accountInfo?.Login ?? "MASTER1",
      type: options?.context?.type ?? "M",
      isClassicSkin:
        options?.context?.isClassicSkin !== undefined
          ? options.context.isClassicSkin()
          : true,
    },
    runSetComplete: options?.runSetComplete === true,
  };

  const buildTreeSrc = buildSliceFunctionSource(bodies.buildTree);
  const findInTreeSrc = buildSliceFunctionSource(bodies.findInTree);
  const baseHeriarchySrc = buildSliceFunctionSource(bodies.baseHeriarchy, [
    "n",
  ]);
  const setCompleteSrc = buildSliceFunctionSource(bodies.setCompleteHeriarchy, [
    "n",
    "$",
    "require",
    "r",
  ]);

  const QuickJS = await loadQuickJs();
  const runtime = QuickJS.newRuntime();
  runtime.setMemoryLimit(ORACLE_SANDBOX_MEMORY_LIMIT_BYTES);
  runtime.setMaxStackSize(ORACLE_SANDBOX_STACK_LIMIT_BYTES);
  runtime.setInterruptHandler(
    shouldInterruptAfterDeadline(Date.now() + ORACLE_SANDBOX_TIMEOUT_MS),
  );
  const ctx = runtime.newContext();
  try {
    const payloadHandle = ctx.newString(JSON.stringify(guestPayload));
    ctx.setProp(ctx.global, "__oracle_payload__", payloadHandle);
    payloadHandle.dispose();

    const guestScript = `(function() {
      const payload = JSON.parse(globalThis.__oracle_payload__);
      delete globalThis.__oracle_payload__;
      const normalize = (raw) => {
        if (raw === null || typeof raw !== "object") return raw;
        const out = {};
        for (const [key, value] of Object.entries(raw)) {
          out[key] = normalize(value);
        }
        return out;
      };
      const util = {
        isGotamSkin: () => payload.util.isGotamSkin,
        isOnlyMobile: () => payload.util.isOnlyMobile,
        typeAgent: { MASTER: payload.util.typeAgentMaster },
      };
      const proto = {};
      const host = Object.assign(Object.create(proto), {
        MASTER_ID: payload.context.MASTER_ID,
        accountInfo: { Login: payload.context.accountLogin },
        type: payload.context.type,
        isClassicSkin: () => payload.context.isClassicSkin,
        completeHeriarchyLength: 0,
        completeHeriarchyTree: null,
        callSearchComponentByAttr: () => undefined,
        setDisplayingAgents: () => undefined,
        searchComponent: () => undefined,
      });
      host.buildTree = (${buildTreeSrc}).bind(host);
      host.findInTree = (${findInTreeSrc}).bind(host);
      const baseHeriarchy = (${baseHeriarchySrc}).bind(host);
      host.baseHeriarchy = (arg) => baseHeriarchy(arg, util);

      const nested = normalize(
        baseHeriarchy({ data: payload.general.map((row) => ({ ...row })) }, util),
      );
      let completeHeriarchy = nested;
      if (payload.runSetComplete) {
        const setComplete = (${setCompleteSrc}).bind(host);
        const $stub = () => {
          const chain = () => chain;
          return chain;
        };
        const reqStub = () => undefined;
        const rStub = { write: () => undefined };
        setComplete(
          { data: payload.general.map((row) => ({ ...row })) },
          util,
          $stub,
          reqStub,
          rStub,
        );
        completeHeriarchy = normalize(proto.completeHeriarchy ?? nested);
      }
      return JSON.stringify({ nested, completeHeriarchy });
    })()`;

    const evalResult = ctx.evalCode(guestScript, "portal-hierarchy-oracle.js");
    if (evalResult.error) {
      const errVal = ctx.dump(evalResult.error) as
        { message?: unknown } | string | undefined;
      evalResult.error.dispose();
      const msg =
        typeof errVal === "object" &&
        errVal !== null &&
        typeof errVal.message === "string"
          ? errVal.message
          : String(errVal);
      throw new Error(`portal hierarchy oracle sandbox failed: ${msg}`);
    }
    const serialized = ctx.getString(evalResult.value);
    evalResult.value.dispose();
    const parsed = JSON.parse(serialized) as {
      nested: unknown;
      completeHeriarchy: unknown;
    };
    return {
      nested: parsed.nested,
      completeHeriarchy: parsed.completeHeriarchy,
      completeHeriarchyLength: general.length,
    };
  } finally {
    ctx.dispose();
    runtime.dispose();
  }
}

export async function expectOracleThrows(
  general: readonly PortalGeneralRow[],
): Promise<void> {
  let threw = false;
  try {
    await runPortalHierarchyOracle(general);
  } catch {
    threw = true;
  }
  if (!threw) throw new Error("expected portal baseHeriarchy to throw");
}

/** Portal returns sparse arrays; copy own keys for stable JSON. */
export function normalizeNested(raw: unknown): unknown {
  if (raw === null || typeof raw !== "object") return raw;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    out[key] = normalizeNested(value);
  }
  return out;
}

export function oracleSnapshot(value: unknown): string {
  return `${JSON.stringify(normalizeNested(value), oracleReplacer)}\n`;
}

function oracleReplacer(_key: string, val: unknown): unknown {
  if (val === null || typeof val !== "object") return val;
  if (Array.isArray(val)) return val.map((item) => item);
  const obj = val as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const out: Record<string, unknown> = {};
  for (const k of keys) out[k] = obj[k];
  return out;
}
