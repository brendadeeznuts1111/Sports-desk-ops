import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const STATUS_HTML_PATH = resolve(import.meta.dir, "..", "static/status.html");
const HTML = readFileSync(STATUS_HTML_PATH, "utf8");

describe("static/status.html explicit offline / zero-egress mode", () => {
  test("makes zero outgoing network, polling, or external-domain requests", () => {
    // No inline or external scripts, no network primitives, no timers.
    expect(HTML).not.toMatch(/<script\b/i);
    expect(HTML).not.toMatch(/\bfetch\s*\(/i);
    expect(HTML).not.toMatch(/\bXMLHttpRequest\b/i);
    expect(HTML).not.toMatch(/\bWebSocket\b/i);
    expect(HTML).not.toMatch(/\bEventSource\b/i);
    expect(HTML).not.toMatch(/\bsendBeacon\b/i);
    expect(HTML).not.toMatch(/\b(?:setInterval|setTimeout)\s*\(/i);

    // No external resource loads (<link>, <img>, @import, or http(s)/ws(s)/protocol-relative URLs).
    expect(HTML).not.toMatch(/<link\b/i);
    expect(HTML).not.toMatch(/<img\b/i);
    expect(HTML).not.toMatch(/@import\b/i);
    expect(HTML).not.toMatch(/https?:\/\//i);
    expect(HTML).not.toMatch(/wss?:\/\//i);
    expect(HTML).not.toMatch(/(?:src|href)\s*=\s*["']\/\//i);
  });

  test("renders an explicit offline banner and marks every service OFFLINE", () => {
    expect(HTML).toContain('id="offline-banner"');
    expect(HTML).toContain("OFFLINE — ZERO-EGRESS MODE");
    expect(HTML).toContain("<strong>OFFLINE</strong>");

    const serviceItems = [
      ...HTML.matchAll(
        /<li\s+class="service-item"\s+data-service="([^"]+)"\s+data-state="([^"]+)"/g,
      ),
    ];
    expect(serviceItems.length).toBeGreaterThanOrEqual(5);
    for (const match of serviceItems) {
      expect(match[2]).toBe("offline");
    }

    const badgeMatches = [
      ...HTML.matchAll(/<span class="badge-offline">([^<]+)<\/span>/g),
    ];
    expect(badgeMatches.length).toBe(serviceItems.length);
    for (const match of badgeMatches) {
      expect(match[1]).toBe("OFFLINE");
    }
  });

  test("contains zero synthetic green or live metric states in markup or payload", () => {
    // Existing .ok CSS token remains defined in <style>, but must not be applied to any element.
    expect(HTML).not.toMatch(/class="[^"]*\bok\b[^"]*"/);
    expect(HTML).not.toMatch(/\b(?:serving|healthy|online)\b/i);

    const payloadMatch = HTML.match(/<pre id="payload">([\s\S]*?)<\/pre>/);
    expect(payloadMatch).not.toBeNull();
    const payload = JSON.parse(payloadMatch?.[1] ?? "{}") as {
      ok: boolean;
      status: string;
      egress: string;
      checks: Record<string, string>;
      metrics: unknown;
    };
    expect(payload.ok).toBe(false);
    expect(payload.status).toBe("offline");
    expect(payload.egress).toBe("disabled");
    expect(payload.metrics).toBeNull();
    const checkValues = Object.values(payload.checks);
    expect(checkValues.length).toBeGreaterThanOrEqual(5);
    for (const state of checkValues) {
      expect(state).toBe("offline");
    }
  });
});
