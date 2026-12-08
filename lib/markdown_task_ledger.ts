/**
 * @file lib/markdown_task_ledger.ts
 * @description Native `Bun.markdown` GFM task ledger: extract nested task lists from the
 * renderer's own metadata and render the same document to ANSI, without hand-rolled GFM flags.
 *
 * Measured on the pin (`1.4.5+a7733435c`, 2026-12-08):
 *   - `tables`, `strikethrough` and `tasklists` default to `true`; only `headings` (ids) and
 *     `tagFilter` need opting in for this ledger, so {@link DESK_GFM_OPTIONS} stops re-sending
 *     the defaults.
 *   - `heading` meta carries `id` only when `headings: { ids: true }` is enabled, and
 *     `ListItemMeta` has no `id` at all: section ids come from the heading, item paths from
 *     `{depth, index}`.
 *   - `listItem` callbacks fire bottom-up, and returning `null` omits a nested item's rendered
 *     children from its parent's `children` string (measured: parent sees `"a"`, not `"ab"`), so
 *     each node's own text and its child nodes are captured independently.
 *   - `html`/`ansi`/`render` accept `Uint8Array`, `ArrayBufferLike` and `DataView` directly; no
 *     `TextDecoder` is needed for R2/CLI buffers.
 *
 * `int32` comes from the local `types/bun-int32.d.ts` augmentation until `@types/bun` exports it
 * (1.4.5 does not). The palette is resolved from `design/domain-branded-types.ts` (the
 * `UI_TOKENS` / `SLA_STATES` SSOT) and the ANSI theme from
 * {@link resolveCliAnsiTheme}, which never reads ambient `COLORFGBG`.
 */

import { markdown, type int32 } from "bun";

import { SLA_STATES, UI_TOKENS } from "../design/domain-branded-types.ts";
import { resolveCliAnsiTheme } from "./cli_markdown_renderer.ts";
import { Int32 } from "./int32.ts";

/** Exact input union of the pinned `Bun.markdown` renderers. */
export type MarkdownInput = Parameters<typeof markdown.html>[0];

/** Parser options: GFM defaults already apply; headings get ids for section metadata. */
export const DESK_GFM_OPTIONS: Bun.markdown.Options = Object.freeze({
  headings: Object.freeze({ ids: true, autolink: false }),
  tagFilter: true,
});

export interface TaskPaletteToken {
  /** Design-token name, e.g. `--sd-sla-fresh`. */
  readonly tokenName: string;
  /** The token's hex value from the generated SSOT. */
  readonly hex: string;
  /** `Bun.color(hex, "number")`, 0xRRGGBB. */
  readonly rgb24: int32;
}

export interface TaskPalette {
  readonly cliBg: TaskPaletteToken;
  readonly heading: TaskPaletteToken;
  readonly done: TaskPaletteToken;
  readonly open: TaskPaletteToken;
  readonly note: TaskPaletteToken;
}

const TOKEN_HEX: ReadonlyMap<string, string> = (() => {
  const byName = new Map<string, string>();
  for (const token of UI_TOKENS) byName.set(token.tokenName, token.hex);
  for (const state of SLA_STATES) byName.set(state.tokenName, state.fgHex);
  return byName;
})();

/**
 * Resolves a design token to its 24-bit colour, failing closed on a renamed or missing token
 * instead of rendering an unstyled ledger.
 */
export function resolveTaskPaletteToken(tokenName: string): TaskPaletteToken {
  const hex = TOKEN_HEX.get(tokenName);
  if (hex === undefined) {
    throw new Error(
      `ERR_MARKDOWN_TASK_TOKEN_UNKNOWN: ${tokenName} is not a UI_TOKENS/SLA_STATES token`,
    );
  }
  const packed = Bun.color(hex, "number");
  if (typeof packed !== "number") {
    throw new Error(`ERR_MARKDOWN_TASK_HEX_UNPARSABLE: ${tokenName} (${hex})`);
  }
  return Object.freeze({ tokenName, hex, rgb24: packed });
}

/** Deterministic CLI palette: dark shell surface, focus-blue heading, SLA states for tasks. */
export const DEFAULT_DESK_TASK_PALETTE: TaskPalette = Object.freeze({
  cliBg: resolveTaskPaletteToken("--sd-surface-card"),
  heading: resolveTaskPaletteToken("--sd-focus-ring"),
  done: resolveTaskPaletteToken("--sd-sla-fresh"),
  open: resolveTaskPaletteToken("--sd-sla-stale"),
  note: resolveTaskPaletteToken("--sd-text-secondary"),
});

export interface GfmTaskNode {
  /** Stable ledger key, `"<heading id>::<1-based index path>"`. */
  readonly metaKey: string;
  /** Native `HeadingMeta.id` of the enclosing section, or `"root"` before any heading. */
  readonly sectionKey: string;
  /** Native `HeadingMeta.level` (1–6), `0` before any heading. */
  readonly sectionLevel: int32;
  /** Native `ListItemMeta.depth`: `0` for top-level items. */
  readonly depth: int32;
  /** Native `ListItemMeta.index`: 0-based index within the parent list. */
  readonly index: int32;
  /** Native `ListItemMeta.ordered` from the parent list. */
  readonly ordered: boolean;
  /** Native `ListItemMeta.checked`, `null` when the item is not a GFM task. */
  readonly checked: boolean | null;
  /** The item's own text (nested item text is captured on `children`, not here). */
  readonly text: string;
  /** Palette token used for this item (`done` / `open` / `note`). */
  readonly tokenName: string;
  readonly tokenRgb24: int32;
  readonly children: readonly GfmTaskNode[];
}

export interface GfmTaskLedger {
  /** Top-level items, document order. */
  readonly roots: readonly GfmTaskNode[];
  /** Pre-order flattening of {@link roots}. */
  readonly flat: readonly GfmTaskNode[];
}

export interface GfmTaskLedgerOptions {
  readonly palette?: TaskPalette;
  readonly parserOptions?: Bun.markdown.Options;
}

interface RawTaskNode {
  readonly sectionKey: string;
  readonly sectionLevel: int32;
  readonly depth: int32;
  readonly index: int32;
  readonly ordered: boolean;
  readonly checked: boolean | null;
  readonly text: string;
  readonly children: RawTaskNode[];
}

const ZERO: int32 = 0;

function finalizeNodes(
  nodes: readonly RawTaskNode[],
  parentPath: string,
  palette: TaskPalette,
): GfmTaskNode[] {
  return nodes.map((node) => {
    const segment = String(Number(node.index) + 1);
    const path = parentPath === "" ? segment : `${parentPath}.${segment}`;
    const token =
      node.checked === true
        ? palette.done
        : node.checked === false
          ? palette.open
          : palette.note;
    return {
      metaKey: `${node.sectionKey}::${path}`,
      sectionKey: node.sectionKey,
      sectionLevel: node.sectionLevel,
      depth: node.depth,
      index: node.index,
      ordered: node.ordered,
      checked: node.checked,
      text: node.text,
      tokenName: token.tokenName,
      tokenRgb24: token.rgb24,
      children: finalizeNodes(node.children, path, palette),
    };
  });
}

function flatten(nodes: readonly GfmTaskNode[]): GfmTaskNode[] {
  const flat: GfmTaskNode[] = [];
  for (const node of nodes) {
    flat.push(node);
    flat.push(...flatten(node.children));
  }
  return flat;
}

/**
 * Extracts the GFM task hierarchy using only native callback metadata.
 *
 * Children fire before parents (measured), so a parent pops the items accumulated one depth
 * below it; a leftover item after the render means the callback contract broke, and that fails
 * closed instead of silently dropping tasks.
 */
export function extractGfmTaskLedger(
  input: MarkdownInput,
  options: GfmTaskLedgerOptions = {},
): GfmTaskLedger {
  const pendingByDepth = new Map<number, RawTaskNode[]>();
  const rawRoots: RawTaskNode[] = [];
  let sectionKey = "root";
  let sectionLevel: int32 = ZERO;

  const callbacks: Bun.markdown.RenderCallbacks = {
    heading(_children, meta) {
      const level = Int32.checked(meta.level, "markdown heading level");
      if (level < 1 || level > 6) {
        throw new RangeError(
          `ERR_MARKDOWN_TASK_HEADING_LEVEL: ${level} is outside 1..6`,
        );
      }
      sectionKey = meta.id ?? "root";
      sectionLevel = level;
      return null;
    },
    listItem(children, meta) {
      const depth = Int32.checked(meta.depth, "markdown list item depth");
      const index = Int32.checked(meta.index, "markdown list item index");
      if (depth < 0 || index < 0) {
        throw new RangeError(
          `ERR_MARKDOWN_TASK_LIST_META: depth ${depth}, index ${index} must be non-negative`,
        );
      }
      const attached = pendingByDepth.get(Number(depth) + 1) ?? [];
      pendingByDepth.delete(Number(depth) + 1);
      const node: RawTaskNode = {
        sectionKey,
        sectionLevel,
        depth,
        index,
        ordered: meta.ordered,
        checked: typeof meta.checked === "boolean" ? meta.checked : null,
        text: children.trim(),
        children: attached,
      };
      if (depth === ZERO) {
        rawRoots.push(node);
      } else {
        const siblings = pendingByDepth.get(Number(depth)) ?? [];
        siblings.push(node);
        pendingByDepth.set(Number(depth), siblings);
      }
      return null;
    },
  };

  // trusted-markdown: the render() output is discarded; only heading/listItem metadata is consumed.
  markdown.render(input, callbacks, options.parserOptions ?? DESK_GFM_OPTIONS);

  for (const [depth, orphans] of pendingByDepth) {
    if (orphans.length > 0) {
      throw new Error(
        `ERR_MARKDOWN_TASK_ORPHAN_CHILD: ${orphans.length} item(s) at depth ${depth} never found a parent`,
      );
    }
  }

  const roots = finalizeNodes(
    rawRoots,
    "",
    options.palette ?? DEFAULT_DESK_TASK_PALETTE,
  );
  return { roots, flat: flatten(roots) };
}

/** Native ANSI render, using the deterministic CLI theme unless one is supplied. */
export function renderGfmLedgerAnsi(
  input: MarkdownInput,
  theme: Bun.markdown.AnsiTheme = resolveCliAnsiTheme(),
): string {
  return markdown.ansi(input, theme);
}

/**
 * Extracts the task ledger and renders the same document to ANSI in one pass. The two outputs
 * come from the same input; string and raw binary buffers are accepted alike.
 */
export function parseAndRenderGfmLedger(
  input: MarkdownInput,
  options: GfmTaskLedgerOptions & {
    readonly theme?: Bun.markdown.AnsiTheme;
  } = {},
): GfmTaskLedger & { readonly ansi: string } {
  const ledger = extractGfmTaskLedger(input, options);
  return {
    ...ledger,
    ansi: renderGfmLedgerAnsi(input, options.theme ?? resolveCliAnsiTheme()),
  };
}
