/**
 * @file tests/bun_install_cache_flags.test.ts
 * @description Proves --offline never contacts the registry and --prefer-offline
 * only fetches when the cache lacks the dependency, using a localhost packument.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const roots: string[] = [];
let server: ReturnType<typeof Bun.serve>;
let tarball: string;
const requests: string[] = [];

afterAll(() => {
  server.stop(true);
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function project(): { dir: string; npmrc: string } {
  const dir = mkdtempSync(join(tmpdir(), "bun-install-cache-"));
  roots.push(dir);
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      name: "cache-flag-fixture",
      private: true,
      dependencies: { "left-pad": "1.0.0" },
    }),
  );
  const npmrc = join(dir, "npmrc");
  writeFileSync(
    npmrc,
    `registry=http://127.0.0.1:${server.port}/\n//127.0.0.1:${server.port}/:_authToken=fake-token\n`,
  );
  return { dir, npmrc };
}

async function install(
  dir: string,
  npmrc: string,
  args: readonly string[],
): Promise<{ code: number | null; out: string; err: string }> {
  const env: Record<string, string | undefined> = {
    ...process.env,
    NPM_CONFIG_USERCONFIG: npmrc,
    XDG_CONFIG_HOME: join(dir, ".config"),
    BUN_INSTALL_CACHE_DIR: join(dir, "cache"),
    HOME: join(dir, "home"),
    NO_COLOR: "1",
  };
  delete env.BUN_CONFIG_REGISTRY;
  const proc = Bun.spawn([process.execPath, "install", ...args], {
    cwd: dir,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => proc.kill(), 20_000);
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  return { code, out, err };
}

beforeAll(() => {
  const root = mkdtempSync(join(tmpdir(), "bun-install-registry-"));
  roots.push(root);
  const packageDir = join(root, "package");
  mkdirSync(packageDir);
  writeFileSync(
    join(packageDir, "package.json"),
    JSON.stringify({ name: "left-pad", version: "1.0.0", main: "index.js" }),
  );
  writeFileSync(join(packageDir, "index.js"), "module.exports = 1;\n");
  tarball = join(root, "left-pad-1.0.0.tgz");
  const pack = Bun.spawnSync(["tar", "-czf", tarball, "package"], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (pack.exitCode !== 0) throw new Error(pack.stderr.toString());

  server = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      requests.push(url.pathname);
      if (url.pathname === "/left-pad") {
        return Response.json({
          name: "left-pad",
          "dist-tags": { latest: "1.0.0" },
          versions: {
            "1.0.0": {
              name: "left-pad",
              version: "1.0.0",
              dist: {
                tarball: `http://127.0.0.1:${server.port}/left-pad-1.0.0.tgz`,
              },
            },
          },
        });
      }
      if (url.pathname === "/left-pad-1.0.0.tgz") {
        return new Response(Bun.file(tarball));
      }
      return new Response("not found", { status: 404 });
    },
  });
});

describe("install cache flags", () => {
  test("--offline and --prefer-offline reuse a complete cache without network", async () => {
    const { dir, npmrc } = project();
    const online = await install(dir, npmrc, []);
    expect(online.code, online.err).toBe(0);
    expect(requests.length).toBeGreaterThan(0);

    rmSync(join(dir, "node_modules"), { recursive: true, force: true });
    requests.length = 0;
    const offline = await install(dir, npmrc, [
      "--offline",
      "--frozen-lockfile",
    ]);
    expect(offline.code, offline.err).toBe(0);
    expect(requests).toEqual([]);

    rmSync(join(dir, "node_modules"), { recursive: true, force: true });
    const preferred = await install(dir, npmrc, [
      "--prefer-offline",
      "--frozen-lockfile",
    ]);
    expect(preferred.code, preferred.err).toBe(0);
    expect(requests).toEqual([]);
  });

  test("--prefer-offline uses stale metadata without a network request", async () => {
    const { dir, npmrc } = project();
    const online = await install(dir, npmrc, []);
    expect(online.code, online.err).toBe(0);
    const cache = join(dir, "cache");
    const old = new Date("2000-01-01T00:00:00Z");
    for (const rel of new Bun.Glob("**/*").scanSync({
      cwd: cache,
      dot: true,
      onlyFiles: true,
    })) {
      utimesSync(join(cache, rel), old, old);
    }
    rmSync(join(dir, "node_modules"), { recursive: true, force: true });

    requests.length = 0;
    const preferred = await install(dir, npmrc, [
      "--prefer-offline",
      "--frozen-lockfile",
    ]);
    expect(preferred.code, preferred.err).toBe(0);
    expect(requests).toEqual([]);
  });

  test("--offline resolves from cached metadata without a lockfile", async () => {
    const { dir, npmrc } = project();
    const online = await install(dir, npmrc, []);
    expect(online.code, online.err).toBe(0);
    rmSync(join(dir, "node_modules"), { recursive: true, force: true });
    rmSync(join(dir, "bun.lock"), { force: true });

    requests.length = 0;
    const offline = await install(dir, npmrc, ["--offline"]);
    expect(offline.code, offline.err).toBe(0);
    expect(requests).toEqual([]);
  });

  test("--offline fails without touching the registry when the cache is empty", async () => {
    const { dir, npmrc } = project();
    requests.length = 0;
    const offline = await install(dir, npmrc, ["--offline"]);
    expect(offline.code).not.toBe(0);
    expect(requests).toEqual([]);
  });

  test("--prefer-offline fetches a missing dependency from the registry", async () => {
    const { dir, npmrc } = project();
    requests.length = 0;
    const preferred = await install(dir, npmrc, ["--prefer-offline"]);
    expect(preferred.code, preferred.err).toBe(0);
    expect(requests.length).toBeGreaterThan(0);
  });
});
