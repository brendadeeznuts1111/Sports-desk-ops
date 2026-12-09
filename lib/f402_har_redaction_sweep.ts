/**
 * Sentinel sweep on redacted HAR / capture JSON (load-bearing for gate i).
 */

import { isRecord } from "./shared_primitives.ts";
import { scanText } from "./secret_scan.ts";

export const F402_HAR_REDACTION_SWEEP_FAILED =
  "F402_HAR_REDACTION_SWEEP_FAILED";

export interface HarRedactionSweepViolation {
  readonly code: string;
  readonly detail: string;
}

const FORBIDDEN: readonly { readonly re: RegExp; readonly label: string }[] = [
  { re: /\bset-cookie\b/i, label: "set-cookie" },
  { re: /\bauthorization\b/i, label: "authorization" },
  { re: /\bBearer\s+[A-Za-z0-9._-]{8,}/, label: "Bearer token" },
  { re: /\bcookie\s*:\s*[^"[\s]/i, label: "raw cookie header value" },
];

/** Password values in redacted output must be sentinel or [REDACTED] only. */
const BAD_PASSWORD_VALUE =
  /"Password"\s*:\s*"(?!REDACTED_PASSWORD"|\[REDACTED\]")[^"]+"/g;

/**
 * PCI DSS 3.3 / 3.4 cardholder fields (`getDeletedTransactionHistory` Finding F11):
 * `CCNumber`, `CCExpires`, and `CCApproval` must be omitted, null, empty, or sentinel-redacted.
 */
const BAD_PCI_CARD_VALUE =
  /"(?:CCNumber|CCExpires|CCApproval)"\s*:\s*"(?!REDACTED_CC"|REDACTED"|\[REDACTED\]"|<redacted>"|<REDACTED>")[^"]+"/g;

/**
 * Credential-shaped header / cookie / query / form field names (case-insensitive).
 * A bare `auth` name matches; `x-auth-userid` (an identifier) and `author` do not.
 */
const SENSITIVE_HAR_NAME_RE =
  /authorization|cookie|token|secret|passw(?:or)?d|pwd|session|csrf|xsrf|jwt|bearer|api[-_]?key|apikey|signature|(?:^|[-_])auth$|^(?:sid|key)$/i;

export function isSensitiveHarName(name: unknown): boolean {
  return typeof name === "string" && SENSITIVE_HAR_NAME_RE.test(name.trim());
}

const COOKIE_ATTRIBUTE_RE =
  /^(?:httponly|secure|partitioned|samesite=\w+|path=\S*|domain=\S*|expires=.*|max-age=-?\d+)$/i;
const PLACEHOLDER_PAIR_RE = /^(?:[\w.%-]+=)?[[<]?redacted[>\]]?$/i;

/** A value is safe when it is empty or made only of redaction placeholders and cookie attributes. */
export function isRedactedHarValue(value: string): boolean {
  if (value.trim() === "") return true;
  return value
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part !== "")
    .every(
      (part) =>
        PLACEHOLDER_PAIR_RE.test(part) || COOKIE_ATTRIBUTE_RE.test(part),
    );
}

const URL_SECRET_QUERY_RE = /[?&]([^=&#]*)=([^&#]*)/g;

function urlLeaks(url: string): boolean {
  for (const match of url.matchAll(URL_SECRET_QUERY_RE)) {
    let name = match[1] ?? "";
    try {
      name = decodeURIComponent(name.replace(/\+/g, " "));
    } catch {
      // ignore: undecodable name is matched as written
    }
    if (isSensitiveHarName(name) && !isRedactedHarValue(match[2] ?? "")) {
      return true;
    }
  }
  return /^[a-z][a-z0-9+.-]*:\/\/[^/@]*:[^/@]*@/i.test(url);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

/**
 * Structural check on a parsed HAR: a header, cookie, queryString or form-param entry with a
 * credential-shaped name must carry only a redaction placeholder, and URLs must carry no
 * credential query values. Text that is not a HAR document yields no findings.
 */
function sweepHarStructure(text: string): HarRedactionSweepViolation[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // ignore: text that is not JSON is not a HAR document; the text rules already ran
    return [];
  }
  const entries = asRecord(asRecord(parsed)?.log)?.entries;
  if (!Array.isArray(entries)) return [];
  const violations: HarRedactionSweepViolation[] = [];
  const flag = (where: string, name: string): void => {
    violations.push({
      code: "unredacted_har_field",
      detail: `${where} "${name}" carries a non-redacted value`,
    });
  };
  entries.forEach((entry, index) => {
    for (const side of ["request", "response"] as const) {
      const message = asRecord(asRecord(entry)?.[side]);
      if (message === undefined) continue;
      const where = `entry ${index} ${side}`;
      const lists: [string, unknown, boolean][] = [
        ["header", message.headers, false],
        ["cookie", message.cookies, true],
        ["queryString", message.queryString, false],
        ["postData param", asRecord(message.postData)?.params, false],
      ];
      for (const [label, list, all] of lists) {
        if (!Array.isArray(list)) continue;
        for (const item of list) {
          const field = asRecord(item);
          if (field === undefined || typeof field.value !== "string") continue;
          const name = typeof field.name === "string" ? field.name : "";
          if (
            (all || isSensitiveHarName(name)) &&
            !isRedactedHarValue(field.value)
          ) {
            flag(`${where} ${label}`, name);
          }
        }
      }
      for (const key of ["url", "redirectURL"] as const) {
        const value = message[key];
        if (typeof value === "string" && urlLeaks(value)) flag(where, key);
      }
    }
  });
  return violations;
}

export function sweepRedactedCaptureText(
  text: string,
): readonly HarRedactionSweepViolation[] {
  const violations: HarRedactionSweepViolation[] = [];

  for (const { re, label } of FORBIDDEN) {
    if (re.test(text)) {
      violations.push({
        code: "forbidden_substring",
        detail: `redacted file contains ${label}`,
      });
    }
  }

  const badPw = text.match(BAD_PASSWORD_VALUE);
  if (badPw !== null && badPw.length > 0) {
    violations.push({
      code: "password_leak",
      detail: `non-sentinel Password values in redacted output (count ${badPw.length})`,
    });
  }

  if (/"Password"\s*:\s*""/.test(text)) {
    violations.push({
      code: "empty_password_key",
      detail: "empty Password string — use sentinel or omit",
    });
  }

  const badPci = text.match(BAD_PCI_CARD_VALUE);
  if (badPci !== null && badPci.length > 0) {
    violations.push({
      code: "pci_cardholder_leak",
      detail: `non-sentinel CCNumber/CCExpires/CCApproval values in redacted output (count ${badPci.length})`,
    });
  }

  // The `cookie` rule above matches a raw `Cookie:` header line, but a HAR stores headers as
  // {"name":"cookie","value":"…"}, so it never fired: a "redacted" HAR shipped with 311-character
  // cf_clearance and 199-character __cf_bm values and the proof still said violationCount 0.
  // The credential shapes are the check that actually sees the values.
  for (const finding of scanText(text)) {
    violations.push({
      code: "credential_shape",
      detail: `${finding.kind} at line ${finding.line} (${finding.masked})`,
    });
  }

  violations.push(...sweepHarStructure(text));

  return violations;
}

export function assertRedactedCaptureSweep(text: string): void {
  const violations = sweepRedactedCaptureText(text);
  if (violations.length === 0) return;
  console.error(
    JSON.stringify({
      signal: F402_HAR_REDACTION_SWEEP_FAILED,
      violations,
    }),
  );
  throw new Error(F402_HAR_REDACTION_SWEEP_FAILED);
}

export interface HarRedactionProof {
  readonly schemaVersion: 1;
  readonly spec: "docs/evidence/manager-boot-har-redaction.md";
  readonly harPath: string;
  readonly harSha256: string;
  readonly capturedAt: string;
  readonly entryCount: number;
  readonly managerApiEntries: number;
  readonly listAgentsCaptured: boolean;
  readonly sweep: {
    readonly ok: boolean;
    readonly violationCount: number;
  };
}

export async function buildHarRedactionProof(options: {
  readonly harPath: string;
  readonly redactedText: string;
  readonly entryCount: number;
  readonly managerApiEntries: number;
  readonly listAgentsCaptured: boolean;
}): Promise<HarRedactionProof> {
  const violations = sweepRedactedCaptureText(options.redactedText);
  const { sha256HexText } = await import("./f402_portal_version_pin.ts");
  return {
    schemaVersion: 1,
    spec: "docs/evidence/manager-boot-har-redaction.md",
    harPath: options.harPath,
    harSha256: await sha256HexText(options.redactedText),
    capturedAt: new Date().toISOString(),
    entryCount: options.entryCount,
    managerApiEntries: options.managerApiEntries,
    listAgentsCaptured: options.listAgentsCaptured,
    sweep: { ok: violations.length === 0, violationCount: violations.length },
  };
}
