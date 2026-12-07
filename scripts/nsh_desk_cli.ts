#!/usr/bin/env bun
/**
 * Operator & CI CLI for `packages/nsh-desk` (`https://nsh.dev/docs/cli/`),
 * implemented natively on Bun's `Bun` global namespace (`/reference/bun`):
 *   - `Bun.file(...)` async file probes & byte/JSON/text loading (zero `node:fs`)
 *   - `Bun.which(...)` binary discovery with explicit `PATH`
 *   - `Bun.spawn(...)` + `Bun.nanoseconds()` high-resolution step timing
 *   - `Bun.semver.satisfies(...)` / `Bun.semver.order(...)` runtime version checks
 *   - `Bun.CryptoHasher("sha256")` + `Bun.Glob` build/package artifact digests
 *   - `Bun.stripANSI(...)` output stream parser (`✓`, `→`, `•`, `warn`, `error`, logs)
 *   - `Bun.Transpiler` (`scanImports`) static NSH guest/UI module-graph boundary audit
 *   - `[Bun.inspect.custom]` + `Bun.inspect.table(...)` + `Bun.stringWidth` (`padDisplay`)
 *   - `import { YAML } from "bun"` (`YAML.parse` skill frontmatter & `YAML.stringify` `--yaml` reports)
 */

import { Transpiler, YAML, type Import, type ImportKind } from "bun";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  CliInspectCard,
  type CliInspectContext,
  cliInspectOptions,
  inspectReport,
  padDisplay,
} from "../lib/cli_inspect.ts";
import { stripDisplayAnsi } from "../lib/terminal_format.ts";
import { resolveDeskOrigin } from "../packages/nsh-desk/desk_model.ts";

export interface ResolvedNshBinary {
  readonly bin: string;
  readonly source:
    "env:NSH_BIN" | "PATH" | "workspace:.agents/tools/nsh" | "home:.nsh";
}

export interface ParsedNshVersion {
  readonly raw: string;
  readonly semver: string | null;
  readonly gitSha: string | null;
}

export type NshProjectMode = "tsx" | "mixed" | "rust";

export interface NshManifestSummary {
  readonly name: string | null;
  readonly id: string | null;
  readonly version: string | null;
  readonly build: number | null;
  readonly minRuntime: string | null;
  readonly theme: string | null;
  readonly appearance: string | null;
  readonly mode: NshProjectMode;
  readonly hasRust: boolean;
  readonly hasRoot: boolean;
  readonly capabilityKeys: readonly string[];
}

export interface ParsedNshCliOutput {
  readonly steps: readonly string[];
  readonly urls: readonly string[];
  readonly events: readonly string[];
  readonly warnings: readonly string[];
  readonly errors: readonly string[];
  readonly logs: readonly string[];
}

export type NshArtifactKind =
  | "bytecode"
  | "js-bundle"
  | "sourcemap"
  | "capabilities"
  | "app-metadata"
  | "nshpkg"
  | "web-asset"
  | "other";

export interface NshBuildArtifactEntry {
  readonly relativePath: string;
  readonly kind: NshArtifactKind;
  readonly bytes: number;
  readonly sha256: string;
}

export interface NshArtifactsInventory {
  readonly outDir: string;
  readonly exists: boolean;
  readonly totalFiles: number;
  readonly totalBytes: number;
  readonly artifacts: readonly NshBuildArtifactEntry[];
}

export interface NshDoctorCheck {
  readonly check: string;
  readonly status: "ok" | "warn" | "fail";
  readonly detail: string;
}

export interface NshDoctorReportData {
  readonly ok: boolean;
  readonly appDir: string;
  readonly binary: ResolvedNshBinary | null;
  readonly version: ParsedNshVersion | null;
  readonly bunVersion: string;
  readonly manifest: NshManifestSummary | null;
  readonly origin:
    | { readonly ok: true; readonly origin: string; readonly source: string }
    | { readonly ok: false; readonly error: string };
  readonly checks: readonly NshDoctorCheck[];
}

export interface NshVerifyStepResult {
  readonly step: "check" | "build" | "test" | "package-web" | "sign-verify";
  readonly exitCode: number;
  readonly durationMs: number;
  readonly stepCount: number;
  readonly warningCount: number;
  readonly errorCount: number;
  readonly warnings: readonly string[];
  readonly errors: readonly string[];
  readonly detail?: string;
}

export interface ParsedNshVerifyOutput {
  readonly valid: boolean;
  readonly appId: string | null;
  readonly version: string | null;
  readonly build: number | null;
  readonly releaseKeyId: string | null;
  readonly sha256: string | null;
  readonly raw: string;
}

export interface NshSignVerifyReportData {
  readonly ok: boolean;
  readonly durationMs: number;
  readonly appId: string | null;
  readonly version: string | null;
  readonly build: number | null;
  readonly rootKeyId: string | null;
  readonly releaseKeyId: string | null;
  readonly packageBytes: number;
  readonly packageSha256: string | null;
  readonly verifiedValid: boolean;
  readonly revocationRejected: boolean;
  readonly errors: readonly string[];
}

export interface NshVerifyLoopReportData {
  readonly ok: boolean;
  readonly allowWarnings: boolean;
  readonly totalDurationMs: number;
  readonly steps: readonly NshVerifyStepResult[];
}

export type CliReportFormat = "inspect" | "json" | "yaml";

export interface ParsedSkillFrontmatter {
  readonly name: string;
  readonly description: string;
}

/**
 * Parses YAML 1.2 frontmatter (`--- ... ---`) from a `SKILL.md` document via
 * `import { YAML } from "bun"` (`YAML.parse`).
 */
export function parseSkillFrontmatterYaml(
  markdown: string,
): ParsedSkillFrontmatter {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);
  if (!match || match[1] === undefined) {
    throw new Error("missing YAML frontmatter delimiter (---)");
  }
  const parsed: unknown = YAML.parse(match[1]);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("YAML frontmatter must parse to a key-value mapping");
  }
  const rec = parsed as Record<string, unknown>;
  const name = typeof rec["name"] === "string" ? rec["name"].trim() : "";
  const description =
    typeof rec["description"] === "string" ? rec["description"].trim() : "";
  if (name.length === 0 || description.length === 0) {
    throw new Error(
      "YAML frontmatter requires non-empty 'name' and 'description'",
    );
  }
  return { name, description };
}

export function resolveCliReportFormat(
  tokens: readonly string[],
): CliReportFormat {
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok === "--json" || tok === "--format=json") return "json";
    if (tok === "--yaml" || tok === "--format=yaml") return "yaml";
    if (tok === "--format=inspect") return "inspect";
    if (tok === "--format") {
      const next = tokens[i + 1];
      if (next === "json" || next === "yaml" || next === "inspect") {
        return next;
      }
    }
  }
  return "inspect";
}

export function formatCliReportOutput(
  data: object,
  inspectable: object,
  format: CliReportFormat,
): string {
  if (format === "json") {
    return JSON.stringify(data, null, 2);
  }
  if (format === "yaml") {
    return YAML.stringify(data, null, 2).trimEnd();
  }
  return inspectReport(inspectable, cliInspectOptions());
}

/**
 * Stable-only on purpose: no `-0` suffix, so `0.5.0-rc.1` counts as *below* the
 * baseline. The toolchain is pinned to a stable release, unlike the Bun runtime
 * floor in `lib/manager_fetch.ts`, where canaries are expected and admitted by
 * comparing with `Bun.semver.order` instead of a range.
 */
const MINIMUM_NSH_RUNTIME_RANGE = ">=0.5.0";

/**
 * Upstream `longbridge/nsh` release provenance pinned for `packages/nsh-desk` and CI
 * (`https://github.com/longbridge/nsh/commit/f4d68f7f9f31eb7b3ecc8a4cbc31096d5c6238a1`).
 */
export const PINNED_NSH_RELEASE = {
  version: "0.5.0",
  tag: "v0.5.0",
  commit: "f4d68f7f9f31eb7b3ecc8a4cbc31096d5c6238a1",
  shortSha: "f4d68f7",
  sha256: {
    "linux-x86_64":
      "a422bbe5dc2a7ae3ff308ee56e05d73d5becc81f57adf11447fc570dcee65e0f",
    "macos-arm64":
      "e6722427b391b00cf7ec13137db9366e78d1e7a045f2933cf00b340365309d9d",
  },
} as const;

function stripAnsi(text: string): string {
  return stripDisplayAnsi(text);
}

export interface NshModuleGraphAudit {
  readonly scannedFiles: number;
  readonly totalImports: number;
  readonly importKinds: Readonly<Record<string, number>>;
  readonly violations: readonly string[];
}

const FORBIDDEN_GUEST_SPECIFIERS = new Set(["bun", "node:fs", "fs"]);
const UI_ONLY_NSH_SPECIFIERS = new Set([
  "nsh/base",
  "nsh/base/plot",
  "nsh/desktop",
]);

/**
 * Scans every non-test `.ts`/`.tsx` source file in `packages/nsh-desk` using
 * `Bun.Transpiler` (`scanImports`, typed with `Bun.Import` & `Bun.ImportKind`) to
 * verify zero-runtime-import purity in `desk_model.ts`, the `ui/` boundary over
 * `nsh/base` & `nsh/desktop`, acyclic `components/`, and QuickJS guest isolation.
 */
export async function auditNshModuleGraph(
  appDir: string,
): Promise<NshModuleGraphAudit> {
  const tsTranspiler = new Transpiler({ loader: "ts" });
  const tsxTranspiler = new Transpiler({ loader: "tsx" });
  const glob = new Bun.Glob("**/*.{ts,tsx}");
  const violations: string[] = [];
  const kindCounts: Record<string, number> = {};
  let scannedFiles = 0;
  let totalImports = 0;

  for await (const rawRel of glob.scan({
    cwd: appDir,
    onlyFiles: true,
    dot: false,
  })) {
    const rel = rawRel.replaceAll("\\", "/");
    if (
      rel.startsWith(".nsh/") ||
      rel.endsWith(".test.ts") ||
      rel.endsWith(".test.tsx") ||
      rel.endsWith(".d.ts")
    ) {
      continue;
    }

    scannedFiles += 1;
    const bytes = await Bun.file(path.join(appDir, rel)).bytes();
    const scanner = rel.endsWith(".tsx") ? tsxTranspiler : tsTranspiler;
    const imports: readonly Import[] = scanner.scanImports(bytes);
    totalImports += imports.length;

    if (rel === "desk_model.ts" && imports.length > 0) {
      violations.push(
        `desk_model.ts must have 0 runtime imports (found ${imports.map((i) => i.path).join(", ")})`,
      );
    }

    const inUiLayer = rel.startsWith("ui/");
    const inComponentsLayer = rel.startsWith("components/");

    for (const imp of imports) {
      const kind: ImportKind = imp.kind;
      kindCounts[kind] = (kindCounts[kind] ?? 0) + 1;

      if (
        FORBIDDEN_GUEST_SPECIFIERS.has(imp.path) ||
        imp.path.startsWith("bun:")
      ) {
        violations.push(
          `${rel} imports host-only module '${imp.path}' (${kind}) inside QuickJS guest`,
        );
      }

      if (!inUiLayer && UI_ONLY_NSH_SPECIFIERS.has(imp.path)) {
        violations.push(
          `${rel} imports '${imp.path}' directly outside ui/ layer`,
        );
      }

      if (
        inComponentsLayer &&
        (imp.path === "../App" || imp.path === "../App.tsx")
      ) {
        violations.push(
          `${rel} imports root '../App' (breaks acyclic boundary)`,
        );
      }
    }
  }

  return {
    scannedFiles,
    totalImports,
    importKinds: kindCounts,
    violations,
  };
}

export function parseNshVersionOutput(raw: string): ParsedNshVersion {
  const clean = stripAnsi(raw).trim();
  const match =
    /\bnsh\s+(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\s+\(([0-9a-fA-F]+)\))?/.exec(
      clean,
    );
  if (!match) {
    return { raw: clean, semver: null, gitSha: null };
  }
  return {
    raw: clean,
    semver: match[1] ?? null,
    gitSha: match[2] ?? null,
  };
}

/**
 * Parses `nsh verify --root <root.pub> <pkg.nshpkg>` output:
 * `valid: ops.sportsdesk.desk 0.1.0 (build 1), release key 1fc87b89f4b58e40, sha256 <64hex>, ...`
 */
export function parseNshVerifyOutput(raw: string): ParsedNshVerifyOutput {
  const clean = stripAnsi(raw).trim();
  const match =
    /^valid:\s+(\S+)\s+(\S+)\s+\(build\s+(\d+)\),\s+release key\s+([0-9a-fA-F]+),\s+sha256\s+([0-9a-fA-F]{64})\b/m.exec(
      clean,
    );
  if (!match) {
    return {
      valid: false,
      appId: null,
      version: null,
      build: null,
      releaseKeyId: null,
      sha256: null,
      raw: clean,
    };
  }
  return {
    valid: true,
    appId: match[1] ?? null,
    version: match[2] ?? null,
    build: match[3] !== undefined ? Number.parseInt(match[3], 10) : null,
    releaseKeyId: match[4] ? match[4].toLowerCase() : null,
    sha256: match[5] ? match[5].toLowerCase() : null,
    raw: clean,
  };
}

export function parseNshKeygenId(raw: string): string | null {
  const clean = stripAnsi(raw).trim();
  const match = /\bkey\s+([0-9a-fA-F]{8,64}):/.exec(clean);
  return match?.[1] ? match[1].toLowerCase() : null;
}

/**
 * Classifies an `nsh.json` manifest into one of the three NSH project modes
 * documented at `https://nsh.dev/docs/project-structure/`:
 *   - `"rust"`: `"rust"` and `"root"` are both set (Rust-only app, no `App.tsx`)
 *   - `"mixed"`: `"rust"` is set without `"root"` (TSX UI calling Rust `nsh/host`)
 *   - `"tsx"`: TypeScript/TSX app rooted at `App.tsx`
 */
export function detectNshProjectMode(manifest: unknown): NshProjectMode {
  if (typeof manifest !== "object" || manifest === null) {
    return "tsx";
  }
  const rec = manifest as Record<string, unknown>;
  const hasRust =
    (typeof rec["rust"] === "string" && rec["rust"].trim().length > 0) ||
    (typeof rec["rust"] === "object" && rec["rust"] !== null);
  const hasRoot =
    typeof rec["root"] === "string" && rec["root"].trim().length > 0;
  if (hasRust && hasRoot) return "rust";
  if (hasRust) return "mixed";
  return "tsx";
}

export function summarizeNshManifest(raw: unknown): NshManifestSummary {
  const rec =
    typeof raw === "object" && raw !== null
      ? (raw as Record<string, unknown>)
      : {};
  const caps =
    typeof rec["capabilities"] === "object" && rec["capabilities"] !== null
      ? Object.keys(rec["capabilities"] as Record<string, unknown>).sort()
      : [];
  const mode = detectNshProjectMode(rec);
  return {
    name: typeof rec["name"] === "string" ? rec["name"] : null,
    id: typeof rec["id"] === "string" ? rec["id"] : null,
    version: typeof rec["version"] === "string" ? rec["version"] : null,
    build: typeof rec["build"] === "number" ? rec["build"] : null,
    minRuntime:
      typeof rec["minRuntime"] === "string" ? rec["minRuntime"] : null,
    theme: typeof rec["theme"] === "string" ? rec["theme"] : null,
    appearance:
      typeof rec["appearance"] === "string" ? rec["appearance"] : null,
    mode,
    hasRust: mode === "rust" || mode === "mixed",
    hasRoot: typeof rec["root"] === "string" && rec["root"].trim().length > 0,
    capabilityKeys: caps,
  };
}

/**
 * Parses `nsh` CLI output according to `https://nsh.dev/docs/cli/#output`:
 *   - `✓` — a step that finished
 *   - `→` — a server's URL
 *   - `•` — an event from a device
 *   - `warn` — a static-check warning
 *   - `error` — a failure
 *   - plain lines — the app's own `console` logs
 */
export function parseNshCliOutput(raw: string): ParsedNshCliOutput {
  const steps: string[] = [];
  const urls: string[] = [];
  const events: string[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];
  const logs: string[] = [];

  for (const rawLine of raw.split(/\r?\n/)) {
    const clean = stripAnsi(rawLine).trim();
    if (clean.length === 0) continue;

    if (clean.startsWith("✓")) {
      steps.push(clean.slice(1).trim());
    } else if (clean.startsWith("→")) {
      urls.push(clean.slice(1).trim());
    } else if (clean.startsWith("•")) {
      events.push(clean.slice(1).trim());
    } else if (/^warn(?::|\b)/i.test(clean)) {
      warnings.push(clean);
    } else if (/^error(?::|\b|\[)/i.test(clean)) {
      errors.push(clean);
    } else {
      logs.push(clean);
    }
  }

  return { steps, urls, events, warnings, errors, logs };
}

function classifyArtifactKind(relativePath: string): NshArtifactKind {
  const normalized = relativePath.replaceAll("\\", "/");
  if (normalized === "bundle.nshc" || normalized.endsWith(".nshc")) {
    return "bytecode";
  }
  if (normalized === "bundle.js") {
    return "js-bundle";
  }
  if (normalized === "bundle.js.map" || normalized.endsWith(".map")) {
    return "sourcemap";
  }
  if (normalized === "capabilities.json") {
    return "capabilities";
  }
  if (normalized === "app.json") {
    return "app-metadata";
  }
  if (normalized.endsWith(".nshpkg")) {
    return "nshpkg";
  }
  if (normalized.startsWith("web/")) {
    return "web-asset";
  }
  return "other";
}

export async function collectNshBuildArtifacts(
  outDir: string,
): Promise<NshArtifactsInventory> {
  const glob = new Bun.Glob("**/*");
  const artifacts: NshBuildArtifactEntry[] = [];
  let scannedAny = false;

  try {
    for await (const rel of glob.scan({
      cwd: outDir,
      onlyFiles: true,
      dot: false,
    })) {
      scannedAny = true;
      const normalizedRel = rel.replaceAll("\\", "/");
      const fullPath = path.join(outDir, rel);
      const file = Bun.file(fullPath);
      if (!(await file.exists())) continue;
      const bytes = await file.bytes();
      const hasher = new Bun.CryptoHasher("sha256");
      hasher.update(bytes);
      artifacts.push({
        relativePath: normalizedRel,
        kind: classifyArtifactKind(normalizedRel),
        bytes: bytes.byteLength,
        sha256: hasher.digest("hex"),
      });
    }
  } catch {
    // ignore: missing or unreadable output directory reports exists: false
    return {
      outDir,
      exists: false,
      totalFiles: 0,
      totalBytes: 0,
      artifacts: [],
    };
  }

  artifacts.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  const totalBytes = artifacts.reduce((sum, item) => sum + item.bytes, 0);

  return {
    outDir,
    exists:
      scannedAny || (await Bun.file(path.join(outDir, "bundle.js")).exists()),
    totalFiles: artifacts.length,
    totalBytes,
    artifacts,
  };
}

export class InspectableNshDoctorReport extends CliInspectCard {
  readonly inspectLabel = "NSH desk doctor";
  readonly data: NshDoctorReportData;

  constructor(data: NshDoctorReportData) {
    super();
    this.data = data;
  }

  inspectBody(options: CliInspectContext): string {
    const colors = options.colors;
    const verdict = this.data.ok ? "READY" : "FAILED";
    const binSummary = this.data.binary
      ? `${this.data.binary.bin} (${this.data.binary.source})`
      : "missing";
    const verSummary = this.data.version ? this.data.version.raw : "unknown";
    const modeSummary = this.data.manifest
      ? this.data.manifest.mode
      : "unknown";
    const originSummary = this.data.origin.ok
      ? `${this.data.origin.origin} [${this.data.origin.source}]`
      : `ERROR: ${this.data.origin.error}`;

    const header = [
      `${padDisplay("NSH Desk Doctor", 20)}: ${verdict}`,
      `${padDisplay("App directory", 20)}: ${this.data.appDir}`,
      `${padDisplay("NSH binary", 20)}: ${binSummary}`,
      `${padDisplay("NSH version", 20)}: ${verSummary} (Bun ${this.data.bunVersion})`,
      `${padDisplay("Project mode", 20)}: ${modeSummary}`,
      `${padDisplay("Sportsdesk origin", 20)}: ${originSummary}`,
    ].join("\n");

    const table = Bun.inspect.table(
      this.data.checks.map((row) => ({
        check: row.check,
        status: row.status.toUpperCase(),
        detail: row.detail,
      })),
      ["check", "status", "detail"],
      { colors },
    );

    return `${header}\n\n${table.trimEnd()}`;
  }
}

export class InspectableNshArtifactsReport extends CliInspectCard {
  readonly inspectLabel = "NSH build artifacts";
  readonly data: NshArtifactsInventory;

  constructor(data: NshArtifactsInventory) {
    super();
    this.data = data;
  }

  inspectBody(options: CliInspectContext): string {
    const colors = options.colors;
    const header = [
      `${padDisplay("NSH Output Dir", 18)}: ${this.data.outDir}`,
      `${padDisplay("Artifact Count", 18)}: ${this.data.totalFiles} file(s) (${this.data.totalBytes.toLocaleString("en-US")} B)`,
    ].join("\n");

    if (this.data.artifacts.length === 0) {
      return `${header}\n\n(no build artifacts present — run 'bun run nsh:build' first)`;
    }

    const table = Bun.inspect.table(
      this.data.artifacts.map((item) => ({
        artifact: item.relativePath,
        kind: item.kind,
        bytes: item.bytes,
        sha256: item.sha256.slice(0, 16),
      })),
      ["artifact", "kind", "bytes", "sha256"],
      { colors },
    );
    return `${header}\n\n${table.trimEnd()}`;
  }
}

export class InspectableNshSignVerifyReport extends CliInspectCard {
  readonly inspectLabel = "NSH sign & verify";
  readonly data: NshSignVerifyReportData;

  constructor(data: NshSignVerifyReportData) {
    super();
    this.data = data;
  }

  inspectBody(options: CliInspectContext): string {
    const colors = options.colors;
    const verdict = this.data.ok ? "PASS" : "FAIL";
    const header = [
      `${padDisplay("NSH Sign & Verify", 20)}: ${verdict} (${this.data.durationMs.toFixed(1)} ms)`,
      `${padDisplay("Package App ID", 20)}: ${this.data.appId ?? "unknown"} ${this.data.version ?? ""} (build ${this.data.build ?? "?"})`,
      `${padDisplay("Root / Release Key", 20)}: ${this.data.rootKeyId ?? "n/a"} -> ${this.data.releaseKeyId ?? "n/a"}`,
      `${padDisplay("Package Digest", 20)}: ${this.data.packageSha256 ?? "n/a"} (${this.data.packageBytes.toLocaleString("en-US")} B)`,
    ].join("\n");
    const table = Bun.inspect.table(
      [
        {
          gate: "verify --root <root.pub>",
          status: this.data.verifiedValid ? "PASS" : "FAIL",
        },
        {
          gate: "verify --revocations <revoked>",
          status: this.data.revocationRejected ? "PASS" : "FAIL",
        },
      ],
      ["gate", "status"],
      { colors },
    );
    return `${header}\n\n${table.trimEnd()}`;
  }
}

export class InspectableNshVerifyReport extends CliInspectCard {
  readonly inspectLabel = "NSH verify loop";
  readonly data: NshVerifyLoopReportData;

  constructor(data: NshVerifyLoopReportData) {
    super();
    this.data = data;
  }

  inspectBody(options: CliInspectContext): string {
    const colors = options.colors;
    const statusLabel = this.data.ok ? "PASS" : "FAIL";
    const header = `${padDisplay("NSH Verify Loop", 18)}: ${statusLabel} (${this.data.totalDurationMs.toFixed(1)} ms)`;
    const table = Bun.inspect.table(
      this.data.steps.map((s) => ({
        step: `nsh ${s.step}`,
        exit: s.exitCode,
        durationMs: Number(s.durationMs.toFixed(1)),
        steps: s.stepCount,
        warnings: s.warningCount,
        errors: s.errorCount,
        detail: s.detail ?? "",
      })),
      ["step", "exit", "durationMs", "steps", "warnings", "errors", "detail"],
      { colors },
    );
    return `${header}\n\n${table.trimEnd()}`;
  }
}

async function resolveGitCommonRoot(cwd: string): Promise<string> {
  const proc = Bun.spawn(
    [
      "git",
      "-C",
      cwd,
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [out, code] = await Promise.all([proc.stdout.text(), proc.exited]);
  if (code === 0) {
    const gitCommonDir = out.trim();
    if (gitCommonDir.length > 0) {
      return path.dirname(gitCommonDir);
    }
  }
  return cwd;
}

export async function resolveNshBinary(
  repoRoot: string,
  env: Record<string, string | undefined> = Bun.env,
): Promise<ResolvedNshBinary> {
  const explicit = env["NSH_BIN"]?.trim();
  if (explicit) {
    if (!(await Bun.file(explicit).exists())) {
      throw new Error(
        `[nsh-desk] NSH_BIN='${explicit}' does not exist on disk`,
      );
    }
    return { bin: explicit, source: "env:NSH_BIN" };
  }

  const fromPath = Bun.which("nsh", { PATH: env["PATH"] ?? "" });
  if (fromPath) {
    return { bin: fromPath, source: "PATH" };
  }

  const commonRoot = await resolveGitCommonRoot(repoRoot);
  const workspaceCandidates = [
    path.join(repoRoot, ".agents", "tools", "nsh", "bin", "nsh"),
    path.join(commonRoot, ".agents", "tools", "nsh", "bin", "nsh"),
  ];
  for (const candidate of workspaceCandidates) {
    if (await Bun.file(candidate).exists()) {
      return { bin: candidate, source: "workspace:.agents/tools/nsh" };
    }
  }

  const home = env["HOME"]?.trim();
  const homeCandidate = home ? path.join(home, ".nsh", "bin", "nsh") : null;
  if (homeCandidate && (await Bun.file(homeCandidate).exists())) {
    return { bin: homeCandidate, source: "home:.nsh" };
  }

  const tried = [
    "$NSH_BIN",
    "$PATH (nsh)",
    ...workspaceCandidates,
    ...(homeCandidate ? [homeCandidate] : []),
  ];
  throw new Error(
    `[nsh-desk] Native Shell CLI ('nsh') not found. Tried: ${tried.join(", ")}. Install via https://nsh.dev/docs/installation.`,
  );
}

export async function tryResolveNshBinary(
  repoRoot: string,
  env: Record<string, string | undefined> = Bun.env,
): Promise<ResolvedNshBinary | null> {
  try {
    return await resolveNshBinary(repoRoot, env);
  } catch {
    // ignore: optional nsh binary lookup returns null when not installed
    return null;
  }
}

const APP_ENTRY_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "build",
  "test",
  "check",
  "dev",
  "run",
  "package",
  "publish",
]);

const FLAGS_WITH_VALUE: ReadonlySet<string> = new Set([
  "-o",
  "--out",
  "--filter",
  "--junit",
  "--target",
  "--browser",
  "--web-host",
  "--display",
  "--tsc",
  "--port",
  "--device",
  "--name",
  "--window-size",
  "--id",
  "--app-version",
  "--build",
  "--icon",
  "--sign",
  "--profile",
  "--keystore",
  "--key-alias",
  "--keystore-password",
  "--abi",
  "--key",
  "--cert",
  "--root",
  "--apps",
  "--days",
  "--extend",
  "--sequence",
  "--package",
  "--revocations",
  "--source-map",
  "--min-runtime",
  "--template",
  "--url",
  "--valid-days",
  "--valid-hours",
  "--reason",
  "--from-version",
  "--to-version",
]);

function hasExplicitPositionalEntry(tokens: readonly string[]): boolean {
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok === "--limits") {
      const next = tokens[i + 1];
      if (next !== undefined && !next.startsWith("-") && next.includes("=")) {
        i += 1;
      }
      continue;
    }
    if (FLAGS_WITH_VALUE.has(tok)) {
      i += 1;
      continue;
    }
    if (tok.startsWith("-")) {
      continue;
    }
    return true;
  }
  return false;
}

function hasFlagOrInlineValue(
  tokens: readonly string[],
  shortFlag: string | null,
  longFlag: string,
): boolean {
  for (const tok of tokens) {
    if (shortFlag !== null && tok === shortFlag) return true;
    if (tok === longFlag || tok.startsWith(`${longFlag}=`)) return true;
  }
  return false;
}

/**
 * Builds the `nsh` CLI argument vector while preserving `nsh -V` / `--version`,
 * `nsh --help` / `help`, `nsh <command> --help`, non-entry signing/init subcommands
 * (`init`, `keygen`, `certify`, `verify`, `symbolicate`, `revoke`, `update-manifest`),
 * explicit `[ENTRY]` overrides (including `.nshpkg` re-signing in `publish`),
 * custom `-o` / `--out` in `package-web`, and `nsh check [ENTRY] -- <TSC ARGS>...`.
 */
export function buildNshArgv(
  appDir: string,
  argv: readonly string[],
): string[] {
  if (argv.length === 0) {
    return ["check", appDir];
  }

  const leadingFlags: string[] = [];
  let idx = 0;
  while (idx < argv.length) {
    const tok = argv[idx]!;
    if (tok === "-v" || tok === "--verbose") {
      leadingFlags.push(tok);
      idx += 1;
      continue;
    }
    if (
      tok === "-V" ||
      tok === "--version" ||
      tok === "-h" ||
      tok === "--help"
    ) {
      return [...argv];
    }
    break;
  }

  const subcommand = argv[idx];
  if (subcommand === undefined) {
    return [...leadingFlags, "check", appDir];
  }

  const rest = argv.slice(idx + 1);
  const dashDashIdx = rest.indexOf("--");
  const beforeDashDash = dashDashIdx >= 0 ? rest.slice(0, dashDashIdx) : rest;
  const fromDashDash = dashDashIdx >= 0 ? rest.slice(dashDashIdx) : [];

  const asksHelp = beforeDashDash.some((t) => t === "-h" || t === "--help");

  if (subcommand === "package-web") {
    if (asksHelp) {
      return [...leadingFlags, "package", ...beforeDashDash];
    }
    const entryArgs = hasExplicitPositionalEntry(beforeDashDash)
      ? []
      : [appDir];
    const targetArgs = hasFlagOrInlineValue(beforeDashDash, null, "--target")
      ? []
      : ["--target", "web"];
    const outArgs = hasFlagOrInlineValue(beforeDashDash, "-o", "--out")
      ? []
      : ["-o", path.join(appDir, ".nsh", "out", "web")];
    return [
      ...leadingFlags,
      "package",
      ...entryArgs,
      ...targetArgs,
      ...outArgs,
      ...beforeDashDash,
      ...fromDashDash,
    ];
  }

  if (asksHelp || !APP_ENTRY_SUBCOMMANDS.has(subcommand)) {
    return [...leadingFlags, subcommand, ...rest];
  }

  if (hasExplicitPositionalEntry(beforeDashDash)) {
    return [...leadingFlags, subcommand, ...rest];
  }

  const defaultBuildOutArgs =
    subcommand === "build" &&
    !hasFlagOrInlineValue(beforeDashDash, "-o", "--out")
      ? ["-o", path.join(appDir, ".nsh", "out")]
      : [];

  return [
    ...leadingFlags,
    subcommand,
    appDir,
    ...defaultBuildOutArgs,
    ...beforeDashDash,
    ...fromDashDash,
  ];
}

async function runCapturedNsh(
  bin: string,
  nshArgs: readonly string[],
  cwd: string,
  defaultCache: string,
): Promise<NshCapturedRun> {
  const startNs = Bun.nanoseconds();
  const child = Bun.spawn([bin, ...nshArgs], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...Bun.env,
      NSH_CACHE: Bun.env["NSH_CACHE"] ?? defaultCache,
    },
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    child.stdout.text(),
    child.stderr.text(),
    child.exited,
  ]);
  const durationMs = (Bun.nanoseconds() - startNs) / 1_000_000;
  const combined = [stdout, stderr].filter((s) => s.length > 0).join("\n");
  return {
    exitCode,
    durationMs,
    stdout,
    stderr,
    parsed: parseNshCliOutput(combined),
  };
}

export async function runNshDoctor(
  repoRoot: string,
  appDir: string,
  env: Record<string, string | undefined> = Bun.env,
): Promise<NshDoctorReportData> {
  const checks: NshDoctorCheck[] = [];
  let binary: ResolvedNshBinary | null = null;
  let version: ParsedNshVersion | null = null;
  let manifest: NshManifestSummary | null = null;

  try {
    binary = await resolveNshBinary(repoRoot, env);
    checks.push({
      check: "nsh binary",
      status: "ok",
      detail: `${binary.bin} (${binary.source})`,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    checks.push({
      check: "nsh binary",
      status: "fail",
      detail: msg,
    });
  }

  const commonRoot = await resolveGitCommonRoot(repoRoot);
  const defaultCache = path.join(commonRoot, ".agents", "tools", "nsh-cache");

  if (binary !== null) {
    const res = await runCapturedNsh(
      binary.bin,
      ["-V"],
      repoRoot,
      defaultCache,
    );
    if (res.exitCode === 0) {
      version = parseNshVersionOutput(`${res.stdout}\n${res.stderr}`);
      const semverOk =
        version.semver !== null &&
        Bun.semver.satisfies(version.semver, MINIMUM_NSH_RUNTIME_RANGE);
      checks.push({
        check: "nsh runtime semver",
        status: semverOk ? "ok" : "warn",
        detail:
          version.semver !== null
            ? `${version.raw} (${MINIMUM_NSH_RUNTIME_RANGE}: ${semverOk ? "satisfied" : "below baseline"})`
            : `unparsed version '${version.raw}'`,
      });
    } else {
      checks.push({
        check: "nsh runtime semver",
        status: "fail",
        detail: `nsh -V exited ${res.exitCode}`,
      });
    }
  }

  const manifestFile = Bun.file(path.join(appDir, "nsh.json"));
  if (await manifestFile.exists()) {
    try {
      const rawManifest: unknown = await manifestFile.json();
      manifest = summarizeNshManifest(rawManifest);
      const idOk = manifest.id === "ops.sportsdesk.desk";
      checks.push({
        check: "nsh.json manifest",
        status: idOk ? "ok" : "warn",
        detail: `id=${manifest.id ?? "unset"} mode=${manifest.mode} theme=${manifest.theme ?? "default"} caps=[${manifest.capabilityKeys.join(",")}]`,
      });

      if (manifest.minRuntime === null) {
        checks.push({
          check: "nsh.json minRuntime",
          status: "fail",
          detail: `missing minRuntime in nsh.json (expected >=${PINNED_NSH_RELEASE.version})`,
        });
      } else if (version !== null && version.semver !== null) {
        const minRange = `>=${manifest.minRuntime}`;
        const minOk = Bun.semver.satisfies(version.semver, minRange);
        checks.push({
          check: "nsh.json minRuntime",
          status: minOk ? "ok" : "fail",
          detail: `installed ${version.semver} vs required ${minRange}`,
        });
      } else {
        checks.push({
          check: "nsh.json minRuntime",
          status: "ok",
          detail: `declared minRuntime=${manifest.minRuntime}`,
        });
      }

      if (manifest.hasRust) {
        const cargoBin = Bun.which("cargo", { PATH: env["PATH"] ?? "" });
        checks.push({
          check: "cargo toolchain",
          status: cargoBin ? "ok" : "fail",
          detail:
            cargoBin ?? "cargo missing on PATH for Rust/mixed NSH project",
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      checks.push({
        check: "nsh.json manifest",
        status: "fail",
        detail: `invalid JSON: ${msg}`,
      });
    }
  } else {
    checks.push({
      check: "nsh.json manifest",
      status: "fail",
      detail: `missing ${path.join(appDir, "nsh.json")}`,
    });
  }

  if (manifest?.mode !== "rust") {
    const appTsxFile = Bun.file(path.join(appDir, "App.tsx"));
    if (await appTsxFile.exists()) {
      const src = await appTsxFile.text();
      const mountMatches = src.match(/\bmount\s*\(/g) ?? [];
      checks.push({
        check: "App.tsx root mount",
        status: mountMatches.length === 1 ? "ok" : "fail",
        detail:
          mountMatches.length === 1
            ? "single mount(App) entry verified"
            : `expected exactly 1 mount(...) call in App.tsx, found ${mountMatches.length}`,
      });
    } else {
      checks.push({
        check: "App.tsx root mount",
        status: "fail",
        detail: `missing ${path.join(appDir, "App.tsx")}`,
      });
    }
  }

  const tsconfigFile = Bun.file(path.join(appDir, "tsconfig.json"));
  if (await tsconfigFile.exists()) {
    try {
      const tsJson = (await tsconfigFile.json()) as { extends?: unknown };
      const extendsOk = tsJson.extends === "./.nsh/tsconfig.json";
      checks.push({
        check: "tsconfig.json",
        status: extendsOk ? "ok" : "warn",
        detail: extendsOk
          ? 'extends "./.nsh/tsconfig.json"'
          : `extends=${String(tsJson.extends ?? "unset")}`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      checks.push({
        check: "tsconfig.json",
        status: "fail",
        detail: `invalid JSON: ${msg}`,
      });
    }
  } else {
    checks.push({
      check: "tsconfig.json",
      status: "warn",
      detail: "tsconfig.json missing (run nsh check to generate)",
    });
  }

  const generatedTypesPath = path.join(
    appDir,
    ".nsh",
    "types",
    "nsh",
    "index.d.ts",
  );
  const hasGeneratedTypes = await Bun.file(generatedTypesPath).exists();
  checks.push({
    check: ".nsh/types declarations",
    status: hasGeneratedTypes ? "ok" : "warn",
    detail: hasGeneratedTypes
      ? "generated declarations present"
      : "missing .nsh/types/nsh/index.d.ts (run bun run nsh:check)",
  });

  const requiredSkills = ["nsh", "nsh-design-guides"] as const;
  const parsedSkillNames: string[] = [];
  let skillFailure: string | null = null;
  for (const skillDirName of requiredSkills) {
    const skillCandidates = [
      path.join(repoRoot, ".agents", "skills", skillDirName, "SKILL.md"),
      path.join(commonRoot, ".agents", "skills", skillDirName, "SKILL.md"),
    ];
    let skillFileFound: string | null = null;
    for (const candidate of skillCandidates) {
      if (await Bun.file(candidate).exists()) {
        skillFileFound = candidate;
        break;
      }
    }
    if (skillFileFound === null) {
      skillFailure = `missing .agents/skills/${skillDirName}/SKILL.md`;
      break;
    }
    try {
      const md = await Bun.file(skillFileFound).text();
      const fm = parseSkillFrontmatterYaml(md);
      parsedSkillNames.push(fm.name);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      skillFailure = `${skillDirName}/SKILL.md: ${msg}`;
      break;
    }
  }
  checks.push({
    check: "NSH skills YAML",
    status: skillFailure === null ? "ok" : "warn",
    detail:
      skillFailure === null
        ? `verified YAML frontmatter [${parsedSkillNames.join(", ")}]`
        : skillFailure,
  });

  if (manifest?.mode !== "rust") {
    const graphAudit = await auditNshModuleGraph(appDir);
    checks.push({
      check: "NSH module graph",
      status: graphAudit.violations.length === 0 ? "ok" : "fail",
      detail:
        graphAudit.violations.length === 0
          ? `Bun.Transpiler scanned ${graphAudit.scannedFiles} files (${graphAudit.totalImports} runtime imports, 0 boundary violations)`
          : graphAudit.violations.join("; "),
    });
  }

  let originResult: NshDoctorReportData["origin"];
  try {
    const resolved = resolveDeskOrigin(env["SPORTSDESK_ORIGIN"]);
    originResult = {
      ok: true,
      origin: resolved.origin,
      source: resolved.source,
    };
    checks.push({
      check: "SPORTSDESK_ORIGIN",
      status: "ok",
      detail: `${resolved.origin} [${resolved.source}]`,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    originResult = { ok: false, error: msg };
    checks.push({
      check: "SPORTSDESK_ORIGIN",
      status: "fail",
      detail: msg,
    });
  }

  const ok = checks.every((c) => c.status !== "fail");

  return {
    ok,
    appDir,
    binary,
    version,
    bunVersion: Bun.version,
    manifest,
    origin: originResult,
    checks,
  };
}

/** One captured `nsh` invocation (exit code, timing, raw streams, parsed output). */
export interface NshCapturedRun {
  readonly exitCode: number;
  readonly durationMs: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly parsed: ParsedNshCliOutput;
}

/** Runs `nsh <args>`; injectable so the sign/verify pipeline is testable without an `nsh` binary. */
export type NshCommandRunner = (
  nshArgs: readonly string[],
) => Promise<NshCapturedRun>;

/** Scratch-relative paths of the ephemeral signing pipeline (all inside one temp directory). */
export interface NshSignVerifyPaths {
  readonly rootBase: string;
  readonly releaseBase: string;
  readonly certPath: string;
  readonly pkgPath: string;
  readonly revocationsPath: string;
}

export function nshSignVerifyPaths(
  scratchDir: string,
  appId: string,
): NshSignVerifyPaths {
  return {
    rootBase: path.join(scratchDir, "root"),
    releaseBase: path.join(scratchDir, "release"),
    certPath: path.join(scratchDir, "release.cert"),
    pkgPath: path.join(scratchDir, `${appId}.nshpkg`),
    revocationsPath: path.join(scratchDir, "revocations.bin"),
  };
}

/** Certificates issued by the ephemeral root expire after this many days. */
export const NSH_SIGN_VERIFY_CERT_DAYS = 7;

/**
 * The exact, ordered `nsh` argv of every sign/verify step. `revoke` needs the package digest
 * `verify` reports, so it takes it as an argument instead of being precomputed.
 */
export function nshSignVerifyArgv(
  appDir: string,
  appId: string,
  paths: NshSignVerifyPaths,
): {
  readonly keygenRoot: readonly string[];
  readonly keygenRelease: readonly string[];
  readonly certify: readonly string[];
  readonly publish: readonly string[];
  readonly verify: readonly string[];
  readonly revoke: (packageSha256: string) => readonly string[];
  readonly verifyRevoked: readonly string[];
} {
  return {
    keygenRoot: ["keygen", paths.rootBase],
    keygenRelease: ["keygen", paths.releaseBase],
    certify: [
      "certify",
      "--root",
      `${paths.rootBase}.secret`,
      "--key",
      `${paths.releaseBase}.pub`,
      "--apps",
      appId,
      "--days",
      String(NSH_SIGN_VERIFY_CERT_DAYS),
      "-o",
      paths.certPath,
    ],
    publish: [
      "publish",
      appDir,
      "--key",
      `${paths.releaseBase}.secret`,
      "--cert",
      paths.certPath,
      "-o",
      paths.pkgPath,
    ],
    verify: ["verify", "--root", `${paths.rootBase}.pub`, paths.pkgPath],
    revoke: (packageSha256) => {
      if (!/^[0-9a-f]{64}$/.test(packageSha256)) {
        throw new Error(
          `[nsh-desk] revoke needs a 64-hex package sha256, got ${JSON.stringify(packageSha256)}`,
        );
      }
      return [
        "revoke",
        "--root",
        `${paths.rootBase}.secret`,
        "--sequence",
        "1",
        "--package",
        packageSha256,
        "-o",
        paths.revocationsPath,
      ];
    },
    verifyRevoked: [
      "verify",
      "--root",
      `${paths.rootBase}.pub`,
      "--revocations",
      paths.revocationsPath,
      paths.pkgPath,
    ],
  };
}

export interface NshSignVerifyOptions {
  readonly quiet?: boolean;
  /** Replaces the real `nsh` binary (tests); the default resolves and spawns `nsh`. */
  readonly run?: NshCommandRunner;
  /** Reads the published package's size; defaults to `Bun.file(path)`. */
  readonly packageSize?: (pkgPath: string) => Promise<number | null>;
}

async function defaultPackageSize(pkgPath: string): Promise<number | null> {
  const file = Bun.file(pkgPath);
  return (await file.exists()) ? file.size : null;
}

/**
 * Ephemerally runs the full NSH 0.5.0 signed runtime delivery & revocation pipeline
 * (`keygen` root & release -> `certify` -> `publish` `.nshpkg` -> `verify --root` -> `revoke` -> `verify --revocations` must reject)
 * inside an OS temporary scratch directory that is cleaned up unconditionally on exit.
 *
 * Fail-closed: every step's failure is recorded and stops the pipeline; `ok` is true only when
 * the package verified for the manifest's own app id, its digest was reported and the revoked
 * package was rejected. A manifest without an `id` is an error, never a default id.
 */
export async function runNshSignVerify(
  repoRoot: string,
  appDir: string,
  options: NshSignVerifyOptions = {},
): Promise<NshSignVerifyReportData> {
  const startNs = Bun.nanoseconds();
  let run = options.run;
  if (run === undefined) {
    const resolved = await resolveNshBinary(repoRoot);
    const commonRoot = await resolveGitCommonRoot(repoRoot);
    const defaultCache = path.join(commonRoot, ".agents", "tools", "nsh-cache");
    run = (nshArgs) =>
      runCapturedNsh(resolved.bin, nshArgs, repoRoot, defaultCache);
  }
  const packageSize = options.packageSize ?? defaultPackageSize;

  const manifestRaw: unknown = await Bun.file(
    path.join(appDir, "nsh.json"),
  ).json();
  const manifest = summarizeNshManifest(manifestRaw);
  const expectedAppId = manifest.id;

  const errors: string[] = [];
  let rootKeyId: string | null = null;
  let releaseKeyId: string | null = null;
  let packageBytes = 0;
  let parsedVerify: ParsedNshVerifyOutput | null = null;
  let verifiedValid = false;
  let revocationRejected = false;

  const failed = (step: string, res: NshCapturedRun): string =>
    `${step} failed (${res.exitCode}): ${res.stderr || res.stdout}`;

  if (expectedAppId === null || expectedAppId.trim() === "") {
    errors.push(`nsh.json in ${appDir} has no string "id" to sign and verify`);
  } else {
    const scratchToken = `nsh-desk-sign-${process.pid}-${Bun.nanoseconds().toString(36)}`;
    const scratchDir = path.join(tmpdir(), scratchToken);
    await Bun.write(path.join(scratchDir, ".keep"), "");
    const paths = nshSignVerifyPaths(scratchDir, expectedAppId);
    const argv = nshSignVerifyArgv(appDir, expectedAppId, paths);

    try {
      const rootKeygen = await run(argv.keygenRoot);
      if (rootKeygen.exitCode !== 0) {
        errors.push(failed("keygen root", rootKeygen));
      } else {
        rootKeyId = parseNshKeygenId(
          `${rootKeygen.stdout}\n${rootKeygen.stderr}`,
        );
      }

      const releaseKeygen = await run(argv.keygenRelease);
      if (releaseKeygen.exitCode !== 0) {
        errors.push(failed("keygen release", releaseKeygen));
      } else {
        releaseKeyId = parseNshKeygenId(
          `${releaseKeygen.stdout}\n${releaseKeygen.stderr}`,
        );
      }

      if (errors.length === 0) {
        const certifyRes = await run(argv.certify);
        if (certifyRes.exitCode !== 0) {
          errors.push(failed("certify", certifyRes));
        }
      }

      if (errors.length === 0) {
        const publishRes = await run(argv.publish);
        if (publishRes.exitCode !== 0) {
          errors.push(failed("publish", publishRes));
        } else {
          const size = await packageSize(paths.pkgPath);
          if (size === null) {
            errors.push(`publish exited 0 but missing output ${paths.pkgPath}`);
          } else if (size === 0) {
            errors.push(`publish exited 0 but ${paths.pkgPath} is empty`);
          } else {
            packageBytes = size;
          }
        }
      }

      if (errors.length === 0) {
        const verifyRes = await run(argv.verify);
        parsedVerify = parseNshVerifyOutput(
          `${verifyRes.stdout}\n${verifyRes.stderr}`,
        );
        if (verifyRes.exitCode !== 0 || !parsedVerify.valid) {
          errors.push(
            `verify failed (${verifyRes.exitCode}): ${parsedVerify.raw}`,
          );
        } else if (parsedVerify.appId !== expectedAppId) {
          errors.push(
            `verify appId mismatch: expected '${expectedAppId}', got '${parsedVerify.appId}'`,
          );
        } else if (parsedVerify.sha256 === null) {
          errors.push(
            "verify reported valid but no package sha256; cannot run the revocation check",
          );
        } else {
          verifiedValid = true;
        }
      }

      if (errors.length === 0 && parsedVerify?.sha256) {
        const revokeRes = await run(argv.revoke(parsedVerify.sha256));
        if (revokeRes.exitCode !== 0) {
          errors.push(failed("revoke", revokeRes));
        } else {
          const verifyRevoked = await run(argv.verifyRevoked);
          const combinedRevoked = stripAnsi(
            `${verifyRevoked.stdout}\n${verifyRevoked.stderr}`,
          );
          if (
            verifyRevoked.exitCode !== 0 &&
            /revoked/i.test(combinedRevoked)
          ) {
            revocationRejected = true;
          } else {
            errors.push(
              `expected revoked package to be rejected, got exit=${verifyRevoked.exitCode}: ${combinedRevoked.trim()}`,
            );
          }
        }
      }
    } finally {
      const cleanupProc = Bun.spawn(["rm", "-rf", scratchDir], {
        stdout: "ignore",
        stderr: "ignore",
      });
      await cleanupProc.exited;
    }
  }

  const durationMs = (Bun.nanoseconds() - startNs) / 1_000_000;
  const ok =
    errors.length === 0 &&
    verifiedValid &&
    revocationRejected &&
    packageBytes > 0;

  if (!options.quiet) {
    console.error(
      `[nsh-desk] sign-verify -> ${ok ? "✓" : "✗"} ${expectedAppId ?? "(no id)"} (${packageBytes.toLocaleString("en-US")} B, sha256=${parsedVerify?.sha256?.slice(0, 12) ?? "n/a"}, revocation=${revocationRejected ? "rejected" : "failed"}, ${durationMs.toFixed(1)}ms)`,
    );
  }

  return {
    ok,
    durationMs,
    appId: parsedVerify?.appId ?? null,
    version: parsedVerify?.version ?? null,
    build: parsedVerify?.build ?? null,
    rootKeyId,
    releaseKeyId: parsedVerify?.releaseKeyId ?? releaseKeyId,
    packageBytes,
    packageSha256: parsedVerify?.sha256 ?? null,
    verifiedValid,
    revocationRejected,
    errors,
  };
}

export async function runNshVerifyLoop(
  repoRoot: string,
  appDir: string,
  options: {
    readonly allowWarnings: boolean;
    readonly quiet: boolean;
    readonly skipWeb?: boolean;
  },
): Promise<NshVerifyLoopReportData> {
  const resolved = await resolveNshBinary(repoRoot);
  const commonRoot = await resolveGitCommonRoot(repoRoot);
  const defaultCache = path.join(commonRoot, ".agents", "tools", "nsh-cache");

  const runStep = async (
    step: "check" | "build" | "test" | "package-web",
  ): Promise<{
    readonly stepResult: NshVerifyStepResult;
    readonly stdout: string;
    readonly stderr: string;
    readonly ok: boolean;
  }> => {
    const nshArgs = buildNshArgv(appDir, [step]);
    if (!options.quiet) {
      console.error(
        `[nsh-desk] verify-loop -> 'nsh ${nshArgs.join(" ")}' via ${resolved.bin} (${resolved.source})`,
      );
    }
    const res = await runCapturedNsh(
      resolved.bin,
      nshArgs,
      repoRoot,
      defaultCache,
    );
    let detail: string | undefined;
    let extraErrors: string[] = [];

    if (step === "package-web" && res.exitCode === 0) {
      const webOutDir = path.join(appDir, ".nsh", "out", "web");
      const webInv = await collectNshBuildArtifacts(webOutDir);
      const hasIndexHtml = webInv.artifacts.some(
        (a) =>
          a.relativePath.endsWith("/index.html") ||
          a.relativePath === "index.html",
      );
      const hasWasm = webInv.artifacts.some((a) =>
        a.relativePath.endsWith(".wasm"),
      );
      if (!hasIndexHtml || !hasWasm) {
        extraErrors = [
          `package-web missing index.html (${hasIndexHtml}) or .wasm (${hasWasm}) in ${webOutDir}`,
        ];
      } else {
        detail = `${webInv.totalFiles} files (${(webInv.totalBytes / (1024 * 1024)).toFixed(1)} MB)`;
      }
    }

    const allErrors = [...res.parsed.errors, ...extraErrors];
    const failedWarningGate =
      !options.allowWarnings && res.parsed.warnings.length > 0;
    return {
      stepResult: {
        step,
        exitCode:
          res.exitCode === 0 && extraErrors.length > 0 ? 1 : res.exitCode,
        durationMs: res.durationMs,
        stepCount: res.parsed.steps.length,
        warningCount: res.parsed.warnings.length,
        errorCount: allErrors.length,
        warnings: res.parsed.warnings,
        errors: allErrors,
        ...(detail !== undefined ? { detail } : {}),
      },
      stdout: res.stdout,
      stderr: res.stderr,
      ok: res.exitCode === 0 && extraErrors.length === 0 && !failedWarningGate,
    };
  };

  const results: NshVerifyStepResult[] = [];
  const loopStartNs = Bun.nanoseconds();

  // `nsh check` and `nsh build` are independent; run them concurrently before `nsh test`.
  const [checkOut, buildOut] = await Promise.all([
    runStep("check"),
    runStep("build"),
  ]);
  for (const out of [checkOut, buildOut]) {
    if (!options.quiet) {
      if (out.stdout.length > 0) process.stderr.write(out.stdout);
      if (out.stderr.length > 0) process.stderr.write(out.stderr);
    }
    results.push(out.stepResult);
  }

  let allOk = checkOut.ok && buildOut.ok;
  if (allOk) {
    const testPromise = runStep("test");
    const signPromise = runNshSignVerify(repoRoot, appDir, {
      quiet: options.quiet,
    });
    const webPromise = options.skipWeb ? null : runStep("package-web");

    const [testOut, signReport, webOut] = await Promise.all([
      testPromise,
      signPromise,
      webPromise,
    ]);

    if (!options.quiet) {
      if (testOut.stdout.length > 0) process.stderr.write(testOut.stdout);
      if (testOut.stderr.length > 0) process.stderr.write(testOut.stderr);
    }
    results.push(testOut.stepResult);

    if (webOut !== null) {
      results.push(webOut.stepResult);
    }

    results.push({
      step: "sign-verify",
      exitCode: signReport.ok ? 0 : 1,
      durationMs: signReport.durationMs,
      stepCount: signReport.ok ? 6 : 0,
      warningCount: 0,
      errorCount: signReport.errors.length,
      warnings: [],
      errors: signReport.errors,
      detail: signReport.ok
        ? `.nshpkg ${(signReport.packageBytes / 1024).toFixed(0)} KB · sha256:${signReport.packageSha256?.slice(0, 12) ?? "n/a"} · revoke✓`
        : signReport.errors.join("; "),
    });

    allOk = testOut.ok && signReport.ok && (webOut === null ? true : webOut.ok);
  }

  const expectedSteps = options.skipWeb ? 4 : 5;
  const totalDurationMs = (Bun.nanoseconds() - loopStartNs) / 1_000_000;
  return {
    ok: allOk && results.length === expectedSteps,
    allowWarnings: options.allowWarnings,
    totalDurationMs,
    steps: results,
  };
}

function printWrapperHelp(): void {
  console.log(`nsh-desk CLI — Sportsdesk Native Shell operator & CI wrapper

Usage:
  bun run scripts/nsh_desk_cli.ts <command> [flags...]
  ./bin/dx nsh <command> [flags...]

Wrapper commands (Bun-native diagnostics & verification):
  doctor [--json|--yaml]               Inspect nsh binary, semver, nsh.json mode/caps, skills YAML & origin
  artifacts [--json|--yaml]            Inventory .nsh/out bytecode/JS/web artifacts with SHA-256 digests
  sign-verify [--json|--yaml]          Ephemeral keygen -> certify -> publish (.nshpkg) -> verify -> revoke check
  verify-loop [--allow-warnings] [--skip-web] [--json|--yaml]
                                       Run 'nsh check' + 'nsh build' (0 warnings) -> 'nsh test' + 'package-web' + 'sign-verify'
  package-web [-o <dir>] [flags...]    Package standalone web bundle (defaults to packages/nsh-desk/.nsh/out/web)

Forwarded NSH CLI commands (https://nsh.dev/docs/cli/):
  check | build | test | dev | run | package | publish
  init | keygen | certify | verify | symbolicate | revoke | update-manifest | help
  -V, --version | -h, --help | -v, --verbose`);
}

async function main(): Promise<void> {
  const repoRoot = path.resolve(import.meta.dir, "..");
  const appDir = path.join(repoRoot, "packages", "nsh-desk");
  const args = Bun.argv.slice(2);
  const first = args[0];

  if (first === "wrapper-help") {
    printWrapperHelp();
    return;
  }

  if (first === "doctor") {
    const rest = args.slice(1);
    if (rest.includes("-h") || rest.includes("--help")) {
      printWrapperHelp();
      return;
    }
    const format = resolveCliReportFormat(rest);
    const report = await runNshDoctor(repoRoot, appDir);
    console.log(
      formatCliReportOutput(
        report,
        new InspectableNshDoctorReport(report),
        format,
      ),
    );
    process.exit(report.ok ? 0 : 1);
  }

  if (first === "artifacts") {
    const rest = args.slice(1);
    if (rest.includes("-h") || rest.includes("--help")) {
      printWrapperHelp();
      return;
    }
    const format = resolveCliReportFormat(rest);
    const outDir = path.join(appDir, ".nsh", "out");
    const inventory = await collectNshBuildArtifacts(outDir);
    console.log(
      formatCliReportOutput(
        inventory,
        new InspectableNshArtifactsReport(inventory),
        format,
      ),
    );
    return;
  }

  if (first === "sign-verify") {
    const rest = args.slice(1);
    if (rest.includes("-h") || rest.includes("--help")) {
      printWrapperHelp();
      return;
    }
    const format = resolveCliReportFormat(rest);
    const report = await runNshSignVerify(repoRoot, appDir, {
      quiet: format !== "inspect",
    });
    console.log(
      formatCliReportOutput(
        report,
        new InspectableNshSignVerifyReport(report),
        format,
      ),
    );
    process.exit(report.ok ? 0 : 1);
  }

  if (first === "verify-loop") {
    const rest = args.slice(1);
    if (rest.includes("-h") || rest.includes("--help")) {
      printWrapperHelp();
      return;
    }
    const format = resolveCliReportFormat(rest);
    const allowWarnings = rest.includes("--allow-warnings");
    const skipWeb = rest.includes("--skip-web");
    const report = await runNshVerifyLoop(repoRoot, appDir, {
      allowWarnings,
      skipWeb,
      quiet: format !== "inspect",
    });
    console.log(
      formatCliReportOutput(
        report,
        new InspectableNshVerifyReport(report),
        format,
      ),
    );
    process.exit(report.ok ? 0 : 1);
  }

  const resolved = await resolveNshBinary(repoRoot);
  const commonRoot = await resolveGitCommonRoot(repoRoot);
  const defaultCache = path.join(commonRoot, ".agents", "tools", "nsh-cache");
  const nshArgs = buildNshArgv(appDir, args);

  console.error(
    `[nsh-desk] running 'nsh ${nshArgs.join(" ")}' via ${resolved.bin} (${resolved.source})`,
  );

  const child = Bun.spawn([resolved.bin, ...nshArgs], {
    cwd: repoRoot,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
    env: {
      ...Bun.env,
      NSH_CACHE: Bun.env["NSH_CACHE"] ?? defaultCache,
    },
  });

  const exitCode = await child.exited;
  process.exit(exitCode);
}

if (import.meta.main) {
  await main();
}
