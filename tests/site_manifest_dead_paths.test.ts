/**
 * Zero dead paths in the repo's site and route manifests.
 *
 * Each manifest names paths something else must serve or ship; these tests resolve every one:
 *
 * - the docs portal (`scripts/stage_dist.ts` `ROOT_DOCS_FILES` + `docs/assets/*`, deployed to
 *   Pages): every staged source exists, and every relative `href`/`src` in its pages resolves to a
 *   staged file;
 * - `docs/graph.js` and `static/*.html`: every root-relative URL they request is a daemon route
 *   (`DAEMON_ROUTES`, which tests/daemon_routes.test.ts pins to the handler);
 * - `packages/ui` `DESK_API_ROUTES` / `DESK_API_EXTRA_ROUTES` (`dashboard.toml [api]`): every path
 *   is served by the dev:api router or the daemon;
 * - every dashboard tab has its top-level mount in `scripts/dev_dashboard.ts` `uiRoutes`;
 * - every `bin` / `main` / file argument in workspace `package.json` manifests exists;
 * - every RSS/XML golden fixture parses with `Bun.XML.parse` and has its pinned siblings.
 */
import { describe, expect, test } from "bun:test";
import { Glob } from "bun";
import { existsSync } from "node:fs";
import { dirname, join, posix } from "node:path";

import { DAEMON_PATHS, DAEMON_PREFIX_PATHS } from "../lib/daemon_routes.ts";
import { createDashboardApi } from "../packages/api/src/router.ts";
import {
  DESK_API_EXTRA_ROUTES,
  DESK_API_ROUTES,
} from "../packages/ui/src/api_routes.ts";
import { TAB_IDS } from "../packages/ui/src/tab_routes.ts";
import { ROOT_DOCS_FILES } from "../scripts/stage_dist.ts";

const ROOT = join(import.meta.dir, "..");
const read = (rel: string) => Bun.file(join(ROOT, rel)).text();
const scan = (pattern: string, cwd = ROOT, onlyFiles = true) =>
  [...new Glob(pattern).scanSync({ cwd, onlyFiles })].sort();

const EXTERNAL = /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i;
const daemonPaths = new Set(DAEMON_PATHS);
const isDaemonPath = (path: string) =>
  daemonPaths.has(path) ||
  DAEMON_PREFIX_PATHS.some((prefix) => path.startsWith(prefix.slice(0, -1)));

/** `href`/`src` attribute values, minus query and fragment. */
function attributeRefs(markup: string): string[] {
  const refs = new Set<string>();
  for (const match of markup.matchAll(/\b(?:href|src)\s*=\s*(["'])(.*?)\1/g)) {
    const value = (match[2] ?? "").split(/[?#]/)[0] ?? "";
    if (value !== "" && !EXTERNAL.test(value) && !value.includes("${")) {
      refs.add(value);
    }
  }
  return [...refs].sort();
}

/** Root-relative URLs passed to `fetch`/`EventSource`/`WebSocket`, minus query. */
function requestedRootPaths(source: string): string[] {
  const paths = new Set<string>();
  for (const match of source.matchAll(
    /\b(?:fetch|EventSource|WebSocket)\(\s*["'`](\/[^"'`?#$\s]*)/g,
  )) {
    paths.add(match[1]!);
  }
  return [...paths].sort();
}

describe("docs portal (Pages) staging manifest", () => {
  const staged = new Set<string>([
    ...ROOT_DOCS_FILES,
    ...scan("*", join(ROOT, "docs/assets")).map((name) => `assets/${name}`),
  ]);

  test("every staged root file exists", () => {
    expect(
      ROOT_DOCS_FILES.filter((f) => !existsSync(join(ROOT, "docs", f))),
    ).toEqual([]);
  });

  test.each(["index.html", "graph.html"])(
    "docs/%s links only to staged files",
    async (page) => {
      const dead = attributeRefs(await read(`docs/${page}`))
        .map((ref) => posix.normalize(ref.replace(/^\//, "")))
        .filter((ref) => !staged.has(ref));
      expect(dead).toEqual([]);
    },
  );

  test("docs/graph.js requests only daemon routes", async () => {
    const paths = requestedRootPaths(await read("docs/graph.js"));
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.filter((path) => !isDaemonPath(path))).toEqual([]);
  });
});

describe("daemon static pages", () => {
  const pages = scan("static/*.html");

  test("static pages exist", () => {
    expect(pages.length).toBeGreaterThan(0);
  });

  test.each(pages)("%s links and requests only daemon routes", async (page) => {
    const markup = await read(page);
    const rootRefs = [
      ...attributeRefs(markup).filter((ref) => ref.startsWith("/")),
      ...requestedRootPaths(markup),
    ];
    expect(
      [...new Set(rootRefs)].filter((path) => !isDaemonPath(path)),
    ).toEqual([]);
  });
});

describe("dashboard route manifests", () => {
  const apiPaths = new Set(
    Object.keys(
      createDashboardApi(
        {} as unknown as Parameters<typeof createDashboardApi>[0],
      ).routes,
    ),
  );

  test("every DESK_API route is served by the dev:api router or the daemon", () => {
    const routes = { ...DESK_API_ROUTES, ...DESK_API_EXTRA_ROUTES };
    const dead = Object.entries(routes)
      .filter(([, path]) => !apiPaths.has(path) && !isDaemonPath(path))
      .map(([name, path]) => `${name} → ${path}`);
    expect(dead).toEqual([]);
  });

  test("every dashboard tab has its top-level dev:api mount", async () => {
    const source = await read("scripts/dev_dashboard.ts");
    const block = /const uiRoutes = \{([\s\S]*?)\n\s*\};/.exec(source)?.[1];
    expect(block).toBeDefined();
    const mounts = new Set(
      [...(block ?? "").matchAll(/^\s*"(\/[^"]*)":/gm)].map((m) => m[1]),
    );
    expect(mounts.has("/app")).toBe(true);
    expect(mounts.has("/app/*")).toBe(true);
    expect(TAB_IDS.filter((tab) => !mounts.has(`/${tab}`))).toEqual([]);
  });
});

describe("package.json manifests", () => {
  /** Files a script writes or reads from stdin rather than expects on disk. */
  const GENERATED_OR_VIRTUAL = new Set([
    ".bun-test-timings.json", // written by `bun test --timings`
    "types.ts", // `--stdin-filepath` label, not a file
  ]);
  const manifests = ["package.json", ...scan("packages/*/package.json")];

  test.each(manifests)(
    "%s names no missing bin, main or script file",
    async (rel) => {
      const pkg = (await Bun.file(join(ROOT, rel)).json()) as {
        bin?: string | Record<string, string>;
        main?: string;
        scripts?: Record<string, string>;
      };
      const base = join(ROOT, dirname(rel));
      const missing: string[] = [];
      const bins =
        typeof pkg.bin === "string" ? { bin: pkg.bin } : (pkg.bin ?? {});
      for (const [name, path] of Object.entries(bins)) {
        if (!existsSync(join(base, path)))
          missing.push(`bin ${name} → ${path}`);
      }
      // `main` may point at build output (`dist/`), which the build step produces.
      if (pkg.main !== undefined && !pkg.main.includes("dist/")) {
        if (!existsSync(join(base, pkg.main)))
          missing.push(`main → ${pkg.main}`);
      }
      for (const [name, command] of Object.entries(pkg.scripts ?? {})) {
        const cwdArg = /--cwd[ =](\S+)/.exec(command)?.[1];
        const cwd = cwdArg === undefined ? base : join(base, cwdArg);
        for (const match of command.matchAll(
          /(?:^|[\s=])((?:\.{1,2}\/)?(?:[\w.@-]+\/)*[\w.@-]+\.(?:ts|tsx|mts|mjs|js|sh|toml))(?=$|[\s;&|)])/g,
        )) {
          const file = match[1]!;
          if (GENERATED_OR_VIRTUAL.has(file) || /(?:^|\/)dist\//.test(file))
            continue;
          if (!existsSync(join(cwd, file)) && !existsSync(join(base, file))) {
            missing.push(`script ${name} → ${file}`);
          }
        }
      }
      expect(missing).toEqual([]);
    },
  );
});

describe("RSS/XML golden fixtures", () => {
  const dir = join(ROOT, "tests/fixtures/bun-xml-golden-ast");
  const feeds = scan("*.xml", dir);

  test("fixtures exist", () => {
    expect(feeds.length).toBeGreaterThan(0);
  });

  test.each(feeds)(
    "%s parses with Bun.XML.parse and has its pins",
    async (name) => {
      const stem = name.replace(/\.xml$/, "");
      const bytes = await Bun.file(join(dir, name)).bytes();
      expect(() => Bun.XML.parse(bytes)).not.toThrow();
      expect(existsSync(join(dir, `${stem}.golden.ast.json5`))).toBe(true);
      expect(existsSync(join(dir, `${stem}.golden.sha256`))).toBe(true);
    },
  );

  test("no pin is orphaned from its feed", () => {
    const stems = new Set(feeds.map((name) => name.replace(/\.xml$/, "")));
    const orphans = scan("*.golden.*", dir).filter(
      (name) => !stems.has(name.replace(/\.golden\..*$/, "")),
    );
    expect(orphans).toEqual([]);
  });
});
