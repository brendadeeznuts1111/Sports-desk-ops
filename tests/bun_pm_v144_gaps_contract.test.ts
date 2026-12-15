/**
 * @file tests/bun_pm_v144_gaps_contract.test.ts
 * @description Hermetic mock-registry contracts for the Bun v1.4.4 package-manager
 * surfaces not already covered in `tests/bun_pm_behaviors.test.ts`, measured on
 * pinned `1.4.5+a7733435c` (and verified identically on direct `1.4.6-canary.1`).
 */

import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tempDirs: string[] = [];
const stops: Array<() => void> = [];

afterAll(() => {
  for (const stop of stops.splice(0)) stop();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function mkScratch(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function makeTgz(
  pkgJson: Record<string, unknown>,
  extraFiles: Record<string, string> = {},
): Promise<Uint8Array> {
  const encoder = new TextEncoder();
  const entries: Record<string, Uint8Array> = {
    "package/package.json": encoder.encode(JSON.stringify(pkgJson, null, 2)),
  };
  for (const [name, content] of Object.entries(extraFiles)) {
    entries[`package/${name}`] = encoder.encode(content);
  }
  return new Uint8Array(
    await new Bun.Archive(entries, { compress: "gzip", level: 1 }).bytes(),
  );
}

async function runBun(
  cwd: string,
  args: readonly string[],
  env: Record<string, string>,
): Promise<{ code: number; out: string; err: string }> {
  // Use async spawn so the in-process Bun.serve mock registry keeps serving requests.
  const proc = Bun.spawn([process.execPath, ...args], {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, out: out.trim(), err: err.trim() };
}

describe("Bun v1.4.4 PM gaps (hermetic mock registry)", () => {
  test("lockfile hasInstallScript, lifecycle env vars, gypfile:false, view/info retry, Cache-Control, shrinkwrap, publishConfig, and tilde userconfig", async () => {
    const fooTgz = await makeTgz(
      { name: "foo", version: "1.0.0", main: "index.js" },
      { "index.js": "module.exports = 1;\n" },
    );
    const hookScript =
      "node -e \"require('fs').writeFileSync('hook-env.json', JSON.stringify({name:process.env.npm_package_name,ver:process.env.npm_package_version,json:Boolean(process.env.npm_package_json),cfg:process.env.npm_package_config_mode,ev:process.env.npm_lifecycle_event,sc:process.env.npm_lifecycle_script,pfx:process.env.npm_config_local_prefix}))\"";
    const hookTgz = await makeTgz(
      {
        name: "hookpkg",
        version: "1.2.3",
        config: { mode: "fast" },
        scripts: { postinstall: hookScript },
      },
      { "index.js": "module.exports = 2;\n" },
    );
    const gypSkipTgz = await makeTgz(
      { name: "gypskip", version: "1.0.0", gypfile: false },
      { "binding.gyp": '{"targets":[]}' },
    );
    const gypOnTgz = await makeTgz(
      { name: "gypon", version: "1.0.0" },
      { "binding.gyp": '{"targets":[]}' },
    );

    let flakyHits = 0;
    let noCacheHits = 0;
    let noStoreHits = 0;
    let cachedHits = 0;
    const pubCalls: Array<{
      method: string;
      path: string;
      auth: string | null;
      tags: string[];
    }> = [];

    const registry = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === "PUT") {
          const body = (await req.json()) as {
            "dist-tags"?: Record<string, string>;
          };
          pubCalls.push({
            method: req.method,
            path: url.pathname,
            auth: req.headers.get("authorization"),
            tags: Object.keys(body["dist-tags"] ?? {}),
          });
          return Response.json({ ok: true });
        }
        switch (url.pathname) {
          case "/foo":
            return Response.json({
              name: "foo",
              "dist-tags": { latest: "1.0.0" },
              maintainers: [{ name: "Alice", email: "a@example.com" }],
              versions: {
                "1.0.0": {
                  name: "foo",
                  version: "1.0.0",
                  dist: { tarball: `${url.origin}/foo.tgz` },
                },
              },
            });
          case "/flaky":
            flakyHits += 1;
            if (flakyHits === 1) {
              return new Response("temporary outage", { status: 503 });
            }
            return Response.json({
              name: "flaky",
              "dist-tags": { latest: "2.3.4" },
              versions: {
                "2.3.4": {
                  name: "flaky",
                  version: "2.3.4",
                  dist: { tarball: `${url.origin}/foo.tgz` },
                },
              },
            });
          case "/cc-nc":
            noCacheHits += 1;
            return Response.json(
              {
                name: "cc-nc",
                "dist-tags": { latest: "1.0.0" },
                versions: {
                  "1.0.0": {
                    name: "cc-nc",
                    version: "1.0.0",
                    dist: { tarball: `${url.origin}/foo.tgz` },
                  },
                },
              },
              { headers: { "cache-control": "no-cache" } },
            );
          case "/cc-ns":
            noStoreHits += 1;
            return Response.json(
              {
                name: "cc-ns",
                "dist-tags": { latest: "1.0.0" },
                versions: {
                  "1.0.0": {
                    name: "cc-ns",
                    version: "1.0.0",
                    dist: { tarball: `${url.origin}/foo.tgz` },
                  },
                },
              },
              { headers: { "cache-control": "no-store" } },
            );
          case "/cc-ok":
            cachedHits += 1;
            return Response.json(
              {
                name: "cc-ok",
                "dist-tags": { latest: "1.0.0" },
                versions: {
                  "1.0.0": {
                    name: "cc-ok",
                    version: "1.0.0",
                    dist: { tarball: `${url.origin}/foo.tgz` },
                  },
                },
              },
              { headers: { "cache-control": "public, max-age=600" } },
            );
          case "/hookpkg":
            return Response.json({
              name: "hookpkg",
              "dist-tags": { latest: "1.2.3" },
              versions: {
                "1.2.3": {
                  name: "hookpkg",
                  version: "1.2.3",
                  hasInstallScript: true,
                  dist: { tarball: `${url.origin}/hookpkg.tgz` },
                },
              },
            });
          case "/gypskip":
            return Response.json({
              name: "gypskip",
              "dist-tags": { latest: "1.0.0" },
              versions: {
                "1.0.0": {
                  name: "gypskip",
                  version: "1.0.0",
                  gypfile: false,
                  dist: { tarball: `${url.origin}/gypskip.tgz` },
                },
              },
            });
          case "/gypon":
            return Response.json({
              name: "gypon",
              "dist-tags": { latest: "1.0.0" },
              versions: {
                "1.0.0": {
                  name: "gypon",
                  version: "1.0.0",
                  dist: { tarball: `${url.origin}/gypon.tgz` },
                },
              },
            });
          case "/foo.tgz":
            return new Response(fooTgz, {
              headers: { "content-type": "application/gzip" },
            });
          case "/hookpkg.tgz":
            return new Response(hookTgz, {
              headers: { "content-type": "application/gzip" },
            });
          case "/gypskip.tgz":
            return new Response(gypSkipTgz, {
              headers: { "content-type": "application/gzip" },
            });
          case "/gypon.tgz":
            return new Response(gypOnTgz, {
              headers: { "content-type": "application/gzip" },
            });
          default:
            return new Response("not found", { status: 404 });
        }
      },
    });
    stops.push(() => {
      void registry.stop(true);
    });

    const regUrl = `http://127.0.0.1:${registry.port}`;
    const root = mkScratch("bun-pm-v144-gaps-");
    const homeDir = join(root, "home");
    const cacheDir = join(root, "cache");
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      join(homeDir, ".npmrc"),
      `registry=${regUrl}/\n//127.0.0.1:${registry.port}/:_authToken=mock-tok\n`,
    );
    const env = {
      PATH: process.env.PATH ?? "",
      HOME: homeDir,
      BUN_INSTALL_CACHE_DIR: cacheDir,
      // Leading ~/ expansion on NPM_CONFIG_USERCONFIG.
      NPM_CONFIG_USERCONFIG: "~/.npmrc",
    };

    // 1. hasInstallScript in bun.lock + dependency lifecycle env vars.
    const hookDir = join(root, "hook");
    mkdirSync(hookDir, { recursive: true });
    writeFileSync(
      join(hookDir, "package.json"),
      JSON.stringify({
        name: "hook-consumer",
        version: "1.0.0",
        private: true,
        trustedDependencies: ["hookpkg"],
      }),
    );
    const hookAdd = await runBun(hookDir, ["add", "hookpkg"], env);
    expect(hookAdd.code, hookAdd.err).toBe(0);
    expect(readFileSync(join(hookDir, "bun.lock"), "utf8")).toContain(
      "hasInstallScript",
    );
    const hookEnv = JSON.parse(
      readFileSync(
        join(hookDir, "node_modules", "hookpkg", "hook-env.json"),
        "utf8",
      ),
    ) as Record<string, unknown>;
    expect(hookEnv).toMatchObject({
      name: "hookpkg",
      ver: "1.2.3",
      json: true,
      cfg: "fast",
      ev: "postinstall",
      sc: hookScript,
    });
    expect(String(hookEnv.pfx)).toEndWith("/hook");

    // 2. gypfile: false skips implicit node-gyp rebuild; control without it tries node-gyp.
    const gypDir = join(root, "gyp");
    mkdirSync(gypDir, { recursive: true });
    writeFileSync(
      join(gypDir, "package.json"),
      JSON.stringify({
        name: "gyp-consumer",
        version: "1.0.0",
        private: true,
        trustedDependencies: ["gypskip", "gypon"],
      }),
    );
    const gypSkipRes = await runBun(gypDir, ["add", "gypskip"], env);
    expect(gypSkipRes.code, gypSkipRes.err).toBe(0);
    const gypOnRes = await runBun(gypDir, ["add", "gypon"], env);
    expect(gypOnRes.code).toBe(1);
    expect(gypOnRes.err).toContain("/node-gyp - 404");

    // 3. bun pm view outside a project with multiple fields + nested path; bun info retries 503.
    const outsideDir = join(root, "outside");
    mkdirSync(outsideDir, { recursive: true });
    const viewRes = await runBun(
      outsideDir,
      ["pm", "view", "foo", "version", "maintainers[0].name"],
      env,
    );
    expect(viewRes.code, viewRes.err).toBe(0);
    expect(viewRes.out).toBe(
      'version = "1.0.0"\nmaintainers[0].name = "Alice"',
    );

    const retryRes = await runBun(
      outsideDir,
      ["info", "flaky", "version"],
      env,
    );
    expect(retryRes.code, retryRes.err).toBe(0);
    expect(retryRes.out).toBe("2.3.4");
    expect(flakyHits).toBe(2);

    // 4. bun install respects Cache-Control: no-cache / no-store (2 hits) vs max-age=600 (1 hit).
    for (const pkg of ["cc-nc", "cc-ns", "cc-ok"] as const) {
      for (let i = 1; i <= 2; i += 1) {
        const d = join(root, `${pkg}-${i}`);
        mkdirSync(d, { recursive: true });
        writeFileSync(
          join(d, "package.json"),
          JSON.stringify({
            name: `t-${pkg}-${i}`,
            version: "1.0.0",
            private: true,
            dependencies: { [pkg]: "latest" },
          }),
        );
        expect((await runBun(d, ["install"], env)).code).toBe(0);
      }
    }
    expect(noCacheHits).toBe(2);
    expect(noStoreHits).toBe(2);
    expect(cachedHits).toBe(1);

    // 5. npm-shrinkwrap.json migrates via bun pm migrate.
    const shrinkDir = join(root, "shrink");
    mkdirSync(shrinkDir, { recursive: true });
    writeFileSync(
      join(shrinkDir, "package.json"),
      JSON.stringify({
        name: "shrink",
        version: "1.0.0",
        dependencies: { foo: "1.0.0" },
      }),
    );
    writeFileSync(
      join(shrinkDir, "npm-shrinkwrap.json"),
      JSON.stringify({
        name: "shrink",
        version: "1.0.0",
        lockfileVersion: 3,
        requires: true,
        packages: {
          "": {
            name: "shrink",
            version: "1.0.0",
            dependencies: { foo: "1.0.0" },
          },
          "node_modules/foo": {
            version: "1.0.0",
            resolved: `${regUrl}/foo.tgz`,
          },
        },
      }),
    );
    const migRes = await runBun(shrinkDir, ["pm", "migrate"], env);
    expect(migRes.code, migRes.err).toBe(0);
    expect(existsSync(join(shrinkDir, "bun.lock"))).toBe(true);
    expect(migRes.err).toContain("npm-shrinkwrap.json");

    // 6. bun publish prerelease refusal + publishConfig.registry/tag + @scope:registry.
    const preNoTagDir = join(root, "pub-notag");
    mkdirSync(preNoTagDir, { recursive: true });
    writeFileSync(
      join(preNoTagDir, "package.json"),
      JSON.stringify({
        name: "prepkg",
        version: "2.0.0-beta.1",
        publishConfig: { registry: `${regUrl}/` },
      }),
    );
    const preNoTag = await runBun(preNoTagDir, ["publish"], env);
    expect(preNoTag.code).toBe(1);
    expect(preNoTag.err).toContain("prerelease needs a tag");

    const preTagDir = join(root, "pub-tag");
    mkdirSync(preTagDir, { recursive: true });
    writeFileSync(
      join(preTagDir, "package.json"),
      JSON.stringify({
        name: "prepkg",
        version: "2.0.0-beta.1",
        publishConfig: { registry: `${regUrl}/`, tag: "beta" },
      }),
    );
    expect((await runBun(preTagDir, ["publish"], env)).code).toBe(0);

    const scopeDir = join(root, "pub-scope");
    mkdirSync(scopeDir, { recursive: true });
    writeFileSync(
      join(scopeDir, "package.json"),
      JSON.stringify({
        name: "@acme/scpkg",
        version: "1.0.0",
        publishConfig: { "@acme:registry": `${regUrl}/` },
      }),
    );
    expect((await runBun(scopeDir, ["publish"], env)).code).toBe(0);
    expect(pubCalls).toEqual([
      {
        method: "PUT",
        path: "/prepkg",
        auth: "Bearer mock-tok",
        tags: ["beta"],
      },
      {
        method: "PUT",
        path: "/@acme%2fscpkg",
        auth: "Bearer mock-tok",
        tags: ["latest"],
      },
    ]);
  });

  test("bun pm version exports lifecycle env vars and bun create --ignore-scripts skips tasks", async () => {
    const root = mkScratch("bun-pm-v144-local-");
    const env = { PATH: process.env.PATH ?? "", HOME: root };

    const verDir = join(root, "ver");
    mkdirSync(verDir, { recursive: true });
    writeFileSync(
      join(verDir, "package.json"),
      JSON.stringify({
        name: "verpkg",
        version: "1.0.0",
        scripts: {
          preversion:
            "echo pre:$npm_old_version:$npm_new_version:$npm_command:$npm_package_version",
          version:
            "echo ver:$npm_old_version:$npm_new_version:$npm_command:$npm_package_version",
          postversion:
            "echo post:$npm_old_version:$npm_new_version:$npm_command:$npm_package_version",
        },
      }),
    );
    const dryRes = await runBun(
      verDir,
      ["pm", "version", "minor", "--no-git-tag-version", "--dry-run"],
      env,
    );
    expect(dryRes.code, dryRes.err).toBe(0);
    expect(dryRes.out).toBe("v1.1.0");
    expect(
      (
        JSON.parse(readFileSync(join(verDir, "package.json"), "utf8")) as {
          version: string;
        }
      ).version,
    ).toBe("1.0.0");

    const applyRes = await runBun(
      verDir,
      ["pm", "version", "minor", "--no-git-tag-version"],
      env,
    );
    expect(applyRes.code, applyRes.err).toBe(0);
    expect(applyRes.out.split("\n")).toEqual([
      "pre:1.0.0:1.1.0:version:1.0.0",
      "ver:1.0.0:1.1.0:version:1.1.0",
      "post:1.0.0:1.1.0:version:1.1.0",
      "v1.1.0",
    ]);

    const tmpl = join(root, "tmpl");
    mkdirSync(tmpl, { recursive: true });
    writeFileSync(
      join(tmpl, "package.json"),
      JSON.stringify({
        name: "tmpl",
        version: "1.0.0",
        "bun-create": {
          postinstall:
            "node -e \"require('fs').writeFileSync('created-marker', '1')\"",
        },
      }),
    );
    const defDir = join(root, "def");
    const defRes = await runBun(root, ["create", tmpl, defDir], env);
    expect(defRes.code, defRes.err).toBe(0);
    expect(existsSync(join(defDir, "created-marker"))).toBe(true);

    const ignDir = join(root, "ign");
    const ignRes = await runBun(
      root,
      ["create", tmpl, ignDir, "--ignore-scripts"],
      env,
    );
    expect(ignRes.code, ignRes.err).toBe(0);
    expect(existsSync(join(ignDir, "created-marker"))).toBe(false);

    const cfgDir = join(root, "cfg");
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(
      join(cfgDir, "bunfig.toml"),
      "[install]\nignoreScripts = true\n",
    );
    const cfgRes = await runBun(
      cfgDir,
      ["create", tmpl, join(cfgDir, "out")],
      env,
    );
    expect(cfgRes.code, cfgRes.err).toBe(0);
    expect(existsSync(join(cfgDir, "out", "created-marker"))).toBe(false);

    const npmDir = join(root, "npm");
    mkdirSync(npmDir, { recursive: true });
    writeFileSync(join(npmDir, ".npmrc"), "ignore-scripts=true\n");
    const npmRes = await runBun(
      npmDir,
      ["create", tmpl, join(npmDir, "out")],
      env,
    );
    expect(npmRes.code, npmRes.err).toBe(0);
    expect(existsSync(join(npmDir, "out", "created-marker"))).toBe(false);

    // workspace:* referencing the root package in bun install and bun pm pack.
    const wsRoot = join(root, "ws");
    const wsChild = join(wsRoot, "packages", "child");
    mkdirSync(wsChild, { recursive: true });
    writeFileSync(
      join(wsRoot, "package.json"),
      JSON.stringify({
        name: "my-root",
        version: "2.5.0",
        workspaces: ["packages/*"],
      }),
    );
    writeFileSync(
      join(wsChild, "package.json"),
      JSON.stringify({
        name: "child-pkg",
        version: "1.0.0",
        dependencies: { "my-root": "workspace:*" },
      }),
    );
    expect((await runBun(wsRoot, ["install"], env)).code).toBe(0);
    expect((await runBun(wsChild, ["pm", "pack", "--dry-run"], env)).code).toBe(
      0,
    );
  });

  test("per-version minimumReleaseAge, bunx -p/--trust, audit fix overrides, security scanner, globalStore, and auto-install", async () => {
    const { statSync } = await import("node:fs");
    const vuln1Tgz = await makeTgz(
      { name: "vuln", version: "1.0.0", main: "index.js" },
      { "index.js": 'module.exports = "1.0.0";\n' },
    );
    const vuln2Tgz = await makeTgz(
      { name: "vuln", version: "1.0.1", main: "index.js" },
      { "index.js": 'module.exports = "1.0.1";\n' },
    );
    const vuln3Tgz = await makeTgz(
      { name: "vuln", version: "1.0.2", main: "index.js" },
      { "index.js": 'module.exports = "1.0.2";\n' },
    );
    const cliTgz = await makeTgz(
      {
        name: "toolpkg",
        version: "1.0.0",
        bin: { mytool: "bin.js" },
        scripts: {
          postinstall:
            "node -e \"require('fs').writeFileSync('trusted.txt', 'ok')\"",
        },
      },
      {
        "bin.js":
          '#!/usr/bin/env bun\nimport { existsSync } from "node:fs";\nimport { join } from "node:path";\nconsole.log("MYTOOL_OK:" + existsSync(join(import.meta.dir, "trusted.txt")));\n',
      },
    );

    const now = Date.now();
    const freshIso = new Date(now - 60_000).toISOString();
    const oldIso = new Date(now - 10 * 86_400_000).toISOString();
    let whoamiHits = 0;
    let auditHits = 0;
    let shortCcHits = 0;

    const registry = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        switch (url.pathname) {
          case "/-/whoami":
            whoamiHits += 1;
            if (whoamiHits === 1) return new Response("err", { status: 503 });
            return Response.json({ username: "mockuser" });
          case "/-/npm/v1/security/audits/quick":
            auditHits += 1;
            if (auditHits === 1) return new Response("err", { status: 503 });
            return Response.json({
              actions: [],
              advisories: {
                "100": {
                  id: 100,
                  module_name: "vuln",
                  severity: "high",
                  title: "Mock vuln",
                  vulnerable_versions: "<1.0.1",
                  patched_versions: ">=1.0.1",
                  url: "https://example.invalid/adv/100",
                },
              },
              metadata: {
                vulnerabilities: {
                  info: 0,
                  low: 0,
                  moderate: 0,
                  high: 1,
                  critical: 0,
                },
              },
            });
          case "/-/npm/v1/security/advisories/bulk":
            auditHits += 1;
            if (auditHits === 1) return new Response("err", { status: 503 });
            return Response.json({
              vuln: [
                {
                  id: 100,
                  title: "Mock vuln",
                  severity: "high",
                  vulnerable_versions: "<1.0.1",
                  url: "https://example.invalid/adv/100",
                  cwe: [],
                },
              ],
            });
          case "/vuln":
            return Response.json({
              name: "vuln",
              "dist-tags": { latest: "1.0.2" },
              versions: {
                "1.0.0": {
                  name: "vuln",
                  version: "1.0.0",
                  dist: { tarball: `${url.origin}/vuln-1.0.0.tgz` },
                },
                "1.0.1": {
                  name: "vuln",
                  version: "1.0.1",
                  dist: { tarball: `${url.origin}/vuln-1.0.1.tgz` },
                },
                "1.0.2": {
                  name: "vuln",
                  version: "1.0.2",
                  dist: { tarball: `${url.origin}/vuln-1.0.2.tgz` },
                },
              },
              time: {
                created: oldIso,
                "1.0.0": oldIso,
                "1.0.1": freshIso,
                "1.0.2": freshIso,
              },
            });
          case "/toolpkg":
            return Response.json({
              name: "toolpkg",
              "dist-tags": { latest: "1.0.0" },
              versions: {
                "1.0.0": {
                  name: "toolpkg",
                  version: "1.0.0",
                  hasInstallScript: true,
                  bin: { mytool: "bin.js" },
                  dist: { tarball: `${url.origin}/toolpkg.tgz` },
                },
              },
              time: { created: oldIso, "1.0.0": freshIso },
            });
          case "/shortcc":
            shortCcHits += 1;
            return Response.json(
              {
                name: "shortcc",
                "dist-tags": { latest: "1.0.0" },
                versions: {
                  "1.0.0": {
                    name: "shortcc",
                    version: "1.0.0",
                    dist: { tarball: `${url.origin}/vuln-1.0.0.tgz` },
                  },
                },
              },
              { headers: { "cache-control": "max-age=1" } },
            );
          case "/vuln-1.0.0.tgz":
            return new Response(vuln1Tgz);
          case "/vuln-1.0.1.tgz":
            return new Response(vuln2Tgz);
          case "/vuln-1.0.2.tgz":
            return new Response(vuln3Tgz);
          case "/toolpkg.tgz":
            return new Response(cliTgz);
          default:
            return new Response("not found", { status: 404 });
        }
      },
    });
    stops.push(() => {
      void registry.stop(true);
    });

    const regUrl = `http://127.0.0.1:${registry.port}`;
    const root = mkScratch("bun-pm-v144-deep-");
    const homeDir = join(root, "home");
    const cacheDir = join(root, "cache");
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      join(homeDir, ".npmrc"),
      `registry=${regUrl}/\n//127.0.0.1:${registry.port}/:_authToken=tok\n`,
    );
    const env = {
      PATH: process.env.PATH ?? "",
      HOME: homeDir,
      BUN_INSTALL_CACHE_DIR: cacheDir,
      NPM_CONFIG_USERCONFIG: "~/.npmrc",
    };

    // Per-version minimumReleaseAgeExcludes blocks fresh 1.0.2 while allowing excluded fresh 1.0.1.
    const mraDir = join(root, "mra");
    mkdirSync(mraDir, { recursive: true });
    writeFileSync(
      join(mraDir, "package.json"),
      JSON.stringify({ name: "mra", version: "1.0.0", private: true }),
    );
    writeFileSync(
      join(mraDir, "bunfig.toml"),
      '[install]\nminimumReleaseAge = "3d"\nminimumReleaseAgeExcludes = ["vuln@1.0.1"]\n',
    );
    expect((await runBun(mraDir, ["add", "vuln@^1.0.0"], env)).code).toBe(0);
    expect(
      (
        JSON.parse(
          readFileSync(join(mraDir, "node_modules/vuln/package.json"), "utf8"),
        ) as { version: string }
      ).version,
    ).toBe("1.0.1");

    // bunx --minimum-release-age 3d blocks fresh package; --trust -p runs postinstall & tool.
    const bxDir = join(root, "bx");
    mkdirSync(bxDir, { recursive: true });
    expect(
      (
        await runBun(
          bxDir,
          ["x", "--minimum-release-age", "3d", "-p", "toolpkg", "mytool"],
          env,
        )
      ).code,
    ).toBe(1);
    const trustRes = await runBun(
      bxDir,
      ["x", "--trust", "-p", "toolpkg", "mytool"],
      env,
    );
    expect(trustRes.code, trustRes.err).toBe(0);
    expect(trustRes.out).toBe("MYTOOL_OK:true");

    // whoami 503 retry + audit fix 503 retry and overrides rewrite.
    const wRes = await runBun(root, ["pm", "whoami"], env);
    expect(wRes.code, wRes.err).toBe(0);
    expect(wRes.out).toBe("mockuser");
    expect(whoamiHits).toBe(2);

    const audDir = join(root, "aud");
    mkdirSync(audDir, { recursive: true });
    writeFileSync(
      join(audDir, "package.json"),
      JSON.stringify({
        name: "aud",
        version: "1.0.0",
        private: true,
        dependencies: { vuln: "^1.0.0" },
        overrides: { vuln: "1.0.0" },
      }),
    );
    expect((await runBun(audDir, ["install"], env)).code).toBe(0);
    const audRes = await runBun(audDir, ["audit", "fix"], env);
    expect(auditHits).toBeGreaterThanOrEqual(2);
    expect(audRes.out).toContain("package.json (overrides): 1.0.0 -> 1.0.1");
    expect(
      (
        JSON.parse(readFileSync(join(audDir, "package.json"), "utf8")) as {
          overrides: Record<string, string>;
        }
      ).overrides,
    ).toEqual({ vuln: "1.0.1" });

    // Security scanner sees registry, tarball (named from its package.json), file:, and link: deps.
    const scanDir = join(root, "scan");
    const lfDir = join(root, "localfile");
    const llDir = join(root, "locallink");
    mkdirSync(scanDir, { recursive: true });
    mkdirSync(lfDir, { recursive: true });
    mkdirSync(llDir, { recursive: true });
    writeFileSync(
      join(lfDir, "package.json"),
      JSON.stringify({ name: "lf", version: "1.0.0" }),
    );
    writeFileSync(
      join(llDir, "package.json"),
      JSON.stringify({ name: "ll", version: "1.0.0" }),
    );
    const scanOut = join(root, "scanned.json");
    writeFileSync(
      join(root, "scanner.js"),
      `const fs = require("fs");
module.exports = { scanner: { version: "1", async scan({ packages }) {
  fs.writeFileSync(${JSON.stringify(scanOut)}, JSON.stringify(packages.map(p => ({ name: p.name, version: p.version, tarball: p.tarball })).sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))));
  return [];
} } };`,
    );
    writeFileSync(
      join(scanDir, "bunfig.toml"),
      `[install.security]\nscanner = ${JSON.stringify(join(root, "scanner.js"))}\n`,
    );
    writeFileSync(
      join(scanDir, "package.json"),
      JSON.stringify({
        name: "scanme",
        version: "1.0.0",
        private: true,
        dependencies: {
          vuln: "1.0.0",
          tgzdep: `${regUrl}/vuln-1.0.0.tgz`,
          lf: "file:../localfile",
          ll: "link:../locallink",
        },
      }),
    );
    expect((await runBun(scanDir, ["install"], env)).code).toBe(0);
    expect(JSON.parse(readFileSync(scanOut, "utf8"))).toEqual([
      { name: "lf", version: "file:../localfile", tarball: "" },
      { name: "ll", version: "link:../locallink", tarball: "" },
      { name: "vuln", version: "1.0.0", tarball: `${regUrl}/vuln-1.0.0.tgz` },
      {
        name: "vuln",
        version: `${regUrl}/vuln-1.0.0.tgz`,
        tarball: `${regUrl}/vuln-1.0.0.tgz`,
      },
    ]);

    // globalStore = true preserves link inode and mtime across a no-op install.
    const gsDir = join(root, "gs");
    mkdirSync(gsDir, { recursive: true });
    writeFileSync(
      join(gsDir, "bunfig.toml"),
      "[install]\nglobalStore = true\n",
    );
    writeFileSync(
      join(gsDir, "package.json"),
      JSON.stringify({
        name: "gs",
        version: "1.0.0",
        private: true,
        dependencies: { vuln: "1.0.0" },
      }),
    );
    expect((await runBun(gsDir, ["install"], env)).code).toBe(0);
    const st1 = statSync(join(gsDir, "node_modules/vuln"));
    await Bun.sleep(40);
    expect((await runBun(gsDir, ["install"], env)).code).toBe(0);
    const st2 = statSync(join(gsDir, "node_modules/vuln"));
    expect(st2.ino).toBe(st1.ino);
    expect(st2.mtimeMs).toBe(st1.mtimeMs);

    // Auto-install reads .npmrc registry and applies overrides.
    const autoDir = join(root, "auto");
    mkdirSync(autoDir, { recursive: true });
    writeFileSync(
      join(autoDir, "package.json"),
      JSON.stringify({
        name: "auto",
        version: "1.0.0",
        private: true,
        dependencies: { vuln: "^1.0.0", lf: "file:../localfile" },
        overrides: { vuln: "1.0.1" },
      }),
    );
    writeFileSync(
      join(autoDir, "entry.ts"),
      'import v from "vuln";\nconsole.log(v);\n',
    );
    const autoRes = await runBun(autoDir, ["entry.ts"], env);
    expect(autoRes.code, autoRes.err).toBe(0);
    expect(autoRes.out).toBe("1.0.1");

    // Cache-Control: max-age=1 expires and re-fetches after >1s.
    for (let i = 1; i <= 2; i += 1) {
      const dc = join(root, `scc-${i}`);
      mkdirSync(dc, { recursive: true });
      writeFileSync(
        join(dc, "package.json"),
        JSON.stringify({
          name: `scc-${i}`,
          version: "1.0.0",
          dependencies: { shortcc: "latest" },
        }),
      );
      expect((await runBun(dc, ["install"], env)).code).toBe(0);
      if (i === 1) await Bun.sleep(1_200);
    }
    expect(shortCcHits).toBe(2);

    // Tilde expansion for BUN_INSTALL / BUN_INSTALL_CACHE_DIR / BUN_INSTALL_BIN.
    const { realpathSync } = await import("node:fs");
    const tildeEnv = {
      PATH: process.env.PATH ?? "",
      HOME: homeDir,
      BUN_INSTALL: "~/.bun-x",
      XDG_CACHE_HOME: "~/.xdg-cache",
      BUN_INSTALL_CACHE_DIR: "~/.bun-cache",
      BUN_INSTALL_GLOBAL_DIR: "~/.bun-global",
      BUN_INSTALL_BIN: "~/.bun-bin",
    };
    const cacheOut = await runBun(root, ["pm", "cache"], tildeEnv);
    const binOut = await runBun(root, ["pm", "bin", "-g"], tildeEnv);
    expect(cacheOut.code).toBe(0);
    expect(binOut.code).toBe(0);
    expect(cacheOut.out).toBe(join(realpathSync(homeDir), ".bun-cache"));
    expect(binOut.out).toBe(join(realpathSync(homeDir), ".bun-bin"));

    // bun pm pkg set supports nested array/object and bracketed keys.
    const pkgDir = join(root, "pkg-nested");
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(
      join(pkgDir, "package.json"),
      JSON.stringify({ name: "p", version: "1.0.0" }),
    );
    expect(
      (
        await runBun(
          pkgDir,
          [
            "pm",
            "pkg",
            "set",
            "contributors[0].name=Jane",
            "exports[./package.json]=./package.json",
          ],
          env,
        )
      ).code,
    ).toBe(0);
    expect(
      JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")),
    ).toEqual({
      name: "p",
      version: "1.0.0",
      contributors: [{ name: "Jane" }],
      exports: { "./package.json": "./package.json" },
    });

    // bun pm ls <name> --omit=dev --depth=0 requires a lockfile and filters to production deps.
    const lsNoLock = await runBun(
      pkgDir,
      ["pm", "ls", "a", "--omit=dev", "--depth=0"],
      env,
    );
    expect(lsNoLock.code).toBe(1);
    expect(lsNoLock.err).toContain("missing lockfile");

    const lsDir = join(root, "ls-ok");
    const lsDep = join(root, "ls-dev");
    mkdirSync(lsDir, { recursive: true });
    mkdirSync(lsDep, { recursive: true });
    writeFileSync(
      join(lsDep, "package.json"),
      JSON.stringify({ name: "devonly", version: "1.0.0" }),
    );
    writeFileSync(
      join(lsDir, "package.json"),
      JSON.stringify({
        name: "ls-ok",
        version: "1.0.0",
        private: true,
        dependencies: { vuln: "1.0.0" },
        devDependencies: { devonly: "file:../ls-dev" },
      }),
    );
    expect((await runBun(lsDir, ["install"], env)).code).toBe(0);
    const lsProd = await runBun(
      lsDir,
      ["pm", "ls", "vuln", "--omit=dev", "--depth=0"],
      env,
    );
    expect(lsProd.code, lsProd.err).toBe(0);
    expect(lsProd.out).toContain("vuln@1.0.0");
    expect(lsProd.out).not.toContain("devonly");

    // bun patch refuses file: folders; succeeds on a registry tarball dep.
    const filePatch = await runBun(lsDir, ["patch", "devonly"], env);
    expect(filePatch.code).toBe(1);
    expect(filePatch.err).toContain("refusing to patch file: folder");
    expect((await runBun(lsDir, ["patch", "vuln"], env)).code).toBe(0);
    const patchedFile = join(lsDir, "node_modules/vuln/index.js");
    writeFileSync(patchedFile, 'module.exports = "patched";\n');
    const commitRes = await runBun(
      lsDir,
      ["patch", "--commit", join(lsDir, "node_modules/vuln")],
      env,
    );
    expect(commitRes.code, commitRes.err).toBe(0);
    expect(
      (
        JSON.parse(readFileSync(join(lsDir, "package.json"), "utf8")) as {
          patchedDependencies?: Record<string, string>;
        }
      ).patchedDependencies?.["vuln@1.0.0"],
    ).toBeDefined();
  }, 20_000);

  test("Yarn Berry migration/refusals, publish --recursive --filter, deprecated selection, peer isolation, and Retry-After vs backoff=0", async () => {
    const root = mkScratch("bun-pm-v144-berry-");
    const depTgz = await makeTgz({ name: "dep-ok", version: "1.0.0" });
    const depIntegrity = `sha512-${Buffer.from(
      new Bun.CryptoHasher("sha512").update(depTgz).digest(),
    ).toString("base64")}`;
    const depr100 = await makeTgz({ name: "depr-pkg", version: "1.0.0" });
    const depr110 = await makeTgz({ name: "depr-pkg", version: "1.1.0" });
    const depr200 = await makeTgz({ name: "depr-pkg", version: "2.0.0" });
    const peer410 = await makeTgz({ name: "expr-peer", version: "4.1.0" });
    const peer500 = await makeTgz({ name: "expr-peer", version: "5.0.0" });
    const needsV4 = await makeTgz({
      name: "needs-v4",
      version: "1.0.0",
      peerDependencies: { "expr-peer": "^4.0.0" },
    });
    const usesV5 = await makeTgz({
      name: "uses-v5",
      version: "1.0.0",
      dependencies: { "expr-peer": "5.0.0" },
    });
    const retryTgz = await makeTgz({ name: "retry-pkg", version: "1.0.0" });

    const published: string[] = [];
    let hit429Default = 0;
    let hit429Zero = 0;
    let hit408 = 0;

    const reg: Bun.Server<undefined> = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req): Response {
        const u = new URL(req.url);
        const base = `http://127.0.0.1:${reg.port}`;
        if (req.method === "PUT") {
          published.push(decodeURIComponent(u.pathname.slice(1)));
          return Response.json({ ok: true });
        }
        if (u.pathname === "/dep-ok/-/dep-ok-1.0.0.tgz") {
          return new Response(new Uint8Array(depTgz));
        }
        if (u.pathname === "/dep-ok") {
          return Response.json({
            name: "dep-ok",
            "dist-tags": { latest: "1.0.0" },
            versions: {
              "1.0.0": {
                name: "dep-ok",
                version: "1.0.0",
                dist: {
                  tarball: `${base}/dep-ok/-/dep-ok-1.0.0.tgz`,
                  integrity: depIntegrity,
                },
              },
            },
          });
        }
        if (u.pathname === "/depr-pkg") {
          const v = u.searchParams.get("v");
          if (v === "1.0.0") return new Response(new Uint8Array(depr100));
          if (v === "1.1.0") return new Response(new Uint8Array(depr110));
          if (v === "2.0.0") return new Response(new Uint8Array(depr200));
          return Response.json({
            name: "depr-pkg",
            "dist-tags": { latest: "2.0.0" },
            versions: {
              "1.0.0": {
                name: "depr-pkg",
                version: "1.0.0",
                dist: { tarball: `${base}/depr-pkg?v=1.0.0` },
              },
              "1.1.0": {
                name: "depr-pkg",
                version: "1.1.0",
                deprecated: "old v1",
                dist: { tarball: `${base}/depr-pkg?v=1.1.0` },
              },
              "2.0.0": {
                name: "depr-pkg",
                version: "2.0.0",
                deprecated: "latest deprecated",
                dist: { tarball: `${base}/depr-pkg?v=2.0.0` },
              },
            },
          });
        }
        if (u.pathname === "/expr-peer") {
          const v = u.searchParams.get("v");
          if (v === "4.1.0") return new Response(new Uint8Array(peer410));
          if (v === "5.0.0") return new Response(new Uint8Array(peer500));
          return Response.json({
            name: "expr-peer",
            "dist-tags": { latest: "5.0.0" },
            versions: {
              "4.1.0": {
                name: "expr-peer",
                version: "4.1.0",
                dist: { tarball: `${base}/expr-peer?v=4.1.0` },
              },
              "5.0.0": {
                name: "expr-peer",
                version: "5.0.0",
                dist: { tarball: `${base}/expr-peer?v=5.0.0` },
              },
            },
          });
        }
        if (u.pathname === "/needs-v4") {
          if (u.searchParams.get("tgz")) {
            return new Response(new Uint8Array(needsV4));
          }
          return Response.json({
            name: "needs-v4",
            "dist-tags": { latest: "1.0.0" },
            versions: {
              "1.0.0": {
                name: "needs-v4",
                version: "1.0.0",
                peerDependencies: { "expr-peer": "^4.0.0" },
                dist: { tarball: `${base}/needs-v4?tgz=1` },
              },
            },
          });
        }
        if (u.pathname === "/uses-v5") {
          if (u.searchParams.get("tgz")) {
            return new Response(new Uint8Array(usesV5));
          }
          return Response.json({
            name: "uses-v5",
            "dist-tags": { latest: "1.0.0" },
            versions: {
              "1.0.0": {
                name: "uses-v5",
                version: "1.0.0",
                dependencies: { "expr-peer": "5.0.0" },
                dist: { tarball: `${base}/uses-v5?tgz=1` },
              },
            },
          });
        }
        if (u.pathname === "/r429-default") {
          if (u.searchParams.get("tgz")) {
            return new Response(new Uint8Array(retryTgz));
          }
          hit429Default += 1;
          if (hit429Default === 1) {
            return new Response("slow", {
              status: 429,
              headers: { "Retry-After": "1" },
            });
          }
          return Response.json({
            name: "r429-default",
            "dist-tags": { latest: "1.0.0" },
            versions: {
              "1.0.0": {
                name: "r429-default",
                version: "1.0.0",
                dist: { tarball: `${base}/r429-default?tgz=1` },
              },
            },
          });
        }
        if (u.pathname === "/r429-zero") {
          if (u.searchParams.get("tgz")) {
            return new Response(new Uint8Array(retryTgz));
          }
          hit429Zero += 1;
          if (hit429Zero === 1) {
            return new Response("slow", {
              status: 429,
              headers: { "Retry-After": "1" },
            });
          }
          return Response.json({
            name: "r429-zero",
            "dist-tags": { latest: "1.0.0" },
            versions: {
              "1.0.0": {
                name: "r429-zero",
                version: "1.0.0",
                dist: { tarball: `${base}/r429-zero?tgz=1` },
              },
            },
          });
        }
        if (u.pathname === "/r408") {
          if (u.searchParams.get("tgz")) {
            return new Response(new Uint8Array(retryTgz));
          }
          hit408 += 1;
          if (hit408 === 1) {
            return new Response("timeout", { status: 408 });
          }
          return Response.json({
            name: "r408",
            "dist-tags": { latest: "1.0.0" },
            versions: {
              "1.0.0": {
                name: "r408",
                version: "1.0.0",
                dist: { tarball: `${base}/r408?tgz=1` },
              },
            },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    stops.push(() => {
      void reg.stop(true);
    });

    const regUrl = `http://127.0.0.1:${reg.port}`;
    const cacheDir = join(root, "cache");
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: root,
      BUN_INSTALL_CACHE_DIR: cacheDir,
      npm_config_registry: regUrl,
    };
    const fastEnv: Record<string, string> = {
      ...env,
      BUN_CONFIG_HTTP_RETRY_BACKOFF: "0",
    };

    // 1. Yarn Berry v6 migrates and copies .yarnrc.yml catalog into workspaces.catalog.
    const berryDir = join(root, "berry");
    mkdirSync(berryDir, { recursive: true });
    writeFileSync(join(berryDir, ".npmrc"), `registry=${regUrl}\n`);
    writeFileSync(
      join(berryDir, ".yarnrc.yml"),
      'catalog:\n  dep-ok: "1.0.0"\n',
    );
    writeFileSync(
      join(berryDir, "package.json"),
      JSON.stringify({
        name: "berry-app",
        private: true,
        workspaces: [],
        dependencies: { "dep-ok": "catalog:" },
      }),
    );
    writeFileSync(
      join(berryDir, "yarn.lock"),
      '__metadata:\n  version: 6\n  cacheKey: 8\n\n"berry-app@workspace:.":\n  version: 0.0.0-use.local\n  resolution: "berry-app@workspace:."\n  dependencies:\n    dep-ok: "catalog:"\n  languageName: unknown\n  linkType: soft\n\n"dep-ok@npm:1.0.0":\n  version: 1.0.0\n  resolution: "dep-ok@npm:1.0.0"\n  checksum: abc\n  languageName: node\n  linkType: hard\n',
    );
    const berryRes = await runBun(berryDir, ["install", "--no-env-file"], env);
    expect(berryRes.code, berryRes.err).toBe(0);
    expect(berryRes.err).toContain("migrated lockfile from yarn.lock");
    expect(berryRes.err).toContain(
      "copied .yarnrc.yml catalogs to workspaces in package.json",
    );
    expect(readFileSync(join(berryDir, "bun.lock"), "utf8")).toContain(
      "dep-ok@1.0.0",
    );
    const migratedPkg = JSON.parse(
      readFileSync(join(berryDir, "package.json"), "utf8"),
    ) as { workspaces?: { catalog?: Record<string, string> } };
    expect(migratedPkg.workspaces?.catalog?.["dep-ok"]).toBe("1.0.0");

    // 1b. Yarn Berry refuses exec: protocol and unconfigured .yarnrc.yml registry.
    const berryExec = join(root, "berry-exec");
    mkdirSync(berryExec, { recursive: true });
    writeFileSync(
      join(berryExec, "package.json"),
      JSON.stringify({
        name: "berry-exec",
        private: true,
        dependencies: { x: "exec:./gen.js" },
      }),
    );
    writeFileSync(
      join(berryExec, "yarn.lock"),
      '__metadata:\n  version: 6\n\n"berry-exec@workspace:.":\n  version: 0.0.0-use.local\n  resolution: "berry-exec@workspace:."\n  dependencies:\n    x: "exec:./gen.js"\n  languageName: unknown\n  linkType: soft\n\n"x@exec:./gen.js":\n  version: 1.0.0\n  resolution: "x@exec:./gen.js"\n  languageName: node\n  linkType: hard\n',
    );
    const execRes = await runBun(
      berryExec,
      ["pm", "migrate", "--no-env-file"],
      env,
    );
    expect(execRes.code).toBe(1);
    expect(execRes.err).toContain("uses a protocol bun does not support");
    expect(execRes.err).toContain("InvalidYarnBerryLockfile");

    const berryReg = join(root, "berry-reg");
    mkdirSync(berryReg, { recursive: true });
    writeFileSync(
      join(berryReg, ".yarnrc.yml"),
      'npmRegistryServer: "https://other.invalid"\n',
    );
    writeFileSync(
      join(berryReg, "package.json"),
      JSON.stringify({
        name: "berry-reg",
        private: true,
        workspaces: [],
        dependencies: { "dep-ok": "1.0.0" },
      }),
    );
    writeFileSync(
      join(berryReg, "yarn.lock"),
      '__metadata:\n  version: 6\n\n"berry-reg@workspace:.":\n  version: 0.0.0-use.local\n  resolution: "berry-reg@workspace:."\n  dependencies:\n    dep-ok: "1.0.0"\n  languageName: unknown\n  linkType: soft\n\n"dep-ok@npm:1.0.0":\n  version: 1.0.0\n  resolution: "dep-ok@npm:1.0.0"\n  languageName: node\n  linkType: hard\n',
    );
    const regRefusal = await runBun(
      berryReg,
      ["pm", "migrate", "--no-env-file"],
      env,
    );
    expect(regRefusal.code).toBe(1);
    expect(regRefusal.err).toContain(
      "add the registry to bunfig.toml or .npmrc",
    );
    expect(regRefusal.err).toContain("InvalidYarnBerryLockfile");

    // 2. bun publish --recursive --filter skips private and publishes in dependency order.
    const mono = join(root, "mono");
    for (const sub of ["core", "lib", "app", "docs"]) {
      mkdirSync(join(mono, `packages/${sub}`), { recursive: true });
    }
    writeFileSync(
      join(mono, ".npmrc"),
      `registry=${regUrl}\n//127.0.0.1:${reg.port}/:_authToken=tok\n`,
    );
    writeFileSync(
      join(mono, "package.json"),
      JSON.stringify({
        name: "mono",
        private: true,
        workspaces: ["packages/*"],
      }),
    );
    writeFileSync(
      join(mono, "packages/core/package.json"),
      JSON.stringify({ name: "@acme/core", version: "1.0.0" }),
    );
    writeFileSync(
      join(mono, "packages/lib/package.json"),
      JSON.stringify({ name: "@acme/lib", version: "1.0.0" }),
    );
    writeFileSync(
      join(mono, "packages/app/package.json"),
      JSON.stringify({
        name: "@acme/app",
        version: "1.0.0",
        dependencies: { "@acme/lib": "workspace:*" },
      }),
    );
    writeFileSync(
      join(mono, "packages/docs/package.json"),
      JSON.stringify({ name: "@acme/docs", version: "1.0.0", private: true }),
    );
    const pubRes = await runBun(
      mono,
      ["publish", "--recursive", "--filter", "@acme/*", "--no-env-file"],
      fastEnv,
    );
    expect(pubRes.code, pubRes.err).toBe(0);
    expect(published).toEqual(["@acme/core", "@acme/lib", "@acme/app"]);
    expect(pubRes.out).toContain("skipped @acme/docs: private");

    // 3. Deprecated versions: range and bare add avoid deprecated; explicit pin warns.
    const deprRange = join(root, "depr-range");
    mkdirSync(deprRange, { recursive: true });
    writeFileSync(
      join(deprRange, "package.json"),
      JSON.stringify({
        name: "depr-range",
        private: true,
        dependencies: { "depr-pkg": "^1.0.0" },
      }),
    );
    expect((await runBun(deprRange, ["install"], fastEnv)).code).toBe(0);
    expect(
      (
        JSON.parse(
          readFileSync(
            join(deprRange, "node_modules/depr-pkg/package.json"),
            "utf8",
          ),
        ) as { version: string }
      ).version,
    ).toBe("1.0.0");

    const deprAdd = join(root, "depr-add");
    mkdirSync(deprAdd, { recursive: true });
    writeFileSync(
      join(deprAdd, "package.json"),
      JSON.stringify({ name: "depr-add", private: true }),
    );
    expect((await runBun(deprAdd, ["add", "depr-pkg"], fastEnv)).code).toBe(0);
    expect(
      (
        JSON.parse(
          readFileSync(
            join(deprAdd, "node_modules/depr-pkg/package.json"),
            "utf8",
          ),
        ) as { version: string }
      ).version,
    ).toBe("1.0.0");

    const deprPin = join(root, "depr-pin");
    mkdirSync(deprPin, { recursive: true });
    writeFileSync(
      join(deprPin, "package.json"),
      JSON.stringify({ name: "depr-pin", private: true }),
    );
    const pinRes = await runBun(deprPin, ["add", "depr-pkg@2.0.0"], fastEnv);
    expect(pinRes.code, pinRes.err).toBe(0);
    expect(pinRes.err).toContain(
      "warn: deprecated depr-pkg@2.0.0: latest deprecated",
    );

    // 4. Isolated peer resolution keeps expr-peer@4.1.0 for needs-v4 beside uses-v5.
    const peersDir = join(root, "peers");
    mkdirSync(peersDir, { recursive: true });
    writeFileSync(
      join(peersDir, "package.json"),
      JSON.stringify({
        name: "peers",
        private: true,
        dependencies: { "uses-v5": "1.0.0", "needs-v4": "1.0.0" },
      }),
    );
    const peerRes = await runBun(
      peersDir,
      ["install", "--linker=isolated"],
      fastEnv,
    );
    expect(peerRes.code, peerRes.err).toBe(0);
    const peerLock = readFileSync(join(peersDir, "bun.lock"), "utf8");
    expect(peerLock).toContain("expr-peer@4.1.0");
    expect(peerLock).toContain("expr-peer@5.0.0");

    // 5. Default retry honors Retry-After: 1; BACKOFF=0 bypasses it; 408 retries.
    const retryDefault = join(root, "retry-default");
    mkdirSync(retryDefault, { recursive: true });
    writeFileSync(
      join(retryDefault, "package.json"),
      JSON.stringify({
        name: "retry-default",
        private: true,
        dependencies: { "r429-default": "1.0.0" },
      }),
    );
    const t0 = performance.now();
    const rDefault = await runBun(retryDefault, ["install"], env);
    const defaultMs = performance.now() - t0;
    expect(rDefault.code, rDefault.err).toBe(0);
    expect(hit429Default).toBe(2);
    expect(defaultMs).toBeGreaterThanOrEqual(900);
    expect(rDefault.err).toContain(
      "warn: registry asked to wait 1s before retrying",
    );

    const retryZero = join(root, "retry-zero");
    mkdirSync(retryZero, { recursive: true });
    writeFileSync(
      join(retryZero, "package.json"),
      JSON.stringify({
        name: "retry-zero",
        private: true,
        dependencies: { "r429-zero": "1.0.0", r408: "1.0.0" },
      }),
    );
    const z0 = performance.now();
    const rZero = await runBun(retryZero, ["install"], fastEnv);
    const zeroMs = performance.now() - z0;
    expect(rZero.code, rZero.err).toBe(0);
    expect(hit429Zero).toBe(2);
    expect(hit408).toBe(2);
    expect(zeroMs).toBeLessThan(800);
  }, 20_000);

  test("deeper 1.4.4 PM contracts: publish %2f skip-existing, app-wins peer warning, transitive deprecation, frozen spec diff, Retry-After fallback, and --dry-run", async () => {
    const root = mkScratch("bun-pm-v144-deep-");
    const coreTgz = await makeTgz({ name: "@acme/core", version: "1.0.0" });
    const peer410 = await makeTgz({ name: "expr-peer", version: "4.1.0" });
    const peer500 = await makeTgz({ name: "expr-peer", version: "5.0.0" });
    const needsV4 = await makeTgz({
      name: "needs-v4",
      version: "1.0.0",
      peerDependencies: { "expr-peer": "^4.0.0" },
    });
    const transDepr = await makeTgz({
      name: "trans-depr",
      version: "1.0.0",
      dependencies: { "old-leaf": "1.0.0" },
    });
    const oldLeaf = await makeTgz({ name: "old-leaf", version: "1.0.0" });
    const postinstallTgz = await makeTgz({
      name: "pi-pkg",
      version: "1.0.0",
      scripts: { postinstall: "echo ran > ran-marker" },
    });
    const preTgz = await makeTgz({ name: "pre-pkg", version: "1.0.0-a.1" });

    const published: string[] = [];
    const seenGets: string[] = [];
    let bogusHits = 0;
    const boTimes: number[] = [];

    const reg: Bun.Server<undefined> = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req): Response {
        const u = new URL(req.url);
        const base = `http://127.0.0.1:${reg.port}`;
        if (req.method === "PUT") {
          published.push(decodeURIComponent(u.pathname.slice(1)));
          return Response.json({ ok: true });
        }
        seenGets.push(u.pathname);
        if (u.pathname === "/@acme%2fcore") {
          return Response.json({
            name: "@acme/core",
            "dist-tags": { latest: "1.0.0" },
            versions: {
              "1.0.0": {
                name: "@acme/core",
                version: "1.0.0",
                dist: { tarball: `${base}/core.tgz` },
              },
            },
          });
        }
        if (u.pathname === "/core.tgz") {
          return new Response(new Uint8Array(coreTgz));
        }
        if (u.pathname === "/pi-pkg") {
          if (u.searchParams.get("tgz")) {
            return new Response(new Uint8Array(postinstallTgz));
          }
          return Response.json({
            name: "pi-pkg",
            "dist-tags": { latest: "1.0.0" },
            versions: {
              "1.0.0": {
                name: "pi-pkg",
                version: "1.0.0",
                scripts: { postinstall: "echo ran > ran-marker" },
                dist: { tarball: `${base}/pi-pkg?tgz=1` },
              },
            },
          });
        }
        if (u.pathname === "/missing-latest") {
          if (u.searchParams.get("tgz")) {
            return new Response(new Uint8Array(oldLeaf));
          }
          return Response.json({
            name: "missing-latest",
            "dist-tags": { latest: "9.9.9" },
            versions: {
              "1.0.0": {
                name: "missing-latest",
                version: "1.0.0",
                dist: { tarball: `${base}/missing-latest?tgz=1` },
              },
            },
          });
        }
        if (u.pathname === "/pre-pkg") {
          if (u.searchParams.get("tgz")) {
            return new Response(new Uint8Array(preTgz));
          }
          return Response.json({
            name: "pre-pkg",
            "dist-tags": { latest: "1.0.0-a.1" },
            versions: {
              "1.0.0-a.1": {
                name: "pre-pkg",
                version: "1.0.0-a.1",
                dist: { tarball: `${base}/pre-pkg?tgz=1` },
              },
            },
          });
        }
        if (u.pathname === "/expr-peer") {
          const v = u.searchParams.get("v");
          if (v === "4.1.0") return new Response(new Uint8Array(peer410));
          if (v === "5.0.0") return new Response(new Uint8Array(peer500));
          return Response.json({
            name: "expr-peer",
            "dist-tags": { latest: "5.0.0" },
            versions: {
              "4.1.0": {
                name: "expr-peer",
                version: "4.1.0",
                dist: { tarball: `${base}/expr-peer?v=4.1.0` },
              },
              "5.0.0": {
                name: "expr-peer",
                version: "5.0.0",
                dist: { tarball: `${base}/expr-peer?v=5.0.0` },
              },
            },
          });
        }
        if (u.pathname === "/needs-v4") {
          if (u.searchParams.get("tgz")) {
            return new Response(new Uint8Array(needsV4));
          }
          return Response.json({
            name: "needs-v4",
            "dist-tags": { latest: "1.0.0" },
            versions: {
              "1.0.0": {
                name: "needs-v4",
                version: "1.0.0",
                peerDependencies: { "expr-peer": "^4.0.0" },
                dist: { tarball: `${base}/needs-v4?tgz=1` },
              },
            },
          });
        }
        if (u.pathname === "/trans-depr") {
          if (u.searchParams.get("tgz")) {
            return new Response(new Uint8Array(transDepr));
          }
          return Response.json({
            name: "trans-depr",
            "dist-tags": { latest: "1.0.0" },
            versions: {
              "1.0.0": {
                name: "trans-depr",
                version: "1.0.0",
                dependencies: { "old-leaf": "1.0.0" },
                dist: { tarball: `${base}/trans-depr?tgz=1` },
              },
            },
          });
        }
        if (u.pathname === "/old-leaf") {
          if (u.searchParams.get("tgz")) {
            return new Response(new Uint8Array(oldLeaf));
          }
          return Response.json({
            name: "old-leaf",
            "dist-tags": { latest: "1.0.0" },
            versions: {
              "1.0.0": {
                name: "old-leaf",
                version: "1.0.0",
                deprecated: "leaf retired",
                dist: { tarball: `${base}/old-leaf?tgz=1` },
              },
            },
          });
        }
        if (u.pathname === "/bogus-ra") {
          if (u.searchParams.get("tgz")) {
            return new Response(new Uint8Array(oldLeaf));
          }
          bogusHits += 1;
          if (bogusHits === 1) {
            return new Response("wait", {
              status: 429,
              headers: { "Retry-After": "not-a-date" },
            });
          }
          return Response.json({
            name: "bogus-ra",
            "dist-tags": { latest: "1.0.0" },
            versions: {
              "1.0.0": {
                name: "bogus-ra",
                version: "1.0.0",
                dist: { tarball: `${base}/bogus-ra?tgz=1` },
              },
            },
          });
        }
        if (u.pathname === "/bo-100") {
          if (u.searchParams.get("tgz")) {
            return new Response(new Uint8Array(oldLeaf));
          }
          boTimes.push(performance.now());
          if (boTimes.length === 1) {
            return new Response("err", { status: 503 });
          }
          return Response.json({
            name: "bo-100",
            "dist-tags": { latest: "1.0.0" },
            versions: {
              "1.0.0": {
                name: "bo-100",
                version: "1.0.0",
                dist: { tarball: `${base}/bo-100?tgz=1` },
              },
            },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    stops.push(() => {
      void reg.stop(true);
    });

    const regUrl = `http://127.0.0.1:${reg.port}`;
    const cacheDir = join(root, "cache");
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: root,
      BUN_INSTALL_CACHE_DIR: cacheDir,
      npm_config_registry: regUrl,
      BUN_CONFIG_HTTP_RETRY_BACKOFF: "0",
    };

    // publish --recursive checks lowercase %2f and skips already-published versions.
    const mono = join(root, "mono");
    for (const sub of ["core", "lib"]) {
      mkdirSync(join(mono, `packages/${sub}`), { recursive: true });
    }
    writeFileSync(
      join(mono, ".npmrc"),
      `registry=${regUrl}\n//127.0.0.1:${reg.port}/:_authToken=tok\n`,
    );
    writeFileSync(
      join(mono, "package.json"),
      JSON.stringify({
        name: "mono",
        private: true,
        workspaces: ["packages/*"],
      }),
    );
    writeFileSync(
      join(mono, "packages/core/package.json"),
      JSON.stringify({ name: "@acme/core", version: "1.0.0" }),
    );
    writeFileSync(
      join(mono, "packages/lib/package.json"),
      JSON.stringify({ name: "@acme/lib", version: "1.0.0" }),
    );
    const pub = await runBun(
      mono,
      ["publish", "--recursive", "--quiet", "--no-env-file"],
      env,
    );
    expect(pub.code, pub.err).toBe(0);
    expect(seenGets).toContain("/@acme%2fcore");
    expect(pub.out).toContain(
      "skipped @acme/core@1.0.0: already on the registry",
    );
    expect(published).toEqual(["@acme/lib"]);

    // App-declared peer wins and --verbose prints incorrect peer dependency warning.
    const peerApp = join(root, "peer-app");
    mkdirSync(peerApp, { recursive: true });
    writeFileSync(
      join(peerApp, "package.json"),
      JSON.stringify({
        name: "peer-app",
        private: true,
        dependencies: { "expr-peer": "5.0.0", "needs-v4": "1.0.0" },
      }),
    );
    const peerRes = await runBun(
      peerApp,
      ["install", "--verbose", "--no-env-file"],
      env,
    );
    expect(peerRes.code, peerRes.err).toBe(0);
    expect(peerRes.err).toContain(
      'warn: incorrect peer dependency "expr-peer@5.0.0": "needs-v4@1.0.0" requires "expr-peer@^4.0.0"',
    );

    // Transitive deprecation is silent by default and printed under --verbose.
    const tdQuiet = join(root, "td-quiet");
    mkdirSync(tdQuiet, { recursive: true });
    writeFileSync(
      join(tdQuiet, "package.json"),
      JSON.stringify({
        name: "td-quiet",
        private: true,
        dependencies: { "trans-depr": "1.0.0" },
      }),
    );
    const qRes = await runBun(tdQuiet, ["install", "--no-env-file"], env);
    expect(qRes.code, qRes.err).toBe(0);
    expect(qRes.err).not.toContain("leaf retired");

    const tdVerbose = join(root, "td-verbose");
    mkdirSync(tdVerbose, { recursive: true });
    writeFileSync(
      join(tdVerbose, "package.json"),
      JSON.stringify({
        name: "td-verbose",
        private: true,
        dependencies: { "trans-depr": "1.0.0" },
      }),
    );
    const vRes = await runBun(
      tdVerbose,
      ["install", "--verbose", "--no-env-file"],
      env,
    );
    expect(vRes.code, vRes.err).toBe(0);
    expect(vRes.err).toContain("leaf retired");

    // --frozen-lockfile names changed dependency spec.
    const fl = join(root, "fl");
    mkdirSync(fl, { recursive: true });
    writeFileSync(
      join(fl, "package.json"),
      JSON.stringify({
        name: "fl",
        private: true,
        dependencies: { "expr-peer": "^4.0.0" },
      }),
    );
    expect((await runBun(fl, ["install", "--no-env-file"], env)).code).toBe(0);
    writeFileSync(
      join(fl, "package.json"),
      JSON.stringify({
        name: "fl",
        private: true,
        dependencies: { "expr-peer": "^5.0.0" },
      }),
    );
    const flRes = await runBun(
      fl,
      ["install", "--frozen-lockfile", "--no-env-file"],
      env,
    );
    expect(flRes.code).toBe(1);
    expect(flRes.err).toContain("expr-peer changed from ^4.0.0 to ^5.0.0");

    // Bogus Retry-After falls back cleanly; BUN_CONFIG_HTTP_RETRY_BACKOFF=100 delays >= 75ms.
    const retryEnv: Record<string, string> = {
      ...env,
      BUN_CONFIG_HTTP_RETRY_BACKOFF: "100",
    };
    const br = join(root, "br");
    mkdirSync(br, { recursive: true });
    writeFileSync(
      join(br, "package.json"),
      JSON.stringify({
        name: "br",
        private: true,
        dependencies: { "bogus-ra": "1.0.0" },
      }),
    );
    const brRes = await runBun(br, ["install", "--no-env-file"], retryEnv);
    expect(brRes.code, brRes.err).toBe(0);
    expect(bogusHits).toBe(2);

    const bo = join(root, "bo");
    mkdirSync(bo, { recursive: true });
    writeFileSync(
      join(bo, "package.json"),
      JSON.stringify({
        name: "bo",
        private: true,
        dependencies: { "bo-100": "1.0.0" },
      }),
    );
    const boRes = await runBun(bo, ["install", "--no-env-file"], retryEnv);
    expect(boRes.code, boRes.err).toBe(0);
    expect(boTimes.length).toBeGreaterThanOrEqual(2);
    expect(boTimes[1]! - boTimes[0]!).toBeGreaterThanOrEqual(75);

    // --dry-run on link, unlink, and pm cache rm preserves cache directory.
    const dr = join(root, "dr");
    mkdirSync(dr, { recursive: true });
    writeFileSync(
      join(dr, "package.json"),
      JSON.stringify({ name: "dr-link", version: "1.0.0" }),
    );
    const linkDr = await runBun(
      dr,
      ["link", "--dry-run", "--no-env-file"],
      env,
    );
    expect(linkDr.code, linkDr.err).toBe(0);
    expect(linkDr.out).toContain('dry run: would link "dr-link"');
    expect(
      (await runBun(dr, ["unlink", "--dry-run", "--no-env-file"], env)).code,
    ).toBe(0);
    const rmDr = await runBun(
      dr,
      ["pm", "cache", "rm", "--dry-run", "--no-env-file"],
      env,
    );
    expect(rmDr.code, rmDr.err).toBe(0);
    expect(existsSync(cacheDir)).toBe(true);

    // Documented npm-pick-manifest diffs: missing latest falls back to 1.0.0; ^1.0.0-a.0 matches 1.0.0-a.1.
    const pickDir = join(root, "pick");
    mkdirSync(pickDir, { recursive: true });
    writeFileSync(
      join(pickDir, "package.json"),
      JSON.stringify({
        name: "pick",
        private: true,
        dependencies: { "missing-latest": "latest", "pre-pkg": "^1.0.0-a.0" },
      }),
    );
    expect(
      (await runBun(pickDir, ["install", "--no-env-file"], env)).code,
    ).toBe(0);
    expect(
      (
        JSON.parse(
          readFileSync(
            join(pickDir, "node_modules/missing-latest/package.json"),
            "utf8",
          ),
        ) as { version: string }
      ).version,
    ).toBe("1.0.0");
    expect(
      (
        JSON.parse(
          readFileSync(
            join(pickDir, "node_modules/pre-pkg/package.json"),
            "utf8",
          ),
        ) as { version: string }
      ).version,
    ).toBe("1.0.0-a.1");

    // bun pm migrate --dry-run does not create bun.lock.
    const mgDir = join(root, "mg-dry");
    mkdirSync(mgDir, { recursive: true });
    writeFileSync(
      join(mgDir, "package.json"),
      JSON.stringify({
        name: "mg-dry",
        private: true,
        dependencies: { "missing-latest": "1.0.0" },
      }),
    );
    writeFileSync(
      join(mgDir, "npm-shrinkwrap.json"),
      JSON.stringify({
        name: "mg-dry",
        lockfileVersion: 3,
        packages: {
          "": { name: "mg-dry", dependencies: { "missing-latest": "1.0.0" } },
          "node_modules/missing-latest": {
            version: "1.0.0",
            resolved: `${regUrl}/missing-latest?tgz=1`,
          },
        },
      }),
    );
    const mgDry = await runBun(
      mgDir,
      ["pm", "migrate", "--dry-run", "--no-env-file"],
      env,
    );
    expect(mgDry.code, mgDry.err).toBe(0);
    expect(mgDry.out).toContain("dry run: would write bun.lock");
    expect(existsSync(join(mgDir, "bun.lock"))).toBe(false);

    // bun pm trust --dry-run does not write trustedDependencies or run postinstall.
    const trDir = join(root, "tr-dry");
    mkdirSync(trDir, { recursive: true });
    writeFileSync(
      join(trDir, "package.json"),
      JSON.stringify({
        name: "tr-dry",
        private: true,
        dependencies: { "pi-pkg": "1.0.0" },
      }),
    );
    expect((await runBun(trDir, ["install", "--no-env-file"], env)).code).toBe(
      0,
    );
    const beforeTrustPkg = readFileSync(join(trDir, "package.json"), "utf8");
    const trDry = await runBun(
      trDir,
      ["pm", "trust", "pi-pkg", "--dry-run", "--no-env-file"],
      env,
    );
    expect(trDry.code, trDry.err).toBe(0);
    expect(readFileSync(join(trDir, "package.json"), "utf8")).toBe(
      beforeTrustPkg,
    );
    expect(existsSync(join(trDir, "node_modules/pi-pkg/ran-marker"))).toBe(
      false,
    );
  }, 20_000);
});
