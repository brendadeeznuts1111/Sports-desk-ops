/**
 * Credential shapes that must never reach a tracked file.
 *
 * Written after a `curl` pasted into chat carried a live manager JWT plus `cf_clearance` and
 * `__cf_bm` — and after finding that `docs/evidence/captures/har/manager-boot-pipeline-proven.redacted.har.json`,
 * a file with "redacted" in its name, still held 311-character `cf_clearance` and 199-character
 * `__cf_bm` values. The existing redaction gates cover request/response bodies, not cookie headers.
 *
 * The rules are length- and shape-based so the repository's own fixtures keep passing:
 * `cf_clearance=live123` is a test value, a 40+ character base64url blob is not.
 */

export type SecretKind =
  | "jwt"
  | "cloudflare-clearance"
  | "cloudflare-bot-management"
  | "bearer-token"
  | "private-key"
  | "google-api-key"
  | "github-token"
  | "aws-access-key"
  | "telegram-bot-token"
  | "db-url-password";

export interface SecretFinding {
  readonly kind: SecretKind;
  readonly line: number;
  /** Masked evidence: shape and length, never the value. */
  readonly masked: string;
}

interface Rule {
  readonly kind: SecretKind;
  readonly pattern: RegExp;
}

/** A JWT is three base64url segments; the header segment always starts with `eyJ`. */
const JWT = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/;

const RULES: readonly Rule[] = [
  { kind: "jwt", pattern: JWT },
  // A live Cloudflare clearance cookie is ~200-400 characters; the test fixtures use short ones.
  {
    kind: "cloudflare-clearance",
    pattern: /cf_clearance=([A-Za-z0-9_-]{40,})/,
  },
  {
    kind: "cloudflare-bot-management",
    pattern: /__cf_bm=([A-Za-z0-9_.-]{40,})/,
  },
  // `Bearer <SPORTSDESK_ADMIN_TOKEN>` and `${TOKEN}` placeholders stay below the length floor.
  { kind: "bearer-token", pattern: /[Bb]earer\s+([A-Za-z0-9._~+/-]{40,})/ },
  { kind: "private-key", pattern: /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/ },
  // A Google API key is `AIza` plus 35 base64url characters. A vendor's browser key counts: it was
  // found in a file named `.redacted.`.
  {
    kind: "google-api-key",
    pattern: /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/,
  },
  // `ghp_` personal, `gho_` OAuth, `ghu_`/`ghs_`/`ghr_` app and refresh tokens, and fine-grained PATs.
  {
    kind: "github-token",
    pattern:
      /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})(?![A-Za-z0-9_])/,
  },
  // Long-lived (`AKIA`) and temporary (`ASIA`) AWS access key ids: 4 letters + 16 upper/digits.
  { kind: "aws-access-key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  // `<bot id, 8-10 digits>:<35 base64url characters>`, bare or inside `api.telegram.org/bot<token>`.
  {
    kind: "telegram-bot-token",
    pattern: /(?<![0-9])\d{8,10}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/,
  },
  // `scheme://user:password@host`; capture group 1 is the password so a placeholder can be allowed.
  {
    kind: "db-url-password",
    pattern:
      /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqps?):\/\/[^:/\s"'`@]+:([^@\s"'`/]{3,})@/i,
  },
];

/**
 * Values their authors publish as examples; they are not credentials. Exact match only — a
 * near-miss is still a finding, so a real token cannot hide behind a similar string.
 */
const PUBLIC_EXAMPLE_TOKENS: ReadonlySet<string> = new Set([
  // The access key id AWS prints in its own documentation.
  "AKIAIOSFODNN7EXAMPLE",
  // jwt.io's default HS256 sample (sub 1234567890, secret "your-256-bit-secret").
  "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
]);

/** A DSN password that is visibly a placeholder (`<password>`, `${DB_PASSWORD}`, `[REDACTED]`, `changeme`). */
const DB_PASSWORD_PLACEHOLDER =
  /^(?:<[^>]*>|\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|%[A-Za-z_]+%|\[?REDACTED[^\]]*\]?|\*+|x{3,}|changeme|password|passwd|pass|pwd|secret|example|your[_-]?password)$/i;

/**
 * Known non-credentials, scoped to one path and one kind so a real value of any other shape in the
 * same file still fails. Add an entry only with a reason; prefer a synthetic value in the fixture.
 */
export interface SecretAllowlistEntry {
  readonly path: RegExp;
  readonly kinds: readonly SecretKind[];
  readonly reason: string;
}

export const SECRET_ALLOWLIST: readonly SecretAllowlistEntry[] = [
  {
    path: /^verification\/manager-boot-oracle\/pinned\//,
    kinds: ["google-api-key"],
    reason:
      "frozen vendor capture (check:oracle-frozen); a browser key the vendor ships to every visitor, not ours",
  },
  {
    path: /^tests\/doc_template_hydrator\.test\.ts$/,
    kinds: ["github-token"],
    reason:
      "sequential dummy ghp_ value proving buildSubprocessEnv drops GITHUB_TOKEN; never valid",
  },
  {
    path: /^tests\/(?:db_env_resolution|inspect_secret_leak|sql_query_cli)\.test\.ts$/,
    kinds: ["db-url-password"],
    reason: "synthetic DSNs exercising DSN parsing and password redaction",
  },
];

function isAllowlisted(path: string | undefined, kind: SecretKind): boolean {
  if (path === undefined) return false;
  return SECRET_ALLOWLIST.some(
    (entry) => entry.path.test(path) && entry.kinds.includes(kind),
  );
}

function mask(value: string): string {
  const visible = value.slice(0, 4);
  return `${visible}… (${value.length} chars)`;
}

/**
 * Scan one file's text; returns findings ordered by line. Pass the repo-relative `path` so
 * `SECRET_ALLOWLIST` can apply; without it nothing is allowlisted.
 */
export function scanText(text: string, path?: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    for (const rule of RULES) {
      const match = rule.pattern.exec(line);
      if (match === null) continue;
      const value = match[1] ?? match[0];
      if (
        rule.kind === "db-url-password" &&
        DB_PASSWORD_PLACEHOLDER.test(value)
      ) {
        continue;
      }
      if (isAllowlisted(path, rule.kind)) continue;
      if (
        PUBLIC_EXAMPLE_TOKENS.has(value) ||
        PUBLIC_EXAMPLE_TOKENS.has(match[0])
      ) {
        continue;
      }
      findings.push({ kind: rule.kind, line: i + 1, masked: mask(value) });
    }
  }
  return findings;
}

/** True for a file we cannot read as text (a NUL byte in the first block). */
export function looksBinary(bytes: Uint8Array): boolean {
  const window = bytes.subarray(0, 8192);
  for (const byte of window) if (byte === 0) return true;
  return false;
}
