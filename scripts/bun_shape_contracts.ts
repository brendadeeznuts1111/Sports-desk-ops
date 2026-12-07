#!/usr/bin/env bun
/**
 * @file scripts/bun_shape_contracts.ts
 * @description Render or verify docs/runbooks/bun_shape_contracts_runbook.md from the
 * committed shape data: the manifest (`lib/bun_shapes.ts`), the member snapshot
 * (`tests/bun_shape_members.json`), and the permalink statuses
 * (`tests/bun_shape_links.json`).
 *
 *   bun scripts/bun_shape_contracts.ts --write          # rewrite the catalog (offline)
 *   bun scripts/bun_shape_contracts.ts --check          # verify committed catalog is fresh (offline)
 *   bun scripts/bun_shape_contracts.ts --refresh-links  # re-check permalinks (network)
 *
 * The links file is the only network-derived input, refreshed deliberately, so the
 * catalog can be regenerated or verified from a clean checkout without touching bun.com.
 */
import { writeSync } from "node:fs";
import path from "node:path";
import {
  ABSENT_DOM_GLOBALS,
  BUN_SHAPES,
  BUN_SHAPE_PINS,
  BUN_SUBMODULE_SHAPES,
  BUN_WEB_GLOBAL_SHAPES,
  PROTOTYPE_SNAPSHOT_EXCLUDED,
  RUNTIME_ONLY_SHAPES,
  SHAPE_SECTIONS,
  VOLATILE_SHAPES,
  WEB_GLOBAL_SECTIONS,
  listBunShapeScannedFiles,
  scanBunShapeSource,
  surfaceMembers,
  surfacePrototypeMembers,
} from "../lib/bun_shapes.ts";

export const SHAPE_CATALOG_PATH =
  "docs/runbooks/bun_shape_contracts_runbook.md";
const LINKS_PATH = "tests/bun_shape_links.json";
const BASELINE_PATH = "tests/bun_docs_surface_baseline.json";

const deepDive: Record<string, string> = {
  JSONL: "§8.4",
  WebView: "§9",
  markdown: "§12",
  FetchSession: "§7.3",
  FetchSessionInit: "§7.3",
  connect: "§8.2",
  listen: "§8.1",
  udpSocket: "§8.3",
  serve: "§2",
  Server: "§2",
  FetchProxyOption: "§7.2",
};

const sectionInvariants: Record<string, string[]> = {
  process: [
    "`Bun.argv` is an array, `Bun.env` an object, `Bun.main` a string — `proc.shell`.",
    "`Bun.stdin` / `Bun.stdout` are Blob-like with `text()`; nothing here reads them — `proc.stdio`.",
    "`Bun.nanoseconds()` is a monotonic, process-relative counter (within 50 ms of `process.uptime()`), and `Bun.sleepSync(5)` blocks for at least 5 ms — `proc.timing`.",
    '`Bun.spawnSync(["echo","ok"])` returns `stdout` + `exitCode`; `Bun.gc(false)` returns a value that is `undefined` — `proc.spawn`.',
    '`Bun.which` honours a `PATH` override; `Bun.resolveSync` resolves against a directory; `Bun.fileURLToPath("file:///tmp/x.ts")` → `/tmp/x.ts`; `Bun.openInEditor` is a 1-arity function — `proc.paths`.',
    "`Bun.Terminal` is a constructor; `Bun.FileSink` has no runtime value — `proc.terminal`.",
  ],
  text: [
    '`Bun.stringWidth("漢")` → 2 and ANSI escape codes are ignored by default; `Bun.wrapAnsi` wraps at the given column width — `text.width`.',
    '`Bun.color("red", "hex")` → `#ff0000`; `Bun.enableANSIColors` is a boolean; `Bun.escapeHTML` escapes `&`, `<`, `>` — `text.ansi`.',
    "`Bun.inspect({a:[1]})` renders a stable multi-line form — `text.inspect`; `Bun.markdown` is exercised by the `markdown` surface check.",
  ],
  data: [
    "`Bun.JSON5` / `Bun.TOML` / `Bun.YAML` / `Bun.XML` / `Bun.JSONL` each parse a tiny document in-process — `data.parse`; `Bun.JSONC` also accepts comments — `data.json`.",
    '`new Bun.Glob("*.ts").match("a.ts")` → true, `"a.js"` → false — `data.glob`.',
    "`Bun.deepEquals` compares structure, not identity — `data.compare`.",
    '`new Bun.Cookie("a","b")` and `new Bun.CookieMap("a=b").get("a")` agree on the pair — `data.cookies`.',
    '`Bun.semver.satisfies("1.2.3", "^1.0.0")` → true and `Bun.semver.order("1.0.0", "1.0.1")` → -1 — `data.semver`.',
  ],
  storage: [
    '`Bun.SQL`, `Bun.S3Client`, `Bun.RedisClient` are constructors; `Bun.Archive` round-trips in memory — write `{"a.txt":"hi"}`, read `files()` back to the same key — `storage.archive`.',
    "`Bun.cron` returns a `CronJob`; `Bun.CronController` is a type (no runtime value).",
    "`Bun.secrets.get` is covered by the `secrets.get` surface check.",
  ],
  crypto: [
    '`new Bun.CryptoHasher("sha256").update("x").digest("hex")` is 64 hex chars; `Bun.hash("x")` returns a bigint while `Bun.hash.crc32`/`adler32` return numbers; `Bun.randomUUIDv7()` is 36 chars with version nibble `7` — `crypto.hash`.',
    "zstd and gzip round-trip: compress → decompress returns the input; `new Bun.ArrayBufferSink()` and `Bun.concatArrayBuffers` exist — `crypto.compress`.",
  ],
  network: [
    "`Bun.fetch`, `Bun.serve`, `Bun.connect`, `Bun.listen`, `Bun.udpSocket`, `Bun.FetchSession` are functions (surface checks + capabilities test).",
    "`Bun.dns` is an object; the reference documents only `lookup`/`prefetch`/`getCacheStats` while the binary also has 15 resolver methods — see the drift section in ../bun-upstream-reference.md.",
    "`Bun.Server`, `Bun.FetchProxyOption`, and `Bun.FetchSessionInit` are types (`Server<WebSocketData>` takes a type argument).",
  ],
  image: [
    '`Bun.Image` and `Bun.WebView` are constructors; `metadata()` on a 1×1 PNG reads `{width:1, height:1, format:"png"}` — `image.metadata`. Both have deep contracts in the server shapes runbook.',
  ],
  meta: [
    "`Bun.version` and `Bun.revision` are strings; `Bun.version_with_sha` is `v<version> (<short sha>)` where the short sha is a prefix of `Bun.revision` — `proc.meta`.",
    "`Bun.env` is the process environment object (`proc.shell`); `Bun.Env` is a type.",
  ],
};

function descriptor(name: string) {
  const b = Bun as unknown as Record<string, unknown>;
  const d = Object.getOwnPropertyDescriptor(b, name);
  if (d === undefined) {
    return { label: "type-only", writable: "n/a", enumerable: "n/a" };
  }
  return {
    label: typeof d.value,
    writable: String(d.writable),
    enumerable: String(d.enumerable),
  };
}

const SOFT_404_PATTERNS: readonly RegExp[] = [
  /don['’]t include a reference page/i,
  /<title>\s*404\b/i,
  /page not found/i,
];

/**
 * Verifies an HTTP 200 HTML response from bun.com/reference actually documents `symbolName`
 * rather than serving a soft-404 page shell.
 */
export function assertUrlReturnsSymbolContent(
  html: string,
  symbolName: string,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  for (const pattern of SOFT_404_PATTERNS) {
    if (pattern.test(html)) {
      return { ok: false, reason: `soft-404 sentinel matched: ${pattern}` };
    }
  }
  const headingMatches = [
    ...html.matchAll(/<(?:title|h1)\b[^>]*>([\s\S]*?)<\/(?:title|h1)>/gi),
  ].map((m) => m[1]!.replace(/<[^>]+>/g, "").toLowerCase());
  const needle = symbolName.toLowerCase();
  if (!headingMatches.some((text) => text.includes(needle))) {
    return {
      ok: false,
      reason: `symbol "${symbolName}" missing from <title> and <h1>`,
    };
  }
  return { ok: true };
}

/**
 * Probes a Bun reference URL and downgrades soft-404 HTTP 200 shells to 404.
 */
export async function probeShapeReferenceUrl(
  url: string,
  symbolName: string,
  fetcher: (input: string, init?: RequestInit) => Promise<Response> = fetch,
): Promise<number> {
  try {
    const res = await fetcher(url, { redirect: "follow" });
    if (res.status !== 200) {
      await res.body?.cancel();
      return res.status;
    }
    const html = await res.text();
    return assertUrlReturnsSymbolContent(html, symbolName).ok ? 200 : 404;
  } catch (err) {
    console.warn(
      "[bun_shape_contracts] shape contract URL probe failed:",
      err instanceof Error ? err.message : String(err),
    );
    return 0;
  }
}

function link(
  shape: string,
  status: number | undefined,
  fallbackLink?: string | null,
): string {
  if (status === 200) {
    return `[reference](https://bun.com/reference/bun/${shape})`;
  }
  return fallbackLink
    ? `no reference page (see [docs](${fallbackLink}))`
    : "no reference page (declaration only)";
}

export async function renderBunShapeContractsCatalog(
  root: string = process.cwd(),
): Promise<{ readonly markdown: string; readonly okLinks: number }> {
  const traceCatalog = process.env.SPORTSDESK_TRACE_CATALOG === "1";
  if (traceCatalog) {
    writeSync(
      2,
      `\ncatalog-process pid=${process.pid} revision=${Bun.revision}\n`,
    );
  }
  const files = await listBunShapeScannedFiles(root);
  let parsedFiles = 0;
  const perShape = new Map<string, Map<string, number>>();
  const perSubmodule = new Map<string, Map<string, number>>();
  const perWebGlobal = new Map<string, Map<string, number>>();
  for (const file of files) {
    const text = await Bun.file(path.join(root, file)).text();
    const { hits, submodules, webGlobals } = scanBunShapeSource(file, text);
    if (traceCatalog) {
      writeSync(
        2,
        `\ncatalog-parsed ${++parsedFiles} pid=${process.pid} wall_ms=${Date.now()}\n`,
      );
    }
    for (const [hit, count] of hits) {
      const m = perShape.get(hit) ?? new Map<string, number>();
      m.set(file, (m.get(file) ?? 0) + count);
      perShape.set(hit, m);
    }
    for (const [subKey, count] of submodules) {
      const m = perSubmodule.get(subKey) ?? new Map<string, number>();
      m.set(file, (m.get(file) ?? 0) + count);
      perSubmodule.set(subKey, m);
    }
    for (const [globalName, count] of webGlobals) {
      const m = perWebGlobal.get(globalName) ?? new Map<string, number>();
      m.set(file, (m.get(file) ?? 0) + count);
      perWebGlobal.set(globalName, m);
    }
  }

  const permalinks = new Map(
    Object.entries(
      (await Bun.file(path.join(root, LINKS_PATH)).json()) as Record<
        string,
        number
      >,
    ),
  );
  const baseline = (await Bun.file(path.join(root, BASELINE_PATH)).json()) as {
    readonly shapes?: Record<string, { readonly link?: string | null }>;
  };
  const baselineShapes = baseline.shapes ?? {};

  const out: string[] = [];
  out.push(
    `# Bun shape contracts — the ${BUN_SHAPES.length} shapes this repository calls`,
  );
  out.push("");
  out.push(
    `The single source of truth is layered, and nothing here restates upstream text: **declarations** come from \`bun-types@${BUN_SHAPE_PINS.typesVersion}\` (the surface the reference site renders), **behaviour** from probes against the local \`Bun ${BUN_SHAPE_PINS.bunVersion}\` binary (\`tests/bun_baseline.json\`), **property attributes** from the pinned Bun commit \`${BUN_SHAPE_PINS.bunCommit.slice(0, 10)}\`. When they disagree: declarations win on names and signatures, the Bun source wins on attributes, and the measured binary wins on behaviour.`,
  );
  out.push("");
  out.push(
    `Each entry names its declaration, what the binary says about the member (kind and descriptor), the files that call it, the local evidence, and — where one exists — the deep dive that already owns the detail. Call sites are bare paths, never line numbers: \`check:spec-citations\` does not audit runbooks, so a line number here would rot silently.`,
  );
  out.push("");
  out.push(
    `Adding a \`Bun.*\` call, \`import { ... } from "bun"\` binding, or \`bun:*\` submodule import without a row in \`lib/bun_shapes.generated.ts\` fails \`tests/bun_shapes_coverage.test.ts\`. The table is derived by \`bun scripts/bun_shapes_catalog.ts --write\`: membership comes from the tracked-source usage scan, \`kind\`/\`heading\` from \`bun-types\`, and subsystem/evidence from \`lib/bun_shapes_overlay.ts\`, which the generator reports as \`ERR_SHAPE_OVERLAY_MISSING\` when a new call has no row. The same test fails when the generated file is stale, or when an entry loses its heading, cites evidence that no longer exists, or drifts from \`bun scripts/bun_shape_contracts.ts --check\`.`,
  );
  out.push("");
  out.push(`## Upgrading`);
  out.push("");
  out.push(
    `When upstream moves: bump \`packageManager\`, \`engines.bun\`, \`.bun-version\` and \`@types/bun\` together, run \`bun run probe:bun\` (baseline drift is the behaviour diff), then re-derive the declared surface with \`./bin/dx bun --strict\` and \`bun scripts/bun_shape_contracts.ts --check\`. Regenerate the member snapshot with \`bun scripts/bun_shape_members.ts --baseline tests/bun_shape_members.json\` and the catalog with \`bun scripts/bun_shape_contracts.ts --write\` (\`--refresh-links\` re-checks the permalinks), then review the diff. The coverage test reports the name diff before any prose is touched. Canary builds are out of scope.`,
  );
  out.push("");
  out.push(`---`);
  out.push("");

  for (const [sub, title] of Object.entries(SHAPE_SECTIONS)) {
    out.push(`## ${title}`);
    out.push("");
    for (const line of sectionInvariants[sub] ?? []) out.push(`- ${line}`);
    out.push("");
    for (const shape of BUN_SHAPES.filter((s) => s.subsystem === sub)) {
      const filesForShape = [...(perShape.get(shape.name) ?? new Map())].sort(
        (a, c) => c[1] - a[1] || a[0].localeCompare(c[0]),
      );
      const top = filesForShape.slice(0, 2).map(([f]) => `\`${f}\``);
      const d = descriptor(shape.name);
      const kindLine =
        shape.kind === "type"
          ? "type-only: declared, no runtime value"
          : `value: \`${d.label}\` · writable ${d.writable} · enumerable ${d.enumerable}`;
      const runtimeOnlyAnchor = RUNTIME_ONLY_SHAPES.get(shape.name);
      const sourceDecl =
        runtimeOnlyAnchor !== undefined
          ? `runtime-only (${runtimeOnlyAnchor})`
          : `declared in \`bun-types@${BUN_SHAPE_PINS.typesVersion}\``;
      out.push(`#### ${shape.heading}`);
      out.push("");
      out.push(
        `- **Source:** ${sourceDecl} · ${link(shape.name, permalinks.get(shape.name), baselineShapes[shape.name]?.link)}`,
      );
      out.push(`- **Shape:** ${kindLine}`);
      if (shape.status === "declared-only") {
        out.push(
          `- **Status:** declared-only — in the declaration surface, called nowhere; the gate flips this entry the moment it is used`,
        );
      }
      if (shape.kind === "value" && !VOLATILE_SHAPES.has(shape.name)) {
        const value = (Bun as unknown as Record<string, unknown>)[shape.name];
        if (typeof value === "object" || typeof value === "function") {
          const members = surfaceMembers(value);
          if (members.length > 0) {
            out.push(
              `- **Members (${members.length}):** ${members.length <= 12 ? members.map((m) => `\`${m}\``).join(", ") : "snapshot in tests/bun_shape_members.json"}`,
            );
          }
          const prototypeMembers = PROTOTYPE_SNAPSHOT_EXCLUDED.has(shape.name)
            ? []
            : surfacePrototypeMembers(value);
          if (prototypeMembers.length > 0) {
            out.push(
              `- **Instance members (${prototypeMembers.length}):** ${prototypeMembers.length <= 12 ? prototypeMembers.map((m) => `\`${m}\``).join(", ") : "snapshot in tests/bun_shape_members.json"}`,
            );
          }
        }
      }
      out.push(
        `- **Here:** ${top.length === 0 ? "no call site" : top.join(", ")}`,
      );
      out.push(
        `- **Evidence:** ${shape.evidence.map((e) => `\`${e}\``).join(", ")}${deepDive[shape.name] ? ` · deep dive: [${deepDive[shape.name]}](./bun_server_runtime_shapes_runbook.md)` : ""}`,
      );
      out.push("");
    }
  }

  out.push(`## Built-in \`bun:*\` submodules`);
  out.push("");
  out.push(
    `Non-test production imports from \`bun:sqlite\`, \`bun:jsc\`, and \`bun:bundle\` are inventoried alongside \`MODULE "bun"\` / \`globalThis.Bun\` (\`BUN_SUBMODULE_SHAPES\` in \`lib/bun_shapes.ts\`).`,
  );
  out.push("");
  for (const sub of BUN_SUBMODULE_SHAPES) {
    const key = `${sub.module}/${sub.name}`;
    const filesForSub = [...(perSubmodule.get(key) ?? new Map())].sort(
      (a, c) => c[1] - a[1] || a[0].localeCompare(c[0]),
    );
    const top = filesForSub.slice(0, 2).map(([f]) => `\`${f}\``);
    const kindLabel = sub.kind === "macro" ? "bundler macro" : "runtime export";
    out.push(
      `- **\`${sub.module}\` → \`${sub.name}\`** (${kindLabel}) — here: ${top.length === 0 ? "no call site" : top.join(", ")} · evidence: ${sub.evidence.map((e) => `\`${e}\``).join(", ")}`,
    );
  }

  out.push("");
  out.push(`## Window-adjacent Web globals (\`globalThis\`)`);
  out.push("");
  out.push(
    `Bun implements a broad subset of the browser \`Window\` surface as true globals on \`globalThis\` — no import required, and no DOM (\`${ABSENT_DOM_GLOBALS.join("`, `")}\` are strictly \`undefined\` in server/CLI runtimes). Each entry below is checked at runtime against \`Bun ${BUN_SHAPE_PINS.bunVersion}\`, and non-empty static member sets are snapshotted under \`webGlobals\` in \`tests/bun_shape_members.json\`.`,
  );
  out.push("");
  out.push(
    `- **No DOM:** \`window\` and \`document\` are absent; use \`globalThis\` or bare constructors.`,
  );
  out.push(
    `- **\`Bun.file(url)\` scheme boundary (measured on \`${BUN_SHAPE_PINS.bunVersion}\`):** string \`Bun.file("s3://bucket/key")\` and \`Bun.s3.file(...)\` return an \`S3File\`, whereas passing a \`URL\` instance accepts \`file:\` only (\`new URL("s3://...")\` throws \`ERR_INVALID_URL_SCHEME\`) and ignores query strings such as \`?mode=ro\`.`,
  );
  out.push(
    `- **Path ↔ URL conversion:** use \`Bun.pathToFileURL\` / \`Bun.fileURLToPath\` (or \`node:url\`).`,
  );
  out.push("");

  const g = globalThis as Record<string, unknown>;
  const headers = [
    "Global",
    "Category",
    "Topic",
    "`typeof`",
    "Static members",
    "Prototype members",
    "Here",
    "Notes",
  ];
  const rows: string[][] = [];
  for (const entry of BUN_WEB_GLOBAL_SHAPES) {
    const title = WEB_GLOBAL_SECTIONS[entry.category];
    const val = g[entry.name];
    const isGlobalAlias = val === globalThis;
    const statics =
      !isGlobalAlias &&
      (typeof val === "object" || typeof val === "function") &&
      val !== null
        ? surfaceMembers(val)
        : [];
    const protos = isGlobalAlias ? [] : surfacePrototypeMembers(val);
    const staticCell = isGlobalAlias
      ? "`globalThis` alias"
      : statics.length === 0
        ? "—"
        : statics.length <= 5
          ? statics.map((m) => `\`${m}\``).join(", ")
          : `${statics.length} (snapshot)`;
    const protoCell =
      protos.length === 0
        ? "—"
        : protos.length <= 5
          ? protos.map((m) => `\`${m}\``).join(", ")
          : `${protos.length} (snapshot)`;
    const filesForGlobal = [
      ...(perWebGlobal.get(entry.name) ?? new Map()),
    ].sort((a, c) => c[1] - a[1] || a[0].localeCompare(c[0]));
    const top = filesForGlobal.slice(0, 2).map(([f]) => `\`${f}\``);
    const hereCell =
      top.length === 0
        ? "declared-only"
        : `${top.join(", ")}${filesForGlobal.length > 2 ? ` (+${filesForGlobal.length - 2})` : ""}`;
    const noteCell = (entry.note ?? "—").replaceAll("|", "\\|");
    rows.push([
      `\`${entry.name}\``,
      title,
      entry.topic,
      `\`${entry.expectedTypeof}\``,
      staticCell,
      protoCell,
      hereCell,
      noteCell,
    ]);
  }
  const widths = headers.map((header, idx) =>
    Math.max(header.length, 3, ...rows.map((r) => (r[idx] ?? "").length)),
  );
  const padRow = (cells: readonly string[]): string =>
    `| ${cells.map((c, idx) => c.padEnd(widths[idx] ?? 3)).join(" | ")} |`;
  out.push(padRow(headers));
  out.push(`| ${widths.map((w) => "-".repeat(w)).join(" | ")} |`);
  for (const row of rows) {
    out.push(padRow(row));
  }

  const okLinks = [...permalinks.values()].filter((s) => s === 200).length;
  return { markdown: `${out.join("\n")}\n`, okLinks };
}

if (import.meta.main) {
  const root = process.cwd();
  const args = new Set(process.argv.slice(2));
  const unknown = [...args].filter(
    (a) => a !== "--write" && a !== "--check" && a !== "--refresh-links",
  );
  if (unknown.length > 0) {
    console.error(`unknown option(s): ${unknown.join(", ")}`);
    process.exit(2);
  }

  if (args.has("--refresh-links")) {
    const refreshed: Record<string, number> = {};
    for (const shape of BUN_SHAPES) {
      const url = `https://bun.com/reference/bun/${shape.name}`;
      refreshed[shape.name] = await probeShapeReferenceUrl(url, shape.name);
    }
    await Bun.write(
      path.join(root, LINKS_PATH),
      `${JSON.stringify(refreshed, null, 2)}\n`,
    );
    console.log(
      `refreshed ${Object.keys(refreshed).length} permalink statuses`,
    );
    process.exit(0);
  }

  const { markdown, okLinks } = await renderBunShapeContractsCatalog(root);
  const catalogFile = Bun.file(path.join(root, SHAPE_CATALOG_PATH));

  if (args.has("--check")) {
    const existing = (await catalogFile.exists())
      ? await catalogFile.text()
      : "";
    if (existing !== markdown) {
      console.error(
        `${SHAPE_CATALOG_PATH} is out of date; run \`bun scripts/bun_shape_contracts.ts --write\``,
      );
      process.exit(1);
    }
    console.log(
      `catalog fresh: ${BUN_SHAPES.length} shapes, ${BUN_SUBMODULE_SHAPES.length} bun:* submodule symbols, ${okLinks} live permalinks`,
    );
    process.exit(0);
  }

  await Bun.write(path.join(root, SHAPE_CATALOG_PATH), markdown);
  console.log(
    `wrote catalog: ${BUN_SHAPES.length} shapes, ${BUN_SUBMODULE_SHAPES.length} bun:* submodule symbols, ${okLinks} live permalinks`,
  );
}
