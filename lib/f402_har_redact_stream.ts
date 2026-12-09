/**
 * Redact HAR / JSON capture text before disk write (never persist raw response bodies with secrets).
 */

import { isRecord } from "./shared_primitives.ts";
import {
  assertRedactedCaptureSweep,
  isRedactedHarValue,
  isSensitiveHarName,
} from "./f402_har_redaction_sweep.ts";
import { PRODUCTION_PASSWORD_SENTINEL } from "./f402_production_fixture_redaction.ts";

const FORBIDDEN = [
  /\bset-cookie\b/gi,
  /\bauthorization\b/gi,
  /\bBearer\s+[A-Za-z0-9._-]+/g,
];

const HAR_PLACEHOLDER = "[REDACTED]";
const URL_PLACEHOLDER = "REDACTED";

/** Replace the value of every credential-named `?name=value` pair; keeps the URL's shape. */
function redactUrlQuery(url: string): string {
  const hashAt = url.indexOf("#");
  const base = hashAt === -1 ? url : url.slice(0, hashAt);
  const hash = hashAt === -1 ? "" : url.slice(hashAt);
  const queryAt = base.indexOf("?");
  let head = base;
  let query = "";
  if (queryAt !== -1) {
    head = base.slice(0, queryAt);
    query = base
      .slice(queryAt)
      .replace(
        /([?&])([^=&]*)=([^&]*)/g,
        (match, sep: string, name: string) => {
          let decoded = name;
          try {
            decoded = decodeURIComponent(name.replace(/\+/g, " "));
          } catch {
            // ignore: undecodable name is matched as written
          }
          return isSensitiveHarName(decoded)
            ? `${sep}${name}=${URL_PLACEHOLDER}`
            : match;
        },
      );
  }
  // URL userinfo (user and password before the host) is a credential too
  head = head.replace(
    /^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i,
    `$1${URL_PLACEHOLDER}@`,
  );
  return `${head}${query}${hash}`;
}

/** Redact `{name, value}` entries (headers, queryString, params) whose name is credential-shaped. */
function redactNameValueList(list: unknown, redactAll: boolean): void {
  if (!Array.isArray(list)) return;
  for (const entry of list) {
    if (!isRecord(entry)) continue;
    if (redactAll || isSensitiveHarName(entry.name)) {
      if (typeof entry.value === "string" && !isRedactedHarValue(entry.value)) {
        entry.value = HAR_PLACEHOLDER;
      }
    }
  }
}

function redactPostData(postData: unknown): void {
  if (!isRecord(postData)) return;
  redactNameValueList(postData.params, false);
  if (typeof postData.text !== "string") return;
  const text = postData.text;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null) {
      redactJsonKeys(parsed);
      postData.text = JSON.stringify(parsed);
      return;
    }
  } catch {
    // ignore: not JSON, try form encoding below
  }
  if (/^[^=&\s]+=[^&]*(?:&[^=&\s]+=[^&]*)*$/.test(text)) {
    postData.text = redactUrlQuery(`?${text}`).slice(1);
  }
}

function redactJsonKeys(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) redactJsonKeys(item);
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "string" && isSensitiveHarName(key)) {
      value[key] = HAR_PLACEHOLDER;
    } else {
      redactJsonKeys(item);
    }
  }
}

function redactHarMessage(message: unknown, isRequest: boolean): void {
  if (!isRecord(message)) return;
  redactNameValueList(message.headers, false);
  // every cookie value is a session value; the name alone is not enough to judge
  redactNameValueList(message.cookies, true);
  if (Array.isArray(message.headers)) {
    for (const header of message.headers) {
      if (
        isRecord(header) &&
        typeof header.name === "string" &&
        typeof header.value === "string" &&
        /^(?:location|referer|content-location)$/i.test(header.name.trim())
      ) {
        header.value = redactUrlQuery(header.value);
      }
    }
  }
  if (typeof message.url === "string")
    message.url = redactUrlQuery(message.url);
  if (typeof message.redirectURL === "string") {
    message.redirectURL = redactUrlQuery(message.redirectURL);
  }
  if (isRequest) {
    redactNameValueList(message.queryString, false);
    redactPostData(message.postData);
  }
}

/** Structural pass over a parsed HAR: request/response headers, cookies, queryString, URLs, postData. */
export function redactHarStructure(har: unknown): void {
  if (!isRecord(har) || !isRecord(har.log)) return;
  const entries = har.log.entries;
  if (!Array.isArray(entries)) return;
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    redactHarMessage(entry.request, true);
    redactHarMessage(entry.response, false);
  }
}

export function redactHarJsonText(raw: string): string {
  let out = raw;
  try {
    const parsed: unknown = JSON.parse(raw);
    redactHarStructure(parsed);
    out = `${JSON.stringify(parsed, null, 2)}${raw.endsWith("\n") ? "\n" : ""}`;
  } catch {
    // ignore: not a parseable HAR document, the text passes below still apply
  }
  out = out.replace(
    /"Password"\s*:\s*"[^"]*"/g,
    `"Password":"${PRODUCTION_PASSWORD_SENTINEL}"`,
  );
  out = out.replace(/"NameFirst"\s*:\s*"[^"]*"/g, '"NameFirst":"[REDACTED]"');
  out = out.replace(/"cookie"\s*:\s*"[^"]*"/gi, '"cookie":"[REDACTED]"');
  for (const re of FORBIDDEN) {
    out = out.replace(re, "[REDACTED]");
  }
  return out;
}

export interface RedactedHarWriteResult {
  readonly redactedText: string;
  readonly bytes: number;
}

/** Redact in memory; run sentinel sweep; then caller writes (or use writeRedactedHarFile). */
export function prepareRedactedHarText(
  harObject: unknown,
): RedactedHarWriteResult {
  const raw = `${JSON.stringify(harObject, null, 2)}\n`;
  const redactedText = redactHarJsonText(raw);
  assertRedactedCaptureSweep(redactedText);
  return { redactedText, bytes: redactedText.length };
}

export async function writeRedactedHarFile(
  path: string,
  harObject: unknown,
): Promise<RedactedHarWriteResult> {
  const prepared = prepareRedactedHarText(harObject);
  await Bun.write(path, prepared.redactedText);
  return prepared;
}
