import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { devBindHostname } from "../lib/dev_bind_host.ts";
import { startThemePreviewServer } from "../src/preview-server.ts";

const ROOT = join(import.meta.dir, "..");

/** A non-loopback IPv4 address of this machine, when it has one (CI runners and laptops do). */
function lanAddress(): string | undefined {
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && !entry.internal) return entry.address;
    }
  }
  return undefined;
}

async function reachable(host: string, port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://${host}:${port}/`, {
      signal: AbortSignal.timeout(2_000),
    });
    await response.arrayBuffer();
    return true;
  } catch {
    return false;
  }
}

describe("devBindHostname", () => {
  test("defaults to loopback and honours BIND_HOST", () => {
    expect(devBindHostname({})).toBe("127.0.0.1");
    expect(devBindHostname({ BIND_HOST: "" })).toBe("127.0.0.1");
    expect(devBindHostname({ BIND_HOST: "  " })).toBe("127.0.0.1");
    expect(devBindHostname({ BIND_HOST: "0.0.0.0" })).toBe("0.0.0.0");
    expect(devBindHostname({ BIND_HOST: " 192.0.2.7 " })).toBe("192.0.2.7");
  });
});

describe("developer servers do not listen on every interface", () => {
  test("every dev server passes an explicit hostname to Bun.serve", () => {
    for (const rel of [
      "scripts/net/record_proxy.ts",
      "scripts/dashboard_preview.ts",
      "scripts/serve_agent_graph_view.ts",
      "src/preview-server.ts",
    ]) {
      const source = readFileSync(join(ROOT, rel), "utf8");
      expect(source).toContain("devBindHostname");
      expect(source).toMatch(/hostname[:,]/);
    }
  });

  test("the theme preview server binds loopback by default", async () => {
    const server = startThemePreviewServer({ port: 0, avatarsDir: tmpdir() });
    try {
      expect(server.hostname).toBe("127.0.0.1");
      const lan = lanAddress();
      expect(await reachable("127.0.0.1", server.port as number)).toBe(true);
      if (lan !== undefined) {
        expect(await reachable(lan, server.port as number)).toBe(false);
      }
    } finally {
      await server.stop(true);
    }
  });

  test("an explicit hostname option wins", async () => {
    const server = startThemePreviewServer({
      port: 0,
      hostname: "127.0.0.1",
      avatarsDir: tmpdir(),
    });
    try {
      expect(server.hostname).toBe("127.0.0.1");
    } finally {
      await server.stop(true);
    }
  });

  test("the agent graph view script listens on loopback only, and BIND_HOST opts out", async () => {
    const listen = Bun.spawnSync(["ss", "-ltnH"], { stderr: "ignore" });
    if (listen.exitCode !== 0) return; // no ss(8): the source assertion above still holds
    const localAddressOf = async (bindHost?: string): Promise<string> => {
      const proc = Bun.spawn(
        ["bun", "run", join(ROOT, "scripts/serve_agent_graph_view.ts")],
        {
          cwd: ROOT,
          env: {
            ...Bun.env,
            GRAPH_VIEW_PORT: "0",
            GRAPH_VIEW_NO_OPEN: "1",
            ...(bindHost !== undefined ? { BIND_HOST: bindHost } : {}),
          },
          stdout: "ignore",
          stderr: "pipe",
        },
      );
      try {
        const reader = proc.stderr.getReader();
        const decoder = new TextDecoder();
        let seen = "";
        let port = 0;
        const deadline = Date.now() + 15_000;
        while (port === 0 && Date.now() < deadline) {
          const chunk = await reader.read();
          if (chunk.done) break;
          seen += decoder.decode(chunk.value);
          const match = /http:\/\/127\.0\.0\.1:(\d+)\//.exec(seen);
          if (match !== null) port = Number(match[1]);
        }
        expect(port).toBeGreaterThan(0);
        const table = Bun.spawnSync(["ss", "-ltnH"]).stdout.toString();
        const row = table
          .split("\n")
          .find((line) => line.trim().split(/\s+/)[3]?.endsWith(`:${port}`));
        return row?.trim().split(/\s+/)[3] ?? "";
      } finally {
        proc.kill();
        await proc.exited;
      }
    };
    expect(await localAddressOf()).toStartWith("127.0.0.1:");
    expect(await localAddressOf("0.0.0.0")).toMatch(/^(0\.0\.0\.0|\*):/);
  });
});
