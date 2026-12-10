/**
 * Static scan of environment-name references in tracked source files.
 *
 * Reads file text only. It never reads `process.env`, `Bun.env` or any secret store, and it never
 * keeps the right-hand side of an `.env` assignment: only the key name is captured.
 */
import path from "node:path";

export const ENV_REF_EXTENSIONS: readonly string[] = [
  ".ts",
  ".tsx",
  ".js",
  ".mjs",
  ".cjs",
  ".json",
  ".toml",
  ".yml",
  ".yaml",
];

export const ENV_REF_BASENAMES: readonly string[] = [
  ".env.example",
  ".env.op.example",
];

export const ENV_REF_SKIP_DIRS: readonly string[] = [
  "node_modules",
  "dist",
  "build",
];

export const ENV_REF_SKIP_FILES: readonly string[] = [
  "bun.lock",
  "config/desk-credential-registry.json",
  "docs/agent-index.json",
];

export type EnvRefForm =
  | "bun-env"
  | "bun-secrets"
  | "destructure"
  | "env-param"
  | "env-example"
  | "import-meta-env"
  | "op-ref"
  | "process-env"
  | "workflow-env"
  | "workflow-secrets";

export interface EnvRef {
  readonly name: string;
  readonly form: EnvRefForm;
  readonly file: string;
  readonly line: number;
  /** Bun.secrets service literal, when the call spells it out. */
  readonly service?: string;
}

const NAME = "[A-Z][A-Z0-9_]*";
const ENV_OBJECT = String.raw`(?:process\.env|Bun\.env|import\.meta\.env)`;

const DOT_READ_RE = new RegExp(
  String.raw`\b(process\.env|Bun\.env|import\.meta\.env)\.(${NAME})\b`,
  "g",
);
const BRACKET_READ_RE = new RegExp(
  String.raw`\b(process\.env|Bun\.env|import\.meta\.env)\[\s*["'\`](${NAME})["'\`]\s*\]`,
  "g",
);
const DESTRUCTURE_RE = new RegExp(
  String.raw`(?:const|let|var)\s*\{([^}]*)\}\s*=\s*${ENV_OBJECT}\b`,
  "g",
);
const SECRETS_CALL_RE =
  /(?:Bun\.secrets|SecretsService)\.(?:get|set|delete)\(\s*(?:Bun\.secrets\s*,\s*)?\{([^}]*)\}/g;
const SECRETS_SERVICE_CALL_RE =
  /SecretsService\.(?:get|set|delete)\(\s*Bun\.secrets\s*,\s*["'`]([^"'`]+)["'`]/g;
const ENV_PARAM_BRACKET_RE = new RegExp(
  String.raw`(?<!(?:process|Bun|import\.meta)\.)\benv\[\s*["'\x60](${NAME})["'\x60]\s*\]`,
  "g",
);
const WORKFLOW_RE = /\$\{\{\s*(secrets|env)\.([A-Z][A-Z0-9_]*)\s*\}\}/g;
const ENV_FILE_KEY_RE = new RegExp(String.raw`^\s*(?:export\s+)?(${NAME})\s*=`);
const OP_REF_RE = /op:\/\/([^/\s"'`]+)\/([^/\s"'`]+)\/([^\s"'`)}]+)/g;

function dotForm(object: string): EnvRefForm {
  if (object === "process.env") return "process-env";
  if (object === "Bun.env") return "bun-env";
  return "import-meta-env";
}

function lineOf(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

function literalProperty(body: string, key: string): string | undefined {
  const re = new RegExp(String.raw`\b${key}\s*:\s*["'\`]([^"'\`]+)["'\`]`);
  return re.exec(body)?.[1];
}

function isEnvExample(file: string): boolean {
  return ENV_REF_BASENAMES.includes(path.posix.basename(file));
}

/** Every env-name reference in one file's text. */
export function extractEnvRefs(file: string, text: string): EnvRef[] {
  const refs: EnvRef[] = [];
  const push = (
    name: string,
    form: EnvRefForm,
    index: number,
    service?: string,
  ) => {
    refs.push({
      name,
      form,
      file,
      line: lineOf(text, index),
      ...(service === undefined ? {} : { service }),
    });
  };

  for (const m of text.matchAll(DOT_READ_RE)) {
    push(m[2]!, dotForm(m[1]!), m.index);
  }
  for (const m of text.matchAll(BRACKET_READ_RE)) {
    push(m[2]!, dotForm(m[1]!), m.index);
  }
  for (const m of text.matchAll(DESTRUCTURE_RE)) {
    for (const part of m[1]!.split(",")) {
      const key = new RegExp(String.raw`^\s*(${NAME})\s*(?::|=|$)`).exec(part);
      if (key !== null) push(key[1]!, "destructure", m.index);
    }
  }
  for (const m of text.matchAll(SECRETS_CALL_RE)) {
    const name = literalProperty(m[1]!, "name");
    if (name === undefined) continue;
    push(name, "bun-secrets", m.index, literalProperty(m[1]!, "service"));
  }
  for (const m of text.matchAll(SECRETS_SERVICE_CALL_RE)) {
    push(m[1]!, "bun-secrets", m.index);
  }
  for (const m of text.matchAll(ENV_PARAM_BRACKET_RE)) {
    push(m[1]!, "env-param", m.index);
  }
  for (const m of text.matchAll(WORKFLOW_RE)) {
    push(
      m[2]!,
      m[1] === "secrets" ? "workflow-secrets" : "workflow-env",
      m.index,
    );
  }
  for (const m of text.matchAll(OP_REF_RE)) {
    // Template placeholders such as the regex source itself are not references.
    if (m[0].includes("${")) continue;
    push(`op://${m[1]}/${m[2]}/${m[3]}`, "op-ref", m.index);
  }
  if (isEnvExample(file)) {
    let offset = 0;
    for (const line of text.split("\n")) {
      const key = ENV_FILE_KEY_RE.exec(line);
      if (key !== null) push(key[1]!, "env-example", offset);
      offset += line.length + 1;
    }
  }
  return refs;
}

export function isEnvRefCandidate(relPath: string): boolean {
  const normalized = relPath.replaceAll("\\", "/");
  const parts = normalized.split("/");
  if (parts.some((part) => ENV_REF_SKIP_DIRS.includes(part))) return false;
  if (ENV_REF_SKIP_FILES.includes(normalized)) return false;
  if (ENV_REF_BASENAMES.includes(parts[parts.length - 1]!)) return true;
  return ENV_REF_EXTENSIONS.some((ext) => normalized.endsWith(ext));
}

/** Candidate files under root, sorted by code unit. Uses Bun.Glob only. */
export async function listEnvRefFiles(
  root: string,
  glob = "**/*",
): Promise<string[]> {
  const files: string[] = [];
  for await (const rel of new Bun.Glob(glob).scan({
    cwd: root,
    onlyFiles: true,
    dot: true,
  })) {
    if (isEnvRefCandidate(rel)) files.push(rel.replaceAll("\\", "/"));
  }
  return [...new Set(files)].sort(compareCodeUnits);
}

export function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export async function scanEnvRefs(
  root: string,
  glob?: string,
): Promise<EnvRef[]> {
  const refs: EnvRef[] = [];
  for (const file of await listEnvRefFiles(root, glob)) {
    const text = await Bun.file(path.join(root, file)).text();
    refs.push(...extractEnvRefs(file, text));
  }
  return refs;
}
