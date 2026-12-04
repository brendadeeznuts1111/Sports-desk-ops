/**
 * @file op_env.ts
 * @description Validate the `op run --env-file=.env.op` template used by the op-backed LaunchAgents.
 *
 * The file is not trusted input: it may name a missing `op://` reference, carry a duplicate key,
 * or silently lose the `F402_ALLOW_ENV_CREDENTIALS=1` policy flag. This module parses it and
 * checks every reference through an injectable reader, so tests never touch 1Password and the CLI
 * never prints a secret value.
 */

export type OpEnvEntry = {
  readonly name: string;
  readonly value: string;
  readonly reference: boolean;
};

export type OpEnvProblem = {
  readonly name: string;
  readonly detail: string;
};

export type OpEnvCheck = {
  readonly name: string;
  readonly source: "literal" | "op";
  readonly ok: boolean;
  readonly detail: string;
};

export type OpEnvReport = {
  readonly ok: boolean;
  readonly entries: readonly OpEnvEntry[];
  readonly problems: readonly OpEnvProblem[];
  readonly checks: readonly OpEnvCheck[];
};

export type OpEnvReader = (reference: string) => Promise<string | null>;

const ENTRY = /^([A-Z][A-Z0-9_]*)=(.*)$/;

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length < 2) return trimmed;
  const first = trimmed[0];
  const last = trimmed[trimmed.length - 1];
  if ((first === '"' || first === "'") && first === last) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/** Parse the `.env.op` syntax this repo uses: comments, blank lines, `KEY=value`, `KEY=op://...`. */
export function parseOpEnv(text: string): {
  readonly entries: readonly OpEnvEntry[];
  readonly problems: readonly OpEnvProblem[];
} {
  const entries: OpEnvEntry[] = [];
  const problems: OpEnvProblem[] = [];
  const seen = new Set<string>();
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const match = ENTRY.exec(line);
    if (match === null) {
      problems.push({
        name: `line ${index + 1}`,
        detail: "expected KEY=value",
      });
      continue;
    }
    const name = match[1]!;
    const value = unquote(match[2]!);
    if (seen.has(name)) {
      problems.push({ name, detail: "duplicate key" });
      continue;
    }
    seen.add(name);
    entries.push({ name, value, reference: value.startsWith("op://") });
  }
  return { entries, problems };
}

const REQUIRED = ["F402_AGENT_ID", "F402_PASSWORD"] as const;

/**
 * Resolve every `op://` reference through `read` and enforce the unattended-login policy.
 * Literal values are reported present but never returned in the check detail.
 */
export async function verifyOpEnv(
  text: string,
  read: OpEnvReader,
): Promise<OpEnvReport> {
  const { entries, problems: parsedProblems } = parseOpEnv(text);
  const problems = [...parsedProblems];
  const checks: OpEnvCheck[] = [];
  for (const entry of entries) {
    if (!entry.reference) {
      checks.push({
        name: entry.name,
        source: "literal",
        ok: entry.value !== "",
        detail: entry.value === "" ? "empty literal" : "literal",
      });
      continue;
    }
    let resolved: string | null = null;
    let failure = "";
    try {
      resolved = await read(entry.value);
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    if (failure !== "") {
      checks.push({
        name: entry.name,
        source: "op",
        ok: false,
        detail: `op read failed: ${failure}`.slice(0, 200),
      });
      continue;
    }
    const value = resolved?.trim() ?? "";
    checks.push({
      name: entry.name,
      source: "op",
      ok: value !== "",
      detail: value === "" ? "reference resolved empty" : "reference resolved",
    });
  }

  const byName = new Map(checks.map((check) => [check.name, check]));
  const allow = byName.get("F402_ALLOW_ENV_CREDENTIALS");
  if (allow === undefined || !allow.ok || allow.source !== "literal") {
    problems.push({
      name: "F402_ALLOW_ENV_CREDENTIALS",
      detail: "must be the literal 1 for unattended env-credential login",
    });
  } else {
    const literal = entries.find(
      (entry) => entry.name === "F402_ALLOW_ENV_CREDENTIALS",
    );
    if (literal?.value !== "1") {
      problems.push({
        name: "F402_ALLOW_ENV_CREDENTIALS",
        detail: "must be exactly 1",
      });
    }
  }

  for (const name of REQUIRED) {
    const check = byName.get(name);
    if (check === undefined) {
      problems.push({ name, detail: "missing from .env.op" });
    } else if (!check.ok) {
      problems.push({ name, detail: check.detail });
    }
  }

  return {
    ok: problems.length === 0 && checks.every((check) => check.ok),
    entries,
    problems,
    checks,
  };
}
