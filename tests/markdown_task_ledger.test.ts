/**
 * @file tests/markdown_task_ledger.test.ts
 * @description Contract for the native `Bun.markdown` GFM task ledger.
 *
 * Measured on 1.4.5+a7733435c (2026-12-08):
 *   - tables / strikethrough / tasklists default to true; headings ids and tagFilter are opt-in;
 *   - `heading` meta has `id` only with `headings: { ids: true }` and `ListItemMeta` has no id;
 *   - listItem callbacks fire bottom-up and returning null hides nested text from the parent;
 *   - html/ansi/render accept string, Uint8Array, ArrayBuffer and DataView.
 */

import { describe, expect, test } from "bun:test";
import { markdown } from "bun";

import {
  DEFAULT_DESK_TASK_PALETTE,
  DESK_GFM_OPTIONS,
  extractGfmTaskLedger,
  parseAndRenderGfmLedger,
  renderGfmLedgerAnsi,
  resolveTaskPaletteToken,
  type GfmTaskNode,
  type TaskPalette,
} from "../lib/markdown_task_ledger.ts";

const NESTED = [
  "# Alpha",
  "",
  "- [x] parent one",
  "  - [ ] child a",
  "    - [x] grandchild",
  "  - [ ] child b",
  "- plain item",
  "",
  "## Beta",
  "",
  "- [ ] parent two",
  "",
].join("\n");

const PLAIN_THEME = { colors: false, columns: 0 } as const;

/** `Bun.color(…, "number")` is `int32 | null`; narrow it once for palette equality checks. */
function nativeRgb24(hex: string): number {
  const packed = Bun.color(hex, "number");
  if (typeof packed !== "number")
    throw new Error(`unparsable palette hex ${hex}`);
  return packed;
}

function findNode(nodes: readonly GfmTaskNode[], text: string): GfmTaskNode {
  const match = nodes.find((node) => node.text === text);
  if (match === undefined)
    throw new Error(`node ${JSON.stringify(text)} not found`);
  return match;
}

describe("native GFM defaults", () => {
  test("only headings/tagFilter are opted in; GFM defaults render without flags", () => {
    expect(Object.keys(DESK_GFM_OPTIONS).sort()).toEqual([
      "headings",
      "tagFilter",
    ]);
    const sample = "| A |\n| --- |\n| 1 |\n\n~~gone~~\n\n- [x] done\n";
    const html = markdown.html(sample);
    expect(html).toContain("<table>");
    expect(html).toContain("<del>");
    expect(html).toContain('type="checkbox"');
    expect(html).toContain("checked");
  });

  test("heading ids gate the native section id; ListItemMeta has no id", async () => {
    const doc = "## Section One\n\n- [x] task\n";
    const withIds = extractGfmTaskLedger(doc);
    expect(withIds.roots[0]?.sectionKey).toBe("section-one");
    expect(withIds.roots[0]?.sectionLevel).toBe(2);
    expect(withIds.roots[0]?.metaKey).toBe("section-one::1");

    const withoutIds = extractGfmTaskLedger(doc, {
      parserOptions: { headings: false },
    });
    expect(withoutIds.roots[0]?.sectionKey).toBe("root");
    expect(withoutIds.roots[0]?.sectionLevel).toBe(2);

    // The callback metadata type is the source of truth here: `id` exists on HeadingMeta but
    // not on ListItemMeta, and the compiler rejects a hand-rolled ListItemMeta.id read.
    const meta: Bun.markdown.ListItemMeta = {
      index: 0,
      depth: 0,
      ordered: false,
    };
    expect("id" in meta).toBe(false);
  });
});

describe("task hierarchy from native metadata", () => {
  test("nested items keep depth, index, checked and composed metaIds", () => {
    const ledger = extractGfmTaskLedger(NESTED);
    expect(ledger.roots).toHaveLength(3);
    expect(ledger.roots.map((node) => node.metaKey)).toEqual([
      "alpha::1",
      "alpha::2",
      "beta::1",
    ]);

    const parent = findNode(ledger.roots, "parent one");
    expect(parent.sectionKey).toBe("alpha");
    expect(parent.sectionLevel).toBe(1);
    expect(parent.depth).toBe(0);
    expect(parent.index).toBe(0);
    expect(parent.checked).toBe(true);

    expect(parent.children.map((node) => node.text)).toEqual([
      "child a",
      "child b",
    ]);
    const childA = findNode(parent.children, "child a");
    expect(childA.metaKey).toBe("alpha::1.1");
    expect(childA.depth).toBe(1);
    expect(childA.index).toBe(0);
    expect(childA.checked).toBe(false);
    expect(childA.children.map((node) => node.text)).toEqual(["grandchild"]);
    const grandchild = findNode(childA.children, "grandchild");
    expect(grandchild.metaKey).toBe("alpha::1.1.1");
    expect(grandchild.depth).toBe(2);
    expect(grandchild.checked).toBe(true);

    const childB = findNode(parent.children, "child b");
    expect(childB.metaKey).toBe("alpha::1.2");
    expect(childB.index).toBe(1);

    const plain = findNode(ledger.roots, "plain item");
    expect(plain.checked).toBeNull();
    expect(plain.children).toEqual([]);

    const beta = findNode(ledger.roots, "parent two");
    expect(beta.sectionKey).toBe("beta");
    expect(beta.metaKey).toBe("beta::1");
    expect(beta.checked).toBe(false);
  });

  test("the parent's own text excludes nested item text", () => {
    const ledger = extractGfmTaskLedger(NESTED);
    const parent = findNode(ledger.roots, "parent one");
    expect(parent.text).toBe("parent one");
    expect(parent.text).not.toContain("child");
    expect(parent.children[0]?.text).toBe("child a");
  });

  test("ordered lists keep the native ordered flag and index", () => {
    const ledger = extractGfmTaskLedger("1. one\n2. two\n");
    expect(ledger.roots.map((node) => node.ordered)).toEqual([true, true]);
    expect(ledger.roots.map((node) => node.index)).toEqual([0, 1]);
    expect(ledger.roots.map((node) => node.checked)).toEqual([null, null]);
  });

  test("items before any heading fall back to the root section", () => {
    const ledger = extractGfmTaskLedger("- [ ] loose\n");
    expect(ledger.roots[0]?.sectionKey).toBe("root");
    expect(ledger.roots[0]?.sectionLevel).toBe(0);
    expect(ledger.roots[0]?.metaKey).toBe("root::1");
  });

  test("flat view is pre-order", () => {
    const ledger = extractGfmTaskLedger(NESTED);
    expect(ledger.flat.map((node) => node.text)).toEqual([
      "parent one",
      "child a",
      "grandchild",
      "child b",
      "plain item",
      "parent two",
    ]);
  });
});

describe("palette resolution", () => {
  test("default palette names real design tokens with their SSOT colours", () => {
    expect(DEFAULT_DESK_TASK_PALETTE.cliBg.tokenName).toBe("--sd-surface-card");
    expect(DEFAULT_DESK_TASK_PALETTE.heading.tokenName).toBe("--sd-focus-ring");
    expect(DEFAULT_DESK_TASK_PALETTE.done.tokenName).toBe("--sd-sla-fresh");
    expect(DEFAULT_DESK_TASK_PALETTE.open.tokenName).toBe("--sd-sla-stale");
    expect(DEFAULT_DESK_TASK_PALETTE.note.tokenName).toBe(
      "--sd-text-secondary",
    );
    expect(DEFAULT_DESK_TASK_PALETTE.done.rgb24).toBe(nativeRgb24("#34d399"));
    expect(DEFAULT_DESK_TASK_PALETTE.done.hex).toBe("#34d399");
  });

  test("task state selects the done/open/note token", () => {
    const ledger = extractGfmTaskLedger(NESTED);
    expect(findNode(ledger.roots, "parent one").tokenName).toBe(
      "--sd-sla-fresh",
    );
    expect(findNode(ledger.roots, "parent two").tokenName).toBe(
      "--sd-sla-stale",
    );
    expect(findNode(ledger.roots, "plain item").tokenName).toBe(
      "--sd-text-secondary",
    );
  });

  test("a custom palette is used verbatim and unknown tokens fail closed", () => {
    const custom: TaskPalette = {
      ...DEFAULT_DESK_TASK_PALETTE,
      done: resolveTaskPaletteToken("--sd-sla-warn"),
    };
    const ledger = extractGfmTaskLedger("# H\n\n- [x] done\n", {
      palette: custom,
    });
    expect(ledger.roots[0]?.tokenName).toBe("--sd-sla-warn");
    expect(ledger.roots[0]?.tokenRgb24).toBe(nativeRgb24("#38bdf8"));

    expect(() => resolveTaskPaletteToken("--sd-not-a-token")).toThrow(
      /ERR_MARKDOWN_TASK_TOKEN_UNKNOWN/,
    );
  });
});

describe("binary input and ANSI rendering", () => {
  test("string, Uint8Array, ArrayBuffer and DataView produce the same ledger", () => {
    const bytes = new TextEncoder().encode(NESTED);
    const dataView = new DataView(
      bytes.buffer,
      bytes.byteOffset,
      bytes.byteLength,
    );
    const arrayBuffer = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    );
    const baseline = extractGfmTaskLedger(NESTED);
    for (const input of [bytes, arrayBuffer, dataView]) {
      expect(extractGfmTaskLedger(input)).toEqual(baseline);
    }
  });

  test("the ANSI renderer accepts binary input and honours an explicit theme", () => {
    const bytes = new TextEncoder().encode(
      "# Alpha\n\n- [x] done\n- [ ] open\n",
    );
    const plain = renderGfmLedgerAnsi(bytes, PLAIN_THEME);
    expect(plain).toContain("[x]");
    expect(plain).toContain("[ ]");
    expect(plain).not.toContain("\u001b[");

    const coloured = renderGfmLedgerAnsi("# Alpha\n", {
      colors: true,
      columns: 0,
    });
    expect(coloured).toContain("\u001b[");
  });

  test("parseAndRenderGfmLedger keeps the ledger and ANSI in one pass", () => {
    const result = parseAndRenderGfmLedger(NESTED, { theme: PLAIN_THEME });
    expect(result.roots).toHaveLength(3);
    expect(result.flat).toHaveLength(6);
    expect(result.ansi).toContain("parent one");
    expect(result.ansi).not.toContain("<table>");
    expect(result.ansi).not.toContain('type="checkbox"');
  });
});
