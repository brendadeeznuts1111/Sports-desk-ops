import { afterEach, describe, expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const PACKAGE_DIR = join(ROOT, "packages", "contracts");
const EXCLUDED = /(^|[/\\])(dist|node_modules)([/\\]|$)/;

const temps: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "contracts-pack-"));
  temps.push(dir);
  return dir;
}

/**
 * Packs a clean copy of packages/contracts with an environment isolated from
 * the host's global Bun config. A global `~/.bunfig.toml` (or
 * `$XDG_CONFIG_HOME/.bunfig.toml`) with `[install] ignoreScripts = true`
 * would otherwise make `bun pm pack` skip `prepack` and fail this test for a
 * host-config reason instead of a package bug (#525).
 */
class ContractsPackFixture {
  /** Env vars that can carry a host-level ignore-scripts setting into pack. */
  static readonly SCRIPT_OVERRIDES = [
    "BUN_CONFIG_IGNORE_SCRIPTS",
    "npm_config_ignore_scripts",
    "NPM_CONFIG_IGNORE_SCRIPTS",
  ] as const;

  /** Copy `base`, point HOME/XDG_CONFIG_HOME at `home`, drop script overrides. */
  static isolatedEnv(
    home: string,
    base: Record<string, string | undefined> = process.env,
  ): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(base)) {
      if (value !== undefined) env[key] = value;
    }
    for (const key of ContractsPackFixture.SCRIPT_OVERRIDES) delete env[key];
    env.HOME = home;
    env.XDG_CONFIG_HOME = home;
    return env;
  }

  /** Copy the package into `temp`, pack it there, and return tarball entries. */
  static async pack(
    temp: string,
    base: Record<string, string | undefined> = process.env,
  ): Promise<string> {
    const copy = join(temp, "contracts");
    await cp(PACKAGE_DIR, copy, {
      recursive: true,
      filter: (source) => !EXCLUDED.test(source),
    });

    // The copied package declares `catalog:` devDependencies; give the temp
    // workspace the same root catalog so `bun run build` resolves them.
    const rootPackage = (await Bun.file(join(ROOT, "package.json")).json()) as {
      catalog?: Record<string, string>;
    };
    await writeFile(
      join(temp, "package.json"),
      JSON.stringify({
        name: "contracts-pack-fixture",
        private: true,
        workspaces: ["contracts"],
        catalog: rootPackage.catalog ?? {},
      }),
    );

    const home = join(temp, "home");
    await mkdir(home);
    const pack = Bun.spawnSync(
      [process.execPath, "pm", "pack", "--destination", temp, "--quiet"],
      {
        cwd: copy,
        env: ContractsPackFixture.isolatedEnv(home, base),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    if (pack.exitCode !== 0) {
      throw new Error(
        "bun pm pack failed: " + (await new Response(pack.stderr).text()),
      );
    }
    // Fail with the real cause when the lifecycle was skipped, rather than a
    // generic missing-entry diff on the tarball listing.
    if (!(await Bun.file(join(copy, "dist", "index.js")).exists())) {
      throw new Error("prepack did not run: dist/index.js missing after pack");
    }

    const tarball = (await readdir(temp)).find((name) => name.endsWith(".tgz"));
    if (tarball === undefined) throw new Error("bun pm pack wrote no .tgz");
    const listing = Bun.spawnSync(["tar", "-tzf", join(temp, tarball)], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (listing.exitCode !== 0) {
      throw new Error(
        "tar -tzf failed: " + (await new Response(listing.stderr).text()),
      );
    }
    return new Response(listing.stdout).text();
  }
}

afterEach(async () => {
  await Promise.all(
    temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("contracts pack shape", () => {
  test("prepack builds a dist/ into a clean package copy before packing", async () => {
    const entries = await ContractsPackFixture.pack(await makeTempDir());
    expect(entries).toContain("package/dist/index.js");
    expect(entries).toContain("package/src/index.ts");
    expect(entries).toContain("package/package.json");
  }, 20_000);

  test("a host-global ignoreScripts bunfig does not skip prepack", async () => {
    const hostHome = await makeTempDir();
    const poisoned = "[install]\nignoreScripts = true\n";
    await writeFile(join(hostHome, ".bunfig.toml"), poisoned);
    const entries = await ContractsPackFixture.pack(await makeTempDir(), {
      ...process.env,
      HOME: hostHome,
      XDG_CONFIG_HOME: hostHome,
      BUN_CONFIG_IGNORE_SCRIPTS: "1",
      npm_config_ignore_scripts: "true",
    });
    expect(entries).toContain("package/dist/index.js");
  }, 20_000);

  test("isolatedEnv points config homes at the fixture and drops overrides", () => {
    const env = ContractsPackFixture.isolatedEnv("/fixture/home", {
      HOME: "/host",
      XDG_CONFIG_HOME: "/host/.config",
      BUN_CONFIG_IGNORE_SCRIPTS: "1",
      npm_config_ignore_scripts: "true",
      NPM_CONFIG_IGNORE_SCRIPTS: "true",
      PATH: "/usr/bin",
      UNSET: undefined,
    });
    expect(env).toEqual({
      HOME: "/fixture/home",
      XDG_CONFIG_HOME: "/fixture/home",
      PATH: "/usr/bin",
    });
  });

  test("project bunfig does not suppress pack lifecycle", async () => {
    const text = await Bun.file(join(ROOT, "bunfig.toml")).text();
    expect(text).not.toMatch(/^\s*ignoreScripts\s*=\s*true\s*$/m);
  });
});
