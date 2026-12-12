/**
 * @file lib/agent_guards.ts
 * @description Mechanical rules that used to live as AGENTS.md prose. Each rule is a pure scan
 * over `{ path, text }` so `tests/agent_guards.test.ts` can prove it bites; the CLI is
 * `scripts/check_agent_guards.ts` (`bun run check:agent-guards`).
 *
 * TypeScript and TSX rules match the compiler AST, so a comment, a string literal, or a
 * local helper with the same name cannot trip them. Shell, YAML, Markdown, and package.json
 * commands stay text scans: they are not TypeScript.
 */

import ts from "typescript";

export type AgentGuardRule =
  | "semver-range-floor"
  | "npm-semver-import"
  | "verbose-fetch-assignment"
  | "dotenv-shell-read"
  | "bun-runtime-flag-after-entry"
  | "bun-check-multi-entry"
  | "bun-x-declared-bin"
  | "bun-profile-cpu-flag"
  | "bun-glob-brace-slash"
  | "test-real-keychain";

export interface AgentGuardFile {
  readonly path: string;
  readonly text: string;
}

export interface AgentGuardViolation {
  readonly rule: AgentGuardRule;
  readonly path: string;
  readonly line: number;
  readonly excerpt: string;
  readonly fix: string;
}

export interface AgentGuardAllowance {
  readonly rule: AgentGuardRule;
  readonly path: string;
  readonly reason: string;
}

/** Every exception names its file and its reason; a stale entry fails the gate. */
export const AGENT_GUARD_ALLOWLIST: readonly AgentGuardAllowance[] = [
  {
    rule: "semver-range-floor",
    path: "tests/nsh_desk_contract.test.ts",
    reason:
      "Asserts the stable-only NSH baseline that nsh_desk_cli.ts enforces.",
  },
  {
    rule: "npm-semver-import",
    path: "tests/market_index.test.ts",
    reason:
      "Matches upstream Harness install (`includePrerelease: true`), which Bun.semver cannot express.",
  },
  {
    rule: "verbose-fetch-assignment",
    path: "scripts/wagers_by_state_capture.ts",
    reason: "--verbose-fetch is refused unless the target is loopback.",
  },
  {
    rule: "bun-x-declared-bin",
    path: "scripts/deploy/deploy_docs.sh",
    reason:
      "Fallback only when bin/wrangler is absent: it wants the Cloudflare wrangler registry package.",
  },
  {
    rule: "bun-glob-brace-slash",
    path: "tests/bun_v144_hardened_surfaces.test.ts",
    reason: "Asserts Glob.match() on brace globstars; it never scans.",
  },
  {
    rule: "test-real-keychain",
    path: "tests/bun_eval_patterns.test.ts",
    reason:
      "macOS-only Bun.secrets capability probe on the credential-free `dx-probe` service (KEYCHAIN_PROBE_SERVICE).",
  },
  {
    rule: "test-real-keychain",
    path: "tests/support/capabilities.ts",
    reason:
      "hasSecretsWrite probe for that test: same `dx-probe` service, darwin and non-CI only.",
  },
  {
    rule: "test-real-keychain",
    path: "tests/keychain_guard.test.ts",
    reason:
      "Rule fixtures and the mutation proof; every call there runs under the runtime guard and must be denied.",
  },
];

/** Runtime flags that only mean something before the entrypoint; after it they reach argv. */
const BUN_RUNTIME_ONLY_FLAGS = [
  "--smol",
  "--hot",
  "--inspect",
  "--inspect-wait",
  "--inspect-brk",
  "--cpu-prof",
  "--cpu-prof-md",
  "--heap-prof",
  "--no-env-file",
  "--console-depth",
  "--no-orphans",
] as const;

const CODE_EXT = /\.(?:[cm]?[jt]sx?)$/;
const SHELL_PATH = /(?:\.sh$|^bin\/dx$|^bin\/wrangler$|^\.githooks\/)/;
const WORKFLOW_PATH = /^\.github\/workflows\/.+\.ya?ml$/;
const TEST_PATH = /(?:^|\/)tests?\/|\.test\.[cm]?[jt]sx?$/;

function isCode(path: string): boolean {
  return CODE_EXT.test(path);
}

function isExecutedScriptSurface(path: string): boolean {
  return (
    SHELL_PATH.test(path) ||
    WORKFLOW_PATH.test(path) ||
    path === "package.json" ||
    /^packages\/[^/]+\/package\.json$/.test(path)
  );
}

function lineOf(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

function excerptAt(text: string, index: number): string {
  const start = text.lastIndexOf("\n", index) + 1;
  const end = text.indexOf("\n", index);
  return text
    .slice(start, end === -1 ? undefined : end)
    .trim()
    .slice(0, 160);
}

/** `bun …` command lines in package.json `scripts` values, or the whole text for shell/CI. */
function commandLines(file: AgentGuardFile): { line: number; cmd: string }[] {
  if (file.path.endsWith("package.json")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(file.text);
    } catch {
      // ignore: malformed package.json is caught by manifest/pm gates
      return [];
    }
    const scripts =
      typeof parsed === "object" && parsed !== null && "scripts" in parsed
        ? (parsed as { scripts?: Record<string, unknown> }).scripts
        : undefined;
    const out: { line: number; cmd: string }[] = [];
    for (const [name, value] of Object.entries(scripts ?? {})) {
      if (typeof value !== "string") continue;
      const at = file.text.indexOf(`"${name}":`);
      out.push({ line: at === -1 ? 1 : lineOf(file.text, at), cmd: value });
    }
    return out;
  }
  return file.text.split("\n").map((cmd, i) => ({ line: i + 1, cmd }));
}

/** Split one shell-ish command into `bun` invocations (`a && bun x; bun y | z`). */
function bunInvocations(cmd: string): string[][] {
  const out: string[][] = [];
  for (const segment of cmd.split(/&&|\|\||[;|]/)) {
    const tokens = segment
      .trim()
      .replace(/^(?:-\s+)?(?:run:\s*)?/, "")
      .split(/\s+/)
      .filter(Boolean);
    while (tokens.length > 0 && /^[A-Z_][A-Z0-9_]*=/.test(tokens[0] ?? "")) {
      tokens.shift();
    }
    if (tokens[0] === "bun" || tokens[0] === "exec") {
      if (tokens[0] === "exec") tokens.shift();
      if (tokens[0] === "bun") out.push(tokens);
    }
  }
  return out;
}

/** Bun subcommands that are not a script/file entrypoint; flag order there is not argv-sensitive. */
const BUN_NON_ENTRY_SUBCOMMANDS = new Set([
  "add",
  "audit",
  "build",
  "check",
  "ci",
  "create",
  "dedupe",
  "exec",
  "fmt",
  "i",
  "info",
  "init",
  "install",
  "link",
  "lint",
  "outdated",
  "patch",
  "pm",
  "prune",
  "publish",
  "remove",
  "test",
  "unlink",
  "update",
  "upgrade",
  "why",
  "x",
]);

/**
 * Index of the entry token (`run <x>` target or bare file) in a `bun …` token list, or -1 when
 * the invocation is a non-entry subcommand (`bun ci`, `bun fmt`, `bun x`, …).
 */
function entryIndex(tokens: readonly string[]): number {
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i] ?? "";
    if (t.startsWith("-")) {
      if (
        !t.includes("=") &&
        /^--(?:filter|cwd|elide-lines|preload|define|title)$/.test(t)
      ) {
        i++;
      }
      continue;
    }
    if (t === "run") continue;
    return BUN_NON_ENTRY_SUBCOMMANDS.has(t) ? -1 : i;
  }
  return -1;
}

const KEYCHAIN_METHODS = new Set(["get", "set", "delete"]);
const SPAWN_CALLEES = new Set([
  "spawn",
  "spawnSync",
  "execFile",
  "execFileSync",
  "exec",
  "execSync",
]);
const OP_ARRAY_SUBCOMMANDS = new Set([
  "read",
  "run",
  "inject",
  "item",
  "document",
  "signin",
  "whoami",
]);
const ASSERTION_CALLEES = new Set(["toBe", "toEqual", "toStrictEqual"]);

function scriptKindFor(file: string): ts.ScriptKind {
  if (file.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (file.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (file.endsWith(".ts") || file.endsWith(".mts") || file.endsWith(".cts")) {
    return ts.ScriptKind.TS;
  }
  return ts.ScriptKind.JS;
}

const PARSED = new WeakMap<AgentGuardFile, ts.SourceFile>();

function parsedSource(file: AgentGuardFile): ts.SourceFile {
  const cached = PARSED.get(file);
  if (cached !== undefined) return cached;
  const sf = ts.createSourceFile(
    file.path,
    file.text,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(file.path),
  );
  PARSED.set(file, sf);
  return sf;
}

function unwrapAst(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isAwaitExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function violationAt(
  file: AgentGuardFile,
  sf: ts.SourceFile,
  node: ts.Node,
  rule: AgentGuardRule,
  fix: string,
): AgentGuardViolation {
  const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
  const start = sf.getPositionOfLineAndCharacter(pos.line, 0);
  const endIdx = sf.text.indexOf("\n", start);
  return {
    rule,
    path: file.path,
    line: pos.line + 1,
    excerpt: sf.text
      .slice(start, endIdx === -1 ? undefined : endIdx)
      .trim()
      .slice(0, 160),
    fix,
  };
}

function propertyName(name: ts.PropertyName): string | null {
  if (
    ts.isIdentifier(name) ||
    ts.isStringLiteral(name) ||
    ts.isNumericLiteral(name) ||
    ts.isNoSubstitutionTemplateLiteral(name)
  ) {
    return name.text;
  }
  if (
    ts.isComputedPropertyName(name) &&
    ts.isStringLiteralLike(name.expression)
  ) {
    return name.expression.text;
  }
  return null;
}

function calleeName(expr: ts.Expression): string | null {
  const inner = unwrapAst(expr);
  if (ts.isIdentifier(inner)) return inner.text;
  if (ts.isPropertyAccessExpression(inner)) return inner.name.text;
  return null;
}

function isSemverSpecifier(text: string): boolean {
  return text === "semver" || text.startsWith("semver/");
}

function isRequireLikeCallee(expr: ts.Expression): boolean {
  const inner = unwrapAst(expr);
  if (inner.kind === ts.SyntaxKind.ImportKeyword) return true;
  return ts.isIdentifier(inner) && /[rR]eq(?:uire)?$/.test(inner.text);
}

function isSemverSatisfies(expr: ts.Expression): boolean {
  if (!ts.isPropertyAccessExpression(expr) || expr.name.text !== "satisfies") {
    return false;
  }
  const receiver = unwrapAst(expr.expression);
  if (ts.isIdentifier(receiver)) return receiver.text === "semver";
  if (ts.isPropertyAccessExpression(receiver)) {
    return receiver.name.text === "semver";
  }
  return false;
}

function rangeIsFloor(expr: ts.Expression): boolean {
  const inner = unwrapAst(expr);
  if (ts.isStringLiteralLike(inner)) return inner.text.startsWith(">=");
  if (ts.isTemplateExpression(inner)) return inner.head.text.startsWith(">=");
  return false;
}

function isVerboseFetchTarget(expr: ts.Expression): boolean {
  const inner = unwrapAst(expr);
  if (ts.isIdentifier(inner)) return inner.text === "BUN_CONFIG_VERBOSE_FETCH";
  if (ts.isPropertyAccessExpression(inner)) {
    return inner.name.text === "BUN_CONFIG_VERBOSE_FETCH";
  }
  if (
    ts.isElementAccessExpression(inner) &&
    ts.isStringLiteralLike(inner.argumentExpression)
  ) {
    return inner.argumentExpression.text === "BUN_CONFIG_VERBOSE_FETCH";
  }
  return false;
}

function globPatternText(expr: ts.Expression): string | null {
  const inner = unwrapAst(expr);
  if (ts.isStringLiteralLike(inner)) return inner.text;
  if (!ts.isTemplateExpression(inner)) return null;
  let pattern = inner.head.text;
  for (const span of inner.templateSpans) pattern += span.literal.text;
  return pattern;
}

function braceAlternativeHasSlash(pattern: string): boolean {
  const braces = pattern.replace(/\$\{[^}]*\}/g, "").match(/\{[^{}]*\}/g);
  return braces?.some((brace) => brace.includes("/")) === true;
}

function isGlobConstructor(expr: ts.Expression): boolean {
  const inner = unwrapAst(expr);
  if (ts.isIdentifier(inner)) return inner.text === "Glob";
  return (
    ts.isPropertyAccessExpression(inner) &&
    inner.name.text === "Glob" &&
    ts.isIdentifier(inner.expression) &&
    inner.expression.text === "Bun"
  );
}

function isBunRoot(expr: ts.Expression): boolean {
  const inner = unwrapAst(expr);
  if (ts.isIdentifier(inner)) return inner.text === "Bun";
  return (
    ts.isPropertyAccessExpression(inner) &&
    inner.name.text === "Bun" &&
    ts.isIdentifier(inner.expression) &&
    inner.expression.text === "globalThis"
  );
}

function isBunSecretsValue(expr: ts.Expression): boolean {
  const inner = unwrapAst(expr);
  return (
    ts.isPropertyAccessExpression(inner) &&
    inner.name.text === "secrets" &&
    isBunRoot(inner.expression)
  );
}

function stringText(expr: ts.Expression): string | null {
  const inner = unwrapAst(expr);
  return ts.isStringLiteralLike(inner) ? inner.text : null;
}

function isSecurityCommand(text: string): boolean {
  return /^(?:\/usr\/bin\/)?security$/.test(text);
}

function isOpBinary(text: string): boolean {
  return /^(?:[\w./-]*\/)?op$/.test(text);
}

function commandList(expr: ts.Expression): readonly string[] | null {
  const inner = unwrapAst(expr);
  if (!ts.isArrayLiteralExpression(inner)) return null;
  const parts: string[] = [];
  for (const element of inner.elements) {
    if (ts.isSpreadElement(element)) return null;
    parts.push(stringText(element) ?? "");
  }
  return parts;
}

function commandListIsKeychain(parts: readonly string[]): boolean {
  const first = parts[0] ?? "";
  if (isSecurityCommand(first)) return true;
  const second = parts[1] ?? "";
  return isOpBinary(first) && OP_ARRAY_SUBCOMMANDS.has(second);
}

function joinedScript(expr: ts.Expression): string | null {
  const literal = stringText(expr);
  if (literal !== null) return literal;
  const inner = unwrapAst(expr);
  if (
    !ts.isCallExpression(inner) ||
    !ts.isPropertyAccessExpression(inner.expression) ||
    inner.expression.name.text !== "join"
  ) {
    return null;
  }
  const array = unwrapAst(inner.expression.expression);
  if (!ts.isArrayLiteralExpression(array)) return null;
  const parts: string[] = [];
  for (const element of array.elements) {
    if (ts.isSpreadElement(element)) return null;
    const part = stringText(element);
    if (part === null) return null;
    parts.push(part);
  }
  return parts.join("\n");
}

function scriptBindings(sf: ts.SourceFile): Map<string, string> {
  const bindings = new Map<string, string>();
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined
    ) {
      const script = joinedScript(node.initializer);
      if (script !== null) bindings.set(node.name.text, script);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return bindings;
}

function executedScripts(
  node: ts.CallExpression,
  bindings: ReadonlyMap<string, string>,
): string[] {
  const scripts: string[] = [];
  if (calleeName(node.expression) === "probe" && node.arguments.length >= 2) {
    const flag = stringText(node.arguments[0]!);
    const source = stringText(node.arguments[1]!);
    if ((flag === "-e" || flag === "-p") && source !== null) {
      scripts.push(source);
    }
  }
  for (const arg of node.arguments) {
    const array = unwrapAst(arg);
    if (!ts.isArrayLiteralExpression(array)) continue;
    const elements = array.elements;
    for (let i = 0; i < elements.length; i++) {
      const element = elements[i]!;
      if (ts.isSpreadElement(element)) continue;
      const flag = stringText(element);
      if (flag !== "-e" && flag !== "-p") continue;
      const next = elements[i + 1];
      if (next === undefined || ts.isSpreadElement(next)) continue;
      const literal = stringText(next);
      if (literal !== null) {
        scripts.push(literal);
        continue;
      }
      const ident = unwrapAst(next);
      if (ts.isIdentifier(ident)) {
        const bound = bindings.get(ident.text);
        if (bound !== undefined) scripts.push(bound);
      }
    }
  }
  return scripts;
}

function importedSecretLocals(sf: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      node.moduleSpecifier.text === "bun" &&
      node.importClause?.namedBindings !== undefined &&
      ts.isNamedImports(node.importClause.namedBindings)
    ) {
      for (const element of node.importClause.namedBindings.elements) {
        const imported = (element.propertyName ?? element.name).text;
        if (imported === "secrets") names.add(element.name.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return names;
}

export class AgentGuards {
  /**
   * `Bun.semver.satisfies(v, ">=X")` excludes every prerelease of a later tuple
   * (`1.4.6-canary.1` fails `>=1.4.5`), and `>=X-0` is tuple-bound the other way
   * (`1.4.5-canary.1` fails `>=1.4.4-0`). A floor is `Bun.semver.order(v, X) >= 0`.
   */
  static semverRangeFloor(file: AgentGuardFile): AgentGuardViolation[] {
    if (!isCode(file.path) || !file.text.includes("satisfies")) return [];
    const sf = parsedSource(file);
    const fix =
      "compare a floor with Bun.semver.order(version, floor) >= 0 after validating the version";
    const out: AgentGuardViolation[] = [];
    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        isSemverSatisfies(node.expression) &&
        node.arguments[1] !== undefined &&
        rangeIsFloor(node.arguments[1])
      ) {
        out.push(violationAt(file, sf, node, "semver-range-floor", fix));
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    return out;
  }

  static npmSemverImport(file: AgentGuardFile): AgentGuardViolation[] {
    if (!isCode(file.path) || !file.text.includes("semver")) return [];
    const sf = parsedSource(file);
    const fix = "use Bun.semver.order / Bun.semver.satisfies";
    const out: AgentGuardViolation[] = [];
    const visit = (node: ts.Node): void => {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier !== undefined &&
        ts.isStringLiteral(node.moduleSpecifier) &&
        isSemverSpecifier(node.moduleSpecifier.text)
      ) {
        out.push(violationAt(file, sf, node, "npm-semver-import", fix));
      } else if (
        ts.isCallExpression(node) &&
        isRequireLikeCallee(node.expression) &&
        node.arguments[0] !== undefined
      ) {
        const specifier = stringText(node.arguments[0]);
        if (specifier !== null && isSemverSpecifier(specifier)) {
          out.push(violationAt(file, sf, node, "npm-semver-import", fix));
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    return out;
  }

  /** Bun logs request headers verbatim (Authorization, Cookie) under verbose fetch. */
  static verboseFetchAssignment(file: AgentGuardFile): AgentGuardViolation[] {
    if (TEST_PATH.test(file.path)) return [];
    const code = isCode(file.path);
    if (!code && !isExecutedScriptSurface(file.path)) return [];
    const fix =
      "use --dry-run output or capture fixtures; verbose fetch prints credential headers";
    if (!code) {
      const re =
        /(?:^|[\s;&(])(?:export\s+)?BUN_CONFIG_VERBOSE_FETCH=|BUN_CONFIG_VERBOSE_FETCH:\s/gm;
      const out: AgentGuardViolation[] = [];
      for (const m of file.text.matchAll(re)) {
        out.push({
          rule: "verbose-fetch-assignment",
          path: file.path,
          line: lineOf(file.text, m.index),
          excerpt: excerptAt(file.text, m.index),
          fix,
        });
      }
      return out;
    }
    if (!file.text.includes("BUN_CONFIG_VERBOSE_FETCH")) return [];
    const sf = parsedSource(file);
    const out: AgentGuardViolation[] = [];
    const visit = (node: ts.Node): void => {
      const writes =
        (ts.isBinaryExpression(node) &&
          node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          isVerboseFetchTarget(node.left)) ||
        (ts.isPropertyAssignment(node) &&
          propertyName(node.name) === "BUN_CONFIG_VERBOSE_FETCH") ||
        ((ts.isVariableDeclaration(node) || ts.isParameter(node)) &&
          node.initializer !== undefined &&
          ts.isIdentifier(node.name) &&
          node.name.text === "BUN_CONFIG_VERBOSE_FETCH") ||
        (ts.isPropertyDeclaration(node) &&
          node.initializer !== undefined &&
          propertyName(node.name) === "BUN_CONFIG_VERBOSE_FETCH");
      if (writes) {
        out.push(violationAt(file, sf, node, "verbose-fetch-assignment", fix));
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    return out;
  }

  /** `.env` is a 1Password FIFO on the operator machine; a shell read blocks or leaks secrets. */
  static dotenvShellRead(file: AgentGuardFile): AgentGuardViolation[] {
    const md = file.path.endsWith(".md");
    if (!md && !isExecutedScriptSurface(file.path)) return [];
    const re =
      /(?:^|[\s;&|(`])(?:source|\.|cat)\s+(?:\.\/)?\.env(?=[\s;"'`)]|$)/gm;
    const out: AgentGuardViolation[] = [];
    for (const m of file.text.matchAll(re)) {
      out.push({
        rule: "dotenv-shell-read",
        path: file.path,
        line: lineOf(file.text, m.index),
        excerpt: excerptAt(file.text, m.index),
        fix: "read credentials from ./cloudflare.env, $XDG_CONFIG_HOME, or `bun --env-file=<file>`",
      });
    }
    return out;
  }

  static bunRuntimeFlagAfterEntry(file: AgentGuardFile): AgentGuardViolation[] {
    if (!isExecutedScriptSurface(file.path)) return [];
    const out: AgentGuardViolation[] = [];
    for (const { line, cmd } of commandLines(file)) {
      for (const tokens of bunInvocations(cmd)) {
        const entry = entryIndex(tokens);
        if (entry === -1) continue;
        for (const t of tokens.slice(entry + 1)) {
          const name = t.split("=")[0] ?? t;
          if (name === "--") break;
          if ((BUN_RUNTIME_ONLY_FLAGS as readonly string[]).includes(name)) {
            out.push({
              rule: "bun-runtime-flag-after-entry",
              path: file.path,
              line,
              excerpt: cmd.trim().slice(0, 160),
              fix: `move ${name} before the entrypoint (\`bun ${name} run <entry>\`); after it Bun forwards it to argv`,
            });
          }
        }
      }
    }
    return out;
  }

  /** `bun --check a.ts b.ts` checks `a.ts`, then runs it with `b.ts` as argv. */
  static bunCheckMultiEntry(file: AgentGuardFile): AgentGuardViolation[] {
    if (!isExecutedScriptSurface(file.path)) return [];
    const out: AgentGuardViolation[] = [];
    for (const { line, cmd } of commandLines(file)) {
      for (const tokens of bunInvocations(cmd)) {
        const check = tokens.indexOf("--check");
        const entry = entryIndex(tokens);
        if (check === -1 || entry === -1 || check > entry) continue;
        const files = tokens.filter((t) => CODE_EXT.test(t));
        if (files.length > 1) {
          out.push({
            rule: "bun-check-multi-entry",
            path: file.path,
            line,
            excerpt: cmd.trim().slice(0, 160),
            fix: "use `bun check <files…>`; `bun --check` checks only the first file and then runs it",
          });
        }
      }
    }
    return out;
  }

  /** `bun x <name>` resolves the npm registry package of that name when the local link is missing. */
  static bunXDeclaredBin(
    file: AgentGuardFile,
    declaredBins: ReadonlySet<string>,
  ): AgentGuardViolation[] {
    if (!isExecutedScriptSurface(file.path)) return [];
    const out: AgentGuardViolation[] = [];
    for (const { line, cmd } of commandLines(file)) {
      const invocations = bunInvocations(cmd);
      for (const segment of cmd.split(/&&|\|\||[;|]/)) {
        const tokens = segment
          .trim()
          .replace(/^(?:-\s+)?(?:run:\s*)?/, "")
          .split(/\s+/);
        if (tokens[0] === "bunx")
          invocations.push(["bun", "x", ...tokens.slice(1)]);
      }
      for (const tokens of invocations) {
        let i = 1;
        while ((tokens[i] ?? "").startsWith("-")) i++;
        if (tokens[i] !== "x") continue;
        i++;
        while ((tokens[i] ?? "").startsWith("-")) i++;
        const name = tokens[i] ?? "";
        if (declaredBins.has(name)) {
          out.push({
            rule: "bun-x-declared-bin",
            path: file.path,
            line,
            excerpt: cmd.trim().slice(0, 160),
            fix: `run node_modules/.bin/${name} or \`bun <bin target>\`; \`bun x ${name}\` can fetch an unrelated registry package`,
          });
        }
      }
    }
    return out;
  }

  /** Bun's profiler flags are `--cpu-prof*` / `--heap-prof`; `--profile-cpu` is a dx flag only. */
  static bunProfileCpuFlag(file: AgentGuardFile): AgentGuardViolation[] {
    if (!isExecutedScriptSurface(file.path)) return [];
    const out: AgentGuardViolation[] = [];
    for (const { line, cmd } of commandLines(file)) {
      for (const tokens of bunInvocations(cmd)) {
        if (
          tokens.some((t) => t === "--profile-cpu" || t === "--profile-heap")
        ) {
          out.push({
            rule: "bun-profile-cpu-flag",
            path: file.path,
            line,
            excerpt: cmd.trim().slice(0, 160),
            fix: "use --cpu-prof / --cpu-prof-md / --heap-prof (or ./bin/dx run --profile-cpu)",
          });
        }
      }
    }
    return out;
  }

  /**
   * `Glob.scan*()` yields nothing when a `{…}` alternative contains `/`
   * (`{skills,.agents/skills}/*.md` → 0 files on 1.4.5 and 1.4.6) although `match()` accepts
   * the same pattern, so a gate built on it passes vacuously.
   */
  static bunGlobBraceSlash(file: AgentGuardFile): AgentGuardViolation[] {
    if (!isCode(file.path) || !file.text.includes("Glob")) return [];
    const sf = parsedSource(file);
    const fix =
      "scan one Glob per root (`for (const root of roots) new Bun.Glob(`${root}/**`)`); keep `/` out of brace alternatives";
    const out: AgentGuardViolation[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isNewExpression(node) && isGlobConstructor(node.expression)) {
        const arg = node.arguments?.[0];
        const pattern = arg === undefined ? null : globPatternText(arg);
        if (pattern !== null && braceAlternativeHasSlash(pattern)) {
          out.push(violationAt(file, sf, node, "bun-glob-brace-slash", fix));
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    return out;
  }

  /**
   * Tests never read the real keychain: a test injects a fake provider instead of calling
   * `Bun.secrets` (or `secrets` from "bun"), passing it as the provider, or running the
   * `security` / `op` CLIs. The runtime half is lib/keychain_guard.ts (bunfig test preload).
   */
  static testRealKeychain(file: AgentGuardFile): AgentGuardViolation[] {
    if (!isCode(file.path) || !TEST_PATH.test(file.path)) return [];
    if (file.path.startsWith("tests/support/keychain_guard")) return [];
    if (
      !file.text.includes("secrets") &&
      !file.text.includes("security") &&
      !file.text.includes("$`") &&
      !file.text.includes('"op"') &&
      !file.text.includes("'op'") &&
      !file.text.includes("op ")
    ) {
      return [];
    }
    const sf = parsedSource(file);
    const fix =
      "inject a fake provider (`{ get: async () => … }`) or a fake runner; the real keychain throws ERR_TEST_REAL_KEYCHAIN under bun test";
    const out: AgentGuardViolation[] = [];
    const seen = new Set<string>();
    const push = (node: ts.Node): void => {
      const hit = violationAt(file, sf, node, "test-real-keychain", fix);
      const key = `${hit.line}:${hit.excerpt}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push(hit);
    };
    const collect = (source: ts.SourceFile, nested: boolean): void => {
      const imported = importedSecretLocals(source);
      const bindings = nested
        ? new Map<string, string>()
        : scriptBindings(source);
      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node)) {
          const name = calleeName(node.expression);
          if (
            ts.isPropertyAccessExpression(node.expression) &&
            KEYCHAIN_METHODS.has(node.expression.name.text)
          ) {
            const receiver = unwrapAst(node.expression.expression);
            if (
              isBunSecretsValue(node.expression.expression) ||
              (ts.isIdentifier(receiver) && imported.has(receiver.text))
            ) {
              push(node);
            }
          }
          if (name === null || !ASSERTION_CALLEES.has(name)) {
            for (const arg of node.arguments) {
              if (isBunSecretsValue(arg)) push(node);
            }
          }
          if (name !== null && SPAWN_CALLEES.has(name)) {
            const first = node.arguments[0];
            if (first !== undefined) {
              const literal = stringText(first);
              const execString =
                (name === "exec" || name === "execSync") &&
                literal !== null &&
                /^op\s+(?:read|run|inject|item)\b/.test(literal);
              if (
                (literal !== null && isSecurityCommand(literal)) ||
                execString
              ) {
                push(node);
              }
              const list = commandList(first);
              if (list !== null && commandListIsKeychain(list)) push(node);
              const init = unwrapAst(first);
              if (ts.isObjectLiteralExpression(init)) {
                for (const prop of init.properties) {
                  if (
                    ts.isPropertyAssignment(prop) &&
                    propertyName(prop.name) === "cmd"
                  ) {
                    const cmd = commandList(prop.initializer);
                    if (cmd !== null && commandListIsKeychain(cmd)) push(node);
                  }
                }
              }
            }
          }
          if (!nested) {
            for (const script of executedScripts(node, bindings)) {
              const nestedFile = ts.createSourceFile(
                file.path,
                script,
                ts.ScriptTarget.Latest,
                true,
                ts.ScriptKind.TS,
              );
              const before = out.length;
              collect(nestedFile, true);
              if (out.length > before) push(node);
            }
          }
        } else if (
          ts.isBinaryExpression(node) &&
          node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          isBunSecretsValue(node.right)
        ) {
          push(node);
        } else if (
          (ts.isVariableDeclaration(node) ||
            ts.isPropertyDeclaration(node) ||
            ts.isParameter(node)) &&
          node.initializer !== undefined &&
          isBunSecretsValue(node.initializer)
        ) {
          push(node);
        } else if (
          ts.isPropertyAssignment(node) &&
          propertyName(node.name) === "cmd"
        ) {
          const cmd = commandList(node.initializer);
          if (cmd !== null && commandListIsKeychain(cmd)) push(node);
        } else if (
          ts.isTaggedTemplateExpression(node) &&
          ts.isIdentifier(node.tag) &&
          node.tag.text === "$"
        ) {
          const raw = ts.isNoSubstitutionTemplateLiteral(node.template)
            ? node.template.text
            : node.template.head.text +
              node.template.templateSpans
                .map((span) => span.literal.text)
                .join("");
          if (
            /(?:\/usr\/bin\/)?security\s+[a-z]/.test(raw) ||
            /(?:\/usr\/bin\/)?op\s+(?:read|run|inject|item)\b/.test(raw)
          ) {
            push(node);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    };
    collect(sf, false);
    return out.sort((a, b) => a.line - b.line);
  }

  static scan(
    files: readonly AgentGuardFile[],
    declaredBins: ReadonlySet<string>,
    allowlist: readonly AgentGuardAllowance[] = AGENT_GUARD_ALLOWLIST,
  ): {
    violations: AgentGuardViolation[];
    staleAllowances: AgentGuardAllowance[];
  } {
    const raw: AgentGuardViolation[] = [];
    for (const file of files) {
      raw.push(
        ...AgentGuards.semverRangeFloor(file),
        ...AgentGuards.npmSemverImport(file),
        ...AgentGuards.verboseFetchAssignment(file),
        ...AgentGuards.dotenvShellRead(file),
        ...AgentGuards.bunRuntimeFlagAfterEntry(file),
        ...AgentGuards.bunCheckMultiEntry(file),
        ...AgentGuards.bunXDeclaredBin(file, declaredBins),
        ...AgentGuards.bunProfileCpuFlag(file),
        ...AgentGuards.bunGlobBraceSlash(file),
        ...AgentGuards.testRealKeychain(file),
      );
    }
    const allowed = (v: AgentGuardViolation): boolean =>
      allowlist.some((a) => a.rule === v.rule && a.path === v.path);
    const scanned = new Set(files.map((f) => f.path));
    const staleAllowances = allowlist.filter(
      (a) =>
        scanned.has(a.path) &&
        !raw.some((v) => v.rule === a.rule && v.path === a.path),
    );
    return { violations: raw.filter((v) => !allowed(v)), staleAllowances };
  }
}
