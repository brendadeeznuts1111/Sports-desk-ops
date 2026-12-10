import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  extractExternalAssets,
  normalizeAssetUrl,
} from "../lib/f402_cdn_assets.ts";
import {
  appGraphCoverage,
  appModuleCoverage,
  appModuleUrl,
  discoverAppModuleGraph,
  extractAmdModuleIds,
  extractRequirePaths,
  formatDriftedBundlesSummaryTable,
  loadCdnManifest,
  parseCdnManifest,
  pinnedAssetFetchUrl,
  requireAliasUrl,
  sha256Hex,
  sriFor,
} from "../lib/f402_cdn_pin.ts";
import type {
  CdnAssetPin,
  CdnManifest,
  DriftedBundleRow,
} from "../lib/f402_cdn_pin.ts";
import { PINNED_MANAGER_BUST } from "../lib/f402_hierarchy_config.ts";
import { applySriToHtml, findSriIssues } from "../lib/f402_sri.ts";

const ROOT = join(import.meta.dir, "..");
const EMPTY_SRI =
  "sha384-OLBgp1GsljhM2TJ+sbHjaiH9txEUvgdDTAzHv2P24donTt6/529l+9Ua0vFImLlb";

function pin(overrides: Partial<CdnAssetPin> = {}): CdnAssetPin {
  return {
    sha256: "0".repeat(64),
    sri: EMPTY_SRI,
    sriEnforceable: true,
    bytes: 0,
    role: "portal-js",
    source: "document",
    sameOrigin: false,
    externalReferences: [],
    etag: null,
    lastModified: null,
    fetchedAt: "2026-11-03T00:00:00.000Z",
    ...overrides,
  };
}

function manifest(assets: Record<string, CdnAssetPin>): CdnManifest {
  return {
    schemaVersion: 1,
    host: "www.fantasy402.com",
    documentUrl: "https://www.fantasy402.com/manager.html",
    pinnedAt: "2026-11-03T00:00:00.000Z",
    vendorVersion: "1.0.280",
    assets,
  };
}

describe("sriFor", () => {
  test("matches the published sha384 of an empty response", async () => {
    expect(await sriFor(new Uint8Array(0))).toBe(EMPTY_SRI);
  });

  test("sha256Hex is lowercase SHA-256 of abc", async () => {
    expect(await sha256Hex(new TextEncoder().encode("abc"))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
});

describe("extractExternalAssets", () => {
  test("keeps scripts and stylesheets, distinguishes less, skips inline/preload/protocol-relative", () => {
    const html = [
      '<script src="https://a.example/x.js"></script>',
      '<link rel="stylesheet" href="https://a.example/x.css">',
      '<link rel="stylesheet/less" href="https://a.example/x.less?v=1">',
      '<link rel="preload" as="script" href="https://a.example/pre.js">',
      "<script>inline()</script>",
      '<script src="//a.example/proto.js"></script>',
    ].join("\n");

    const refs = extractExternalAssets(html);
    expect(refs.map((ref) => ref.kind)).toEqual([
      "script",
      "stylesheet",
      "stylesheet-less",
    ]);
    expect(refs.map((ref) => ref.line)).toEqual([1, 2, 3]);
  });

  test("dedupes by URL unless asked not to", () => {
    const html =
      '<script src="https://a.example/x.js"></script><script src="https://a.example/x.js"></script>';
    expect(extractExternalAssets(html)).toHaveLength(1);
    expect(extractExternalAssets(html, { dedupe: false })).toHaveLength(2);
  });
});

describe("normalizeAssetUrl", () => {
  test("redacts credential-bearing query values", () => {
    const normalized = normalizeAssetUrl(
      "https://maps.googleapis.com/maps/api/js?v=3.exp&key=AIza-not-a-real-key",
    );
    expect(normalized).toContain("v=3.exp");
    expect(normalized).toContain("key=%3Credacted%3E");
    expect(normalized).not.toContain("AIza");
  });

  test("keeps vendor cache-busts, which are drift signals", () => {
    expect(
      normalizeAssetUrl("https://cdn.example/css/manager.less?v=103"),
    ).toContain("v=103");
  });
});

describe("findSriIssues", () => {
  const url = "https://cdn.example/x.js";

  test("accepts a pinned tag with the manifest hash and crossorigin", () => {
    const html = `<script src="${url}" integrity="${EMPTY_SRI}" crossorigin="anonymous"></script>`;
    expect(findSriIssues(html, manifest({ [url]: pin() }))).toEqual([]);
  });

  test("rejects an unpinned external asset", () => {
    const html = `<script src="${url}"></script>`;
    expect(findSriIssues(html, manifest({}))).toHaveLength(1);
    expect(findSriIssues(html, manifest({}))[0]?.message).toContain(
      "not pinned",
    );
  });

  test("rejects a missing or wrong integrity value", () => {
    const missing = `<script src="${url}" crossorigin="anonymous"></script>`;
    expect(
      findSriIssues(missing, manifest({ [url]: pin() }))[0]?.message,
    ).toContain("missing integrity");

    const wrong = `<script src="${url}" integrity="sha384-wrong" crossorigin="anonymous"></script>`;
    expect(
      findSriIssues(wrong, manifest({ [url]: pin() }))[0]?.message,
    ).toContain("does not match");
  });

  test("requires crossorigin=anonymous for SRI on a cross-origin asset", () => {
    const html = `<script src="${url}" integrity="${EMPTY_SRI}"></script>`;
    expect(
      findSriIssues(html, manifest({ [url]: pin() }))[0]?.message,
    ).toContain("crossorigin");
  });

  test("does not require integrity on rel=stylesheet/less", () => {
    const lessUrl = "https://cdn.example/x.less?v=1";
    const html = `<link rel="stylesheet/less" href="${lessUrl}">`;
    expect(
      findSriIssues(html, manifest({ [lessUrl]: pin({ role: "portal-css" }) })),
    ).toEqual([]);
    expect(findSriIssues(html, manifest({}))).toHaveLength(1);
  });

  test("rejects integrity on an origin that sends no ACAO (the browser would block it)", () => {
    const maps = normalizeAssetUrl(
      "https://maps.googleapis.com/maps/api/js?v=3.exp&key=secret",
    );
    const unpinnedTag = `<script src="https://maps.googleapis.com/maps/api/js?v=3.exp&key=secret"></script>`;
    expect(
      findSriIssues(
        unpinnedTag,
        manifest({ [maps]: pin({ sriEnforceable: false }) }),
      ),
    ).toEqual([]);

    const signedTag = `<script src="https://maps.googleapis.com/maps/api/js?v=3.exp&key=secret" integrity="${EMPTY_SRI}" crossorigin="anonymous"></script>`;
    expect(
      findSriIssues(
        signedTag,
        manifest({ [maps]: pin({ sriEnforceable: false }) }),
      )[0]?.message,
    ).toContain("will block");
  });
});

describe("applySriToHtml", () => {
  test("signs eligible tags from the manifest and leaves less alone", () => {
    const script = "https://cdn.example/x.js";
    const lessUrl = "https://cdn.example/x.less?v=1";
    const html = [
      `<script src="${script}"></script>`,
      `<link rel="stylesheet/less" href="${lessUrl}">`,
    ].join("\n");

    const result = applySriToHtml(
      html,
      manifest({
        [script]: pin(),
        [lessUrl]: pin({ role: "portal-css" }),
      }),
    );

    expect(result.applied).toEqual([script]);
    expect(result.html).toContain(`integrity="${EMPTY_SRI}"`);
    expect(result.html).toContain('crossorigin="anonymous"');
    expect(result.html).toContain(`href="${lessUrl}"`);
    expect(result.skipped.map((entry) => entry.reason)).toEqual([
      "SRI is not honoured on rel=stylesheet/less",
    ]);
  });

  test("replaces an existing integrity value instead of duplicating it", () => {
    const script = "https://cdn.example/x.js";
    const html = `<script src="${script}" integrity="sha384-stale" crossorigin="anonymous"></script>`;
    const result = applySriToHtml(html, manifest({ [script]: pin() }));
    expect(result.html.match(/integrity=/g)).toHaveLength(1);
    expect(result.html).not.toContain("sha384-stale");
  });
});

describe("app module graph", () => {
  test("extracts AMD module ids from define and require arrays, skipping plugin resources", () => {
    const js =
      'define(["core/class","ui/ui"],function(a,b){});' +
      'require(["manager/module/bet-ticker","text!x.html"],function(c,d){});';
    expect(extractAmdModuleIds(js)).toEqual([
      "core/class",
      "manager/module/bet-ticker",
      "ui/ui",
    ]);
  });

  test("resolves app module URLs and rejects traversal or foreign paths", () => {
    expect(appModuleUrl("www.fantasy402.com", "manager/manager")).toBe(
      "https://www.fantasy402.com/app/manager/manager.js",
    );
    expect(appModuleUrl("www.fantasy402.com", "/app/setting/version.js")).toBe(
      "https://www.fantasy402.com/app/setting/version.js",
    );
    expect(appModuleUrl("www.fantasy402.com", "../evil")).toBeNull();
    expect(appModuleUrl("www.fantasy402.com", "/elsewhere.js")).toBeNull();
  });

  test("flags app modules the controller requires but the manifest does not pin", () => {
    const host = "www.fantasy402.com";
    const managerJs = 'require(["manager/module/bet-ticker"]);';
    const pinnedManager = appModuleUrl(host, "manager/manager");
    expect(pinnedManager).not.toBeNull();
    const base = manifest({});
    if (pinnedManager === null) return;
    const checkerUrl = appModuleUrl(host, "manager/module/bet-ticker");
    expect(checkerUrl).not.toBeNull();
    expect(appModuleCoverage(managerJs, base)).toContain(checkerUrl ?? "");
    expect(appModuleCoverage(managerJs, base)).toContain(pinnedManager);

    const covered = manifest({
      [pinnedManager]: pin({ source: "app", sameOrigin: true }),
      [appModuleUrl(host, "manager/module/bet-ticker") ?? ""]: pin({
        source: "app",
        sameOrigin: true,
      }),
    });
    // Boot modules remain unpinned in this minimal fixture; the two required files are covered.
    expect(
      appModuleCoverage(managerJs, covered).filter(
        (url) => url === pinnedManager || url.endsWith("bet-ticker.js"),
      ),
    ).toEqual([]);
  });

  test("walks past the controller: a module required by a non-controller module is found", async () => {
    const host = "www.fantasy402.com";
    const targets = appModuleUrl(host, "manager/module/player-info") ?? "";
    const performance =
      appModuleUrl(host, "manager/module/customer-admin/performance") ?? "";
    // manager -> player-info -> customer-admin/performance. Reading manager.js alone sees one hop.
    const bytes = new Map<string, string>([
      [
        appModuleUrl(host, "manager/manager") ?? "",
        'require(["manager/module/player-info"]);',
      ],
      [targets, 'require(["manager/module/customer-admin/performance"]);'],
      [performance, "define([],(function(){return 1}));"],
    ]);
    const graph = await discoverAppModuleGraph({
      host,
      seeds: ["manager/manager"],
      load: async (url) => bytes.get(url) ?? null,
    });
    expect(graph.urls).toContain(performance);
    expect(graph.failedUrls).toEqual([]);
  });

  test("resolves RequireJS paths aliases instead of inventing a /app/<id>.js 404", async () => {
    const host = "www.fantasy402.com";
    const security = appModuleUrl(host, "system/security") ?? "";
    const bytes = new Map<string, string>([
      [
        security,
        'require.config({paths:{swal2:"../assets/js/scripts/swal2/sweetalert2.min"}});define(["swal2"],(function(){}));',
      ],
    ]);
    expect(extractRequirePaths(bytes.get(security) ?? "")).toEqual(
      new Map([["swal2", "../assets/js/scripts/swal2/sweetalert2.min"]]),
    );
    expect(
      requireAliasUrl(host, "../assets/js/scripts/swal2/sweetalert2.min"),
    ).toBe(
      "https://www.fantasy402.com/assets/js/scripts/swal2/sweetalert2.min.js",
    );
    const aliased =
      "https://www.fantasy402.com/assets/js/scripts/swal2/sweetalert2.min.js";
    const graph = await discoverAppModuleGraph({
      host,
      seeds: ["system/security"],
      load: async (url) => bytes.get(url) ?? null,
    });
    // The walk fetched the alias target (and only that), so it is a failed load, not a resolved one.
    expect(graph.failedUrls).toContain(aliased);
    // The naive /app/swal2.js resolution must not be attempted at all.
    expect(graph.failedUrls).not.toContain(
      "https://www.fantasy402.com/app/swal2.js",
    );
    expect(graph.urls).not.toContain("https://www.fantasy402.com/app/swal2.js");
  });

  test("terminates on a require cycle and on a fetch failure", async () => {
    const host = "www.fantasy402.com";
    const a = appModuleUrl(host, "manager/module/a") ?? "";
    const b = appModuleUrl(host, "manager/module/b") ?? "";
    const bytes = new Map<string, string>([
      [a, 'require(["manager/module/b"]);'],
      [b, 'require(["manager/module/a","manager/module/missing"]);'],
    ]);
    const graph = await discoverAppModuleGraph({
      host,
      seeds: ["manager/module/a"],
      load: async (url) => bytes.get(url) ?? null,
    });
    expect([...graph.urls].sort()).toEqual([a, b].sort());
    expect(graph.failedUrls).toEqual([
      appModuleUrl(host, "manager/module/missing") ?? "",
    ]);
  });

  test("graph coverage reports reachable-but-unpinned modules, not just one hop", async () => {
    const host = "www.fantasy402.com";
    const manager = appModuleUrl(host, "manager/manager") ?? "";
    const playerInfo = appModuleUrl(host, "manager/module/player-info") ?? "";
    const performance =
      appModuleUrl(host, "manager/module/customer-admin/performance") ?? "";
    const bytes = new Map<string, string>([
      [manager, 'require(["manager/module/player-info"]);'],
      [playerInfo, 'require(["manager/module/customer-admin/performance"]);'],
      [performance, "define([],(function(){return 1}));"],
    ]);
    const pinned = manifest({
      [manager]: pin({ source: "app", sameOrigin: true }),
      [playerInfo]: pin({ source: "app", sameOrigin: true }),
    });
    const coverage = await appGraphCoverage({
      manifest: pinned,
      managerJs: bytes.get(manager) ?? "",
      // Unknown URLs answer with an empty script: the point here is coverage, not reachability.
      load: async (url) => bytes.get(url) ?? "",
    });
    expect(coverage.unpinned).toContain(performance);
    expect(coverage.unpinned).not.toContain(playerInfo);
    expect(coverage.unreachable).toEqual([]);
  });

  test("covers variable-selected dynamic modules the AMD literal scan cannot see", () => {
    const host = "www.fantasy402.com";
    // The controller chooses these through a variable, so extractAmdModuleIds misses them.
    const managerJs =
      'var a="manager/module/weekly-figure";"thin"===t.type&&(a="manager/module/weekly-figure-thin");require([a]);';
    const base = manifest({});
    expect(extractAmdModuleIds(managerJs)).toEqual([]);
    expect(appModuleCoverage(managerJs, base)).toContain(
      appModuleUrl(host, "manager/module/weekly-figure") ?? "",
    );
    expect(appModuleCoverage(managerJs, base)).toContain(
      appModuleUrl(host, "manager/module/weekly-figure-thin") ?? "",
    );
  });

  test("only same-origin app pins get the AMD bust query", () => {
    const cdn = pin();
    const app = pin({ source: "app", sameOrigin: true });
    expect(
      pinnedAssetFetchUrl("https://cdn.example/x.js", cdn, "1.0.281"),
    ).toBe("https://cdn.example/x.js");
    expect(
      pinnedAssetFetchUrl(
        "https://www.fantasy402.com/app/manager/manager.js",
        app,
        "1.0.281",
      ),
    ).toBe("https://www.fantasy402.com/app/manager/manager.js?bust=1.0.281");
  });
});

describe("pinned repository manifest", () => {
  test("parses, covers every asset the tracked pages load, and enforces SRI", async () => {
    const pinned = await loadCdnManifest();
    expect(Object.keys(pinned.assets).length).toBeGreaterThan(0);

    for (const page of [
      "static/customer-churn-simulation-dashboard.html",
      "static/telegram-miniapp-dashboard.html",
    ]) {
      const html = await Bun.file(join(ROOT, page)).text();
      expect(findSriIssues(html, pinned)).toEqual([]);
    }
  });

  test("fails closed on a malformed pin", () => {
    expect(() =>
      parseCdnManifest(
        {
          schemaVersion: 1,
          host: "h",
          documentUrl: "https://h/manager.html",
          pinnedAt: "t",
          assets: { "https://h/x.js": { sha256: "not-hex" } },
        },
        "test",
      ),
    ).toThrow();
  });
});

describe("formatDriftedBundlesSummaryTable (Refs #675)", () => {
  test("renders a Markdown table of drifted bundles with byte deltas and escaped cells", () => {
    const rows: DriftedBundleRow[] = [
      {
        kind: "byte_drift",
        url: "https://www.fantasy402.com/app/manager/manager.js",
        pinnedBytes: 100_121,
        liveBytes: 100_350,
        detail: "sha256 82c3d4ec9b5d… -> 999999999999…",
      },
      {
        kind: "unpinned",
        url: "https://cdn.example/new.js",
        pinnedBytes: null,
        liveBytes: null,
        detail: "loaded by manager.html | absent from manifest",
      },
    ];
    const table = formatDriftedBundlesSummaryTable(rows, {
      vendorVersion: "1.0.287",
      documentUrl: "https://www.fantasy402.com/manager.html",
    });

    expect(table).toContain("## CDN drift summary (2 drifted bundle(s))");
    expect(table).toContain("Pinned vendor version: `1.0.287`");
    expect(table).toContain(
      "| `byte_drift` | `https://www.fantasy402.com/app/manager/manager.js` | 100121 | 100350 | +229 |",
    );
    expect(table).toContain(
      "| `unpinned` | `https://cdn.example/new.js` | — | — | — | loaded by manager.html \\| absent from manifest |",
    );
  });
});

describe("CDN pin version agreement (Refs #675)", () => {
  function readRunbookVersion(): string {
    const runbook = readFileSync(
      join(ROOT, "docs/runbooks/cdn-pin-update.md"),
      "utf8",
    );
    const match = /currently\s+`(\d+\.\d+\.\d+)`/.exec(runbook);
    if (!match?.[1]) {
      throw new Error(
        "could not parse vendor version from docs/runbooks/cdn-pin-update.md",
      );
    }
    return match[1];
  }

  test("code default, runbook version, and manifest vendorVersion all parse as semver-like strings", async () => {
    const pinned = await loadCdnManifest();
    const runbookVersion = readRunbookVersion();
    expect(PINNED_MANAGER_BUST).toMatch(/^\d+\.\d+\.\d+$/);
    expect(runbookVersion).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pinned.vendorVersion).toMatch(/^\d+\.\d+\.\d+$/);
  });

  // Expected-fail: today the three sources disagree — code default (`PINNED_MANAGER_BUST`) is
  // `1.0.280`, `docs/runbooks/cdn-pin-update.md` says `1.0.281`, and
  // `verification/manager-boot-oracle/pinned/cdn-manifest.json` has `vendorVersion: "1.0.287"`.
  // Do not re-pin here; tracked in #675.
  test.failing(
    "code default, runbook version, and cdn-manifest vendorVersion agree (today: 1.0.280 code vs 1.0.281 runbook vs 1.0.287 manifest)",
    async () => {
      const pinned = await loadCdnManifest();
      const runbookVersion = readRunbookVersion();
      expect(PINNED_MANAGER_BUST).toBe(pinned.vendorVersion);
      expect(runbookVersion).toBe(pinned.vendorVersion);
    },
  );
});
