import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../services/sportsdesk_webview_server.ts";

/**
 * `/api/status` carries pid, memory and the Telegram bot / webhook state (a webhook URL embeds a
 * bearer secret in its path). Detail is for loopback peers and the admin token; everyone else
 * gets liveness only, so monitors keep working.
 */

function setEnv(key: string, value: string | undefined): void {
  if (value === undefined) Reflect.deleteProperty(Bun.env, key);
  else Reflect.set(Bun.env, key, value);
}

const FAKE_TOKEN = "fake-status-admin-token-fixture";
const saved = {
  token: Bun.env["SPORTSDESK_ADMIN_TOKEN"],
  trust: Bun.env["SPORTSDESK_TRUST_PROXY"],
  audit: Bun.env["SPORTSDESK_AUDIT_DIR"],
};
const dir = mkdtempSync(join(tmpdir(), "status-gate-"));
setEnv("SPORTSDESK_ADMIN_TOKEN", FAKE_TOKEN);
setEnv("SPORTSDESK_TRUST_PROXY", undefined);
setEnv("SPORTSDESK_AUDIT_DIR", join(dir, "audit"));

// A unix-socket listener cannot see its client, so every peer is untrusted unless it
// presents the admin token (the VPS shape: Nginx in front).
const proxied = startServer({
  unix: join(dir, "proxied.sock"),
  liveRefresh: { enabled: false },
});
const loopback = startServer({
  port: 0,
  hostname: "127.0.0.1",
  liveRefresh: { enabled: false },
});

afterAll(() => {
  void proxied.stop(true);
  void loopback.stop(true);
  setEnv("SPORTSDESK_ADMIN_TOKEN", saved.token);
  setEnv("SPORTSDESK_TRUST_PROXY", saved.trust);
  setEnv("SPORTSDESK_AUDIT_DIR", saved.audit);
  rmSync(dir, { recursive: true, force: true });
});

const status = (path: string, headers?: Record<string, string>) =>
  proxied.fetch(new Request(`http://localhost${path}`, { headers }));

describe("/api/status for an untrusted peer", () => {
  for (const path of ["/api/status", "/status.json"]) {
    test(`${path} answers liveness only, with no detail`, async () => {
      const response = await status(path);
      expect(response.status).toBe(200);
      const body = (await response.json()) as Record<string, unknown>;
      expect(body["ok"]).toBe(true);
      expect(body["status"]).toBe("serving");
      expect(body["restricted"]).toBe(true);
      for (const key of ["health", "telegram", "server", "checks", "live"]) {
        expect(body).not.toHaveProperty(key);
      }
    });
  }

  test("a wrong token still gets liveness only", async () => {
    const response = await status("/api/status", {
      authorization: "Bearer not-the-token",
    });
    const body = (await response.json()) as Record<string, unknown>;
    expect(body["restricted"]).toBe(true);
    expect(body).not.toHaveProperty("health");
  });

  test("the admin token unlocks the detailed payload", async () => {
    const response = await status("/api/status", {
      authorization: `Bearer ${FAKE_TOKEN}`,
    });
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).not.toHaveProperty("restricted");
    expect(body).toHaveProperty("health");
    expect(body).toHaveProperty("checks");
    expect(body).toHaveProperty("telegram");
  });

  test("HEAD stays a liveness probe", async () => {
    const response = await proxied.fetch(
      new Request("http://localhost/api/status", { method: "HEAD" }),
    );
    expect(response.status).toBe(200);
  });
});

describe("/api/status for a loopback peer", () => {
  test("keeps the detailed payload callers rely on", async () => {
    const response = await fetch(
      `http://127.0.0.1:${loopback.port}/api/status`,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).not.toHaveProperty("restricted");
    expect(body).toHaveProperty("health");
    expect(body).toHaveProperty("telegram");
  });
});
