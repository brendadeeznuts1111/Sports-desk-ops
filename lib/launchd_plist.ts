/**
 * @file lib/launchd_plist.ts
 * @description launchd property-list XML → plain values, parsed with `Bun.XML.parse`.
 *
 * A plist `<dict>` is an ordered run of `<key>` / value siblings, which compact mode folds into
 * per-tag arrays and so loses the pairing; this reads the non-compact tree instead, where
 * children keep document order. Malformed XML or a document that is not a `<plist>` throws
 * {@link PlistXmlParseError} rather than reading as an empty dict.
 */

export type PlistValue =
  | string
  | number
  | boolean
  | Date
  | Uint8Array
  | readonly PlistValue[]
  | { readonly [key: string]: PlistValue };

export type PlistDict = { readonly [key: string]: PlistValue };

/** Malformed plist XML, or a well-formed document whose shape is not a property list. */
export class PlistXmlParseError extends Error {
  override readonly name = "PlistXmlParseError";
  readonly code = "ERR_PLIST_XML_MALFORMED" as const;
  constructor(message: string, options?: ErrorOptions) {
    super(`ERR_PLIST_XML_MALFORMED: ${message}`, options);
  }
}

interface XmlElement {
  readonly name: string;
  readonly attributes: Readonly<Record<string, string>>;
  readonly children: readonly (XmlElement | string)[];
}

function isElement(node: unknown): node is XmlElement {
  return (
    node !== null &&
    typeof node === "object" &&
    typeof (node as { name?: unknown }).name === "string" &&
    Array.isArray((node as { children?: unknown }).children)
  );
}

function elementsOf(node: XmlElement): XmlElement[] {
  return node.children.filter(isElement);
}

function textOf(node: XmlElement): string {
  return node.children.filter((c) => typeof c === "string").join("");
}

function decodeValue(node: XmlElement): PlistValue {
  switch (node.name) {
    case "string":
      return textOf(node);
    case "integer":
    case "real": {
      const raw = textOf(node).trim();
      const value = Number(raw);
      if (raw === "" || !Number.isFinite(value)) {
        throw new PlistXmlParseError(
          `<${node.name}> is not a number: "${raw}"`,
        );
      }
      if (node.name === "integer" && !Number.isInteger(value)) {
        throw new PlistXmlParseError(`<integer> is not an integer: "${raw}"`);
      }
      return value;
    }
    case "true":
      return true;
    case "false":
      return false;
    case "date": {
      const raw = textOf(node).trim();
      const date = new Date(raw);
      if (Number.isNaN(date.getTime())) {
        throw new PlistXmlParseError(`<date> is not ISO-8601: "${raw}"`);
      }
      return date;
    }
    case "data":
      return Uint8Array.fromBase64(textOf(node).replace(/\s+/g, ""));
    case "array":
      return elementsOf(node).map(decodeValue);
    case "dict":
      return decodeDict(node);
    default:
      throw new PlistXmlParseError(
        `unknown plist value element <${node.name}>`,
      );
  }
}

function decodeDict(node: XmlElement): PlistDict {
  const out: Record<string, PlistValue> = {};
  const entries = elementsOf(node);
  for (let i = 0; i < entries.length; i += 2) {
    const key = entries[i]!;
    const value = entries[i + 1];
    if (key.name !== "key") {
      throw new PlistXmlParseError(
        `<dict> expected <key> at entry ${i / 2}, found <${key.name}>`,
      );
    }
    if (value === undefined) {
      throw new PlistXmlParseError(`<key>${textOf(key)}</key> has no value`);
    }
    out[textOf(key)] = decodeValue(value);
  }
  return out;
}

/** Parse a property list whose top-level value is a `<dict>` (every launchd agent is one). */
export function parsePlistDict(xml: string | Uint8Array): PlistDict {
  let doc: unknown;
  try {
    doc = Bun.XML.parse(xml, { compact: false });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new PlistXmlParseError(message, { cause: err });
  }
  if (!isElement(doc) || doc.name !== "plist") {
    throw new PlistXmlParseError(
      `expected a <plist> root element, found ${isElement(doc) ? `<${doc.name}>` : "none"}`,
    );
  }
  const [top, ...rest] = elementsOf(doc);
  if (top === undefined || top.name !== "dict" || rest.length > 0) {
    throw new PlistXmlParseError(
      "expected exactly one top-level <dict> inside <plist>",
    );
  }
  return decodeDict(top);
}

/**
 * Alias of {@link parsePlistDict} for launchd agents; entitlements plists use the same reader.
 */
export const parseLaunchdPlist: (xml: string | Uint8Array) => PlistDict =
  parsePlistDict;

/** A LaunchAgent whose shape does not match how this repo launches Bun entrypoints. */
export class LaunchAgentShapeError extends Error {
  override readonly name = "LaunchAgentShapeError";
  readonly code = "ERR_LAUNCH_AGENT_SHAPE" as const;
  constructor(label: string, message: string) {
    super(`ERR_LAUNCH_AGENT_SHAPE: ${label}: ${message}`);
  }
}

/** Placeholders `scripts/install_session_refresh_agent.sh` substitutes at install time. */
export const LAUNCH_AGENT_BUN_PLACEHOLDER = "__BUN_BIN__";
export const LAUNCH_AGENT_OP_PLACEHOLDER = "__OP_BIN__";
export const LAUNCH_AGENT_REPO_PLACEHOLDER = "__REPO_PATH__";

export interface LaunchAgentEntrypoint {
  readonly label: string;
  /** `bun` directly, or `op run -- bun ...` (secret references injected by `op`). */
  readonly launcher: "bun" | "op-run";
  /** Bun runtime flags between the executable and `run` (e.g. `--no-env-file`). */
  readonly bunFlags: readonly string[];
  /** Repo-relative entrypoint passed to `bun run`. */
  readonly entrypoint: string;
  readonly entrypointArgs: readonly string[];
  readonly workingDirectory: string;
}

/**
 * Read the Bun launch out of a LaunchAgent and check it is one this repo supports: the Bun
 * executable is the install-time placeholder, `--no-env-file` is set (launchd agents never
 * auto-load `.env`), the entrypoint is a repo-relative `.ts` run from `__REPO_PATH__`.
 */
export function describeLaunchAgent(plist: PlistDict): LaunchAgentEntrypoint {
  const label = typeof plist["Label"] === "string" ? plist["Label"] : "";
  if (label === "")
    throw new LaunchAgentShapeError("(no Label)", "missing Label");
  const raw = plist["ProgramArguments"];
  if (!Array.isArray(raw) || raw.some((a) => typeof a !== "string")) {
    throw new LaunchAgentShapeError(
      label,
      "ProgramArguments must be an array of strings",
    );
  }
  let args = raw as readonly string[];
  let launcher: LaunchAgentEntrypoint["launcher"] = "bun";
  if (args[0] === LAUNCH_AGENT_OP_PLACEHOLDER) {
    const dashDash = args.indexOf("--");
    if (args[1] !== "run" || dashDash < 0) {
      throw new LaunchAgentShapeError(
        label,
        "op launcher must be `op run ... -- <bun>`",
      );
    }
    launcher = "op-run";
    args = args.slice(dashDash + 1);
  }
  if (args[0] !== LAUNCH_AGENT_BUN_PLACEHOLDER) {
    throw new LaunchAgentShapeError(
      label,
      `expected ${LAUNCH_AGENT_BUN_PLACEHOLDER} as the Bun executable, got ${JSON.stringify(args[0])}`,
    );
  }
  const runIdx = args.indexOf("run");
  if (runIdx < 0) throw new LaunchAgentShapeError(label, "no `run` subcommand");
  const bunFlags = args.slice(1, runIdx);
  if (bunFlags.some((f) => !f.startsWith("--"))) {
    throw new LaunchAgentShapeError(
      label,
      `unexpected Bun argument before run: ${bunFlags.join(" ")}`,
    );
  }
  const explicitEnv = bunFlags.some(
    (flag) => flag === "--no-env-file" || flag.startsWith("--env-file="),
  );
  if (!explicitEnv) {
    throw new LaunchAgentShapeError(
      label,
      "Bun must run with --no-env-file or an explicit --env-file",
    );
  }
  const entrypoint = args[runIdx + 1];
  if (
    entrypoint === undefined ||
    !entrypoint.endsWith(".ts") ||
    entrypoint.startsWith("/") ||
    entrypoint.split("/").includes("..")
  ) {
    throw new LaunchAgentShapeError(
      label,
      `entrypoint must be a repo-relative .ts path, got ${JSON.stringify(entrypoint)}`,
    );
  }
  const workingDirectory = plist["WorkingDirectory"];
  if (workingDirectory !== LAUNCH_AGENT_REPO_PLACEHOLDER) {
    throw new LaunchAgentShapeError(
      label,
      `WorkingDirectory must be ${LAUNCH_AGENT_REPO_PLACEHOLDER} for a repo-relative entrypoint`,
    );
  }
  return {
    label,
    launcher,
    bunFlags,
    entrypoint,
    entrypointArgs: args.slice(runIdx + 2),
    workingDirectory,
  };
}
