/// <reference lib="dom" />
/**
 * @file src/dashboard/quick_search_wire.ts
 * @description `/` command-palette overlay for the pinned Bun declaration
 * index. The hydrator exposes zero-copy typed columns; the DOM rows are
 * preallocated and the hash change listener is the sole selection render sink.
 */

import {
  hydrateSearchIndex,
  loadSearchIndex,
  type HydratedSearchIndex,
} from "@sportsdesk-ops/ui/search-index-hydrator";
import {
  encodeSearchIndexHash,
  findSearchIndexSelection,
  parseSearchIndexHash,
  type SearchIndexSelection,
} from "@sportsdesk-ops/ui/search-index-hash";

export const DEFAULT_QUICK_SEARCH_RESULTS = 24;
export const ERR_QUICK_SEARCH_SELECTION_INVALID =
  "ERR_QUICK_SEARCH_SELECTION_INVALID";

export interface QuickSearchController {
  open(): void;
  close(): void;
  destroy(): void;
  isOpen(): boolean;
  isHydrated(): boolean;
}

export interface InstallQuickSearchOptions {
  readonly doc?: Document | undefined;
  readonly win?: Window | undefined;
  readonly assetBaseUrl?: string | URL | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly maxResults?: number | undefined;
}

interface QuickSearchWindow {
  readonly location: { hash: string };
  addEventListener(
    type: "keydown" | "hashchange",
    listener: EventListener,
  ): void;
  removeEventListener(
    type: "keydown" | "hashchange",
    listener: EventListener,
  ): void;
}

interface QuickSearchElements {
  readonly backdrop: HTMLDivElement;
  readonly dialog: HTMLElement;
  readonly input: HTMLInputElement;
  readonly status: HTMLElement;
  readonly rows: readonly HTMLLIElement[];
  readonly labels: readonly HTMLSpanElement[];
  readonly crumbs: readonly HTMLSpanElement[];
  readonly selectionPanel: HTMLElement;
  readonly selectionLabel: HTMLElement;
  readonly selectionCrumb: HTMLElement;
  readonly selectionLine: HTMLElement;
  readonly selectionLink: HTMLAnchorElement;
  readonly selectionClose: HTMLButtonElement;
}

const INSTALL_SYMBOL = Symbol.for("sportsdesk.quick-search.controller");

function element<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  className: string,
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  node.className = className;
  return node;
}

function createElements(
  doc: Document,
  maxResults: number,
): QuickSearchElements {
  const backdrop = element(doc, "div", "sd-qs-backdrop");
  backdrop.hidden = true;

  const dialog = element(doc, "section", "sd-qs-dialog");
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");
  dialog.setAttribute("aria-label", "Bun API quick search");

  const input = element(doc, "input", "sd-qs-input");
  input.type = "search";
  input.placeholder = "Search Bun symbols…";
  input.autocomplete = "off";
  input.spellcheck = false;
  input.setAttribute("aria-label", "Search Bun symbols");
  input.setAttribute("role", "combobox");
  input.setAttribute("aria-expanded", "true");
  input.setAttribute("aria-controls", "sd-qs-results");

  const status = element(doc, "div", "sd-qs-status");
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");

  const list = element(doc, "ol", "sd-qs-results");
  list.id = "sd-qs-results";
  list.setAttribute("role", "listbox");

  const rows: HTMLLIElement[] = [];
  const labels: HTMLSpanElement[] = [];
  const crumbs: HTMLSpanElement[] = [];
  for (let index = 0; index < maxResults; index += 1) {
    const row = element(doc, "li", "sd-qs-row");
    row.id = `sd-qs-row-${index}`;
    row.setAttribute("role", "option");
    row.setAttribute("aria-selected", "false");
    row.hidden = true;
    const label = element(doc, "span", "sd-qs-label");
    const crumb = element(doc, "span", "sd-qs-crumb");
    row.append(label, crumb);
    list.append(row);
    rows.push(row);
    labels.push(label);
    crumbs.push(crumb);
  }

  const hint = element(doc, "div", "sd-qs-hint");
  hint.textContent = "↑↓ navigate · Enter select · Esc close";

  dialog.append(input, status, list, hint);

  const selectionPanel = element(doc, "aside", "sd-qs-selection");
  selectionPanel.hidden = true;
  selectionPanel.setAttribute("aria-label", "Selected Bun API symbol");
  const selectionLabel = element(doc, "strong", "sd-qs-selection-label");
  const selectionCrumb = element(doc, "code", "sd-qs-selection-crumb");
  const selectionLine = element(doc, "span", "sd-qs-selection-line");
  const selectionLink = element(doc, "a", "sd-qs-selection-link");
  selectionLink.textContent = "Open pinned blob ↗";
  selectionLink.target = "_blank";
  selectionLink.rel = "noopener noreferrer";
  const selectionClose = element(doc, "button", "sd-qs-selection-close");
  selectionClose.type = "button";
  selectionClose.setAttribute("aria-label", "Dismiss selected symbol");
  selectionClose.textContent = "×";
  selectionPanel.append(
    selectionLabel,
    selectionCrumb,
    selectionLine,
    selectionLink,
    selectionClose,
  );

  backdrop.append(dialog);
  doc.body.append(backdrop, selectionPanel);

  return {
    backdrop,
    dialog,
    input,
    status,
    rows,
    labels,
    crumbs,
    selectionPanel,
    selectionLabel,
    selectionCrumb,
    selectionLine,
    selectionLink,
    selectionClose,
  };
}

/** Select one row without allocating during the filter loop. */
export function selectionAt(
  index: HydratedSearchIndex,
  entryIndex: number,
): SearchIndexSelection {
  return {
    symbol: index.manifest.symbols[entryIndex]!,
    leafPath: index.manifest.leafPaths[entryIndex]!,
    line: index.lines[entryIndex]!,
  };
}

/** Populate `out` with matching row indexes and return the visible count. */
export function filterSearchIndex(
  index: HydratedSearchIndex,
  query: string,
  out: Uint32Array,
): number {
  const folded = query.trim().toLowerCase();
  let count = 0;
  for (
    let entryIndex = 0;
    entryIndex < index.manifest.rowCount && count < out.length;
    entryIndex += 1
  ) {
    if (
      folded !== "" &&
      !index.manifest.searchFolded[entryIndex]!.includes(folded)
    ) {
      continue;
    }
    out[count] = entryIndex;
    count += 1;
  }
  return count;
}

/**
 * Write only the hash. Validation is against the hydrated index, and the
 * hashchange listener is responsible for every DOM update.
 */
export function commitSelection(
  win: Pick<QuickSearchWindow, "location">,
  index: HydratedSearchIndex,
  selection: SearchIndexSelection,
): boolean {
  const entryIndex = findSearchIndexSelection(index, selection);
  if (entryIndex < 0) {
    throw new RangeError(
      `${ERR_QUICK_SEARCH_SELECTION_INVALID}: selection is not in the hydrated index`,
    );
  }
  const next = encodeSearchIndexHash(selection);
  if (win.location.hash === next) return false;
  win.location.hash = next;
  return true;
}

export async function installQuickSearch(
  options: InstallQuickSearchOptions = {},
): Promise<QuickSearchController> {
  const doc = options.doc ?? document;
  const win = (options.win ?? window) as unknown as QuickSearchWindow;
  const existing = (win as unknown as Record<PropertyKey, unknown>)[
    INSTALL_SYMBOL
  ];
  if (existing !== undefined) return existing as QuickSearchController;

  const maxResults = Math.max(
    1,
    Math.min(100, options.maxResults ?? DEFAULT_QUICK_SEARCH_RESULTS),
  );
  const elements = createElements(doc, maxResults);
  const resultIndexes = new Uint32Array(maxResults);
  let index: HydratedSearchIndex | null = null;
  let visibleCount = 0;
  let activeIndex = -1;
  let destroyed = false;

  const updateActive = (next: number): void => {
    if (visibleCount === 0) {
      activeIndex = -1;
    } else {
      activeIndex = Math.max(0, Math.min(next, visibleCount - 1));
    }
    for (let rowIndex = 0; rowIndex < visibleCount; rowIndex += 1) {
      const active = rowIndex === activeIndex;
      elements.rows[rowIndex]!.classList.toggle("is-active", active);
      elements.rows[rowIndex]!.setAttribute(
        "aria-selected",
        active ? "true" : "false",
      );
    }
    if (activeIndex >= 0) {
      elements.input.setAttribute(
        "aria-activedescendant",
        `sd-qs-row-${activeIndex}`,
      );
    } else {
      elements.input.removeAttribute("aria-activedescendant");
    }
  };

  const runFilter = (query: string): void => {
    if (index === null) {
      visibleCount = 0;
      activeIndex = -1;
      for (const row of elements.rows) row.hidden = true;
      return;
    }
    visibleCount = filterSearchIndex(index, query, resultIndexes);
    for (let rowIndex = 0; rowIndex < visibleCount; rowIndex += 1) {
      const entryIndex = resultIndexes[rowIndex]!;
      elements.labels[rowIndex]!.textContent =
        index.manifest.symbols[entryIndex]!;
      elements.crumbs[rowIndex]!.textContent =
        index.manifest.leafPaths[entryIndex]!;
      elements.rows[rowIndex]!.hidden = false;
    }
    for (let rowIndex = visibleCount; rowIndex < maxResults; rowIndex += 1) {
      elements.rows[rowIndex]!.hidden = true;
    }
    elements.status.textContent =
      visibleCount === 0
        ? "No matching symbols"
        : `${visibleCount} match${visibleCount === 1 ? "" : "es"}`;
    updateActive(0);
  };

  const close = (): void => {
    elements.backdrop.hidden = true;
    doc.body.classList.remove("sd-qs-open");
    elements.input.blur();
  };

  const open = (): void => {
    if (destroyed) return;
    elements.backdrop.hidden = false;
    doc.body.classList.add("sd-qs-open");
    elements.input.value = "";
    runFilter("");
    elements.input.focus();
  };

  const hideSelection = (): void => {
    elements.selectionPanel.hidden = true;
  };

  const renderSelection = (): void => {
    if (index === null) {
      hideSelection();
      return;
    }
    const selection = parseSearchIndexHash(win.location.hash);
    if (selection === null) {
      hideSelection();
      return;
    }
    const entryIndex = findSearchIndexSelection(index, selection);
    if (entryIndex < 0) {
      hideSelection();
      return;
    }
    elements.selectionLabel.textContent = index.manifest.symbols[entryIndex]!;
    elements.selectionCrumb.textContent = index.manifest.leafPaths[entryIndex]!;
    elements.selectionLine.textContent = `L${index.lines[entryIndex]!}`;
    elements.selectionLink.href = index.manifest.blobUrls[entryIndex]!;
    elements.selectionPanel.hidden = false;
  };

  const selectRow = (rowIndex: number): void => {
    if (index === null || rowIndex < 0 || rowIndex >= visibleCount) return;
    const entryIndex = resultIndexes[rowIndex]!;
    try {
      commitSelection(win, index, selectionAt(index, entryIndex));
      close();
      if (
        win.location.hash ===
        encodeSearchIndexHash(selectionAt(index, entryIndex))
      ) {
        renderSelection();
      }
    } catch (error) {
      elements.status.textContent =
        error instanceof Error ? error.message : String(error);
    }
  };

  const globalKeydown = (event: Event): void => {
    const keyboard = event as KeyboardEvent;
    if (keyboard.key === "Escape" && !elements.backdrop.hidden) {
      keyboard.preventDefault();
      close();
      return;
    }
    const target = keyboard.target;
    const editing =
      target instanceof Element &&
      (target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        (target as HTMLElement).isContentEditable);
    if (editing) return;
    if (
      keyboard.key === "/" &&
      !keyboard.metaKey &&
      !keyboard.ctrlKey &&
      !keyboard.altKey
    ) {
      keyboard.preventDefault();
      open();
      return;
    }
    if (
      keyboard.key.toLowerCase() === "k" &&
      (keyboard.metaKey || keyboard.ctrlKey)
    ) {
      keyboard.preventDefault();
      open();
    }
  };

  const inputKeydown = (event: Event): void => {
    const keyboard = event as KeyboardEvent;
    if (keyboard.key === "Escape") {
      keyboard.preventDefault();
      close();
      return;
    }
    if (keyboard.key === "ArrowDown") {
      keyboard.preventDefault();
      updateActive(activeIndex + 1);
      return;
    }
    if (keyboard.key === "ArrowUp") {
      keyboard.preventDefault();
      updateActive(activeIndex - 1);
      return;
    }
    if (keyboard.key === "Enter" && activeIndex >= 0) {
      keyboard.preventDefault();
      selectRow(activeIndex);
    }
  };

  const input = (): void => {
    runFilter(elements.input.value);
  };

  const rowClick = (event: Event): void => {
    const row = (event.target as Element | null)?.closest<HTMLLIElement>(
      ".sd-qs-row",
    );
    if (row === null || row === undefined) return;
    const rowIndex = Number(row.id.slice("sd-qs-row-".length));
    if (Number.isInteger(rowIndex)) selectRow(rowIndex);
  };

  const backdropClick = (event: Event): void => {
    if (event.target === elements.backdrop) close();
  };

  const hashchange = (): void => {
    renderSelection();
  };

  const selectionCloseClick = (): void => {
    hideSelection();
  };

  win.addEventListener("keydown", globalKeydown);
  win.addEventListener("hashchange", hashchange);
  elements.input.addEventListener("input", input);
  elements.input.addEventListener("keydown", inputKeydown);
  elements.dialog.addEventListener("click", rowClick);
  elements.backdrop.addEventListener("click", backdropClick);
  elements.selectionClose.addEventListener("click", selectionCloseClick);

  const controller: QuickSearchController = {
    open,
    close,
    isOpen: () => !elements.backdrop.hidden,
    isHydrated: () => index !== null,
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      win.removeEventListener("keydown", globalKeydown);
      win.removeEventListener("hashchange", hashchange);
      elements.input.removeEventListener("input", input);
      elements.input.removeEventListener("keydown", inputKeydown);
      elements.dialog.removeEventListener("click", rowClick);
      elements.backdrop.removeEventListener("click", backdropClick);
      elements.selectionClose.removeEventListener("click", selectionCloseClick);
      elements.backdrop.remove();
      elements.selectionPanel.remove();
      delete (win as unknown as Record<PropertyKey, unknown>)[INSTALL_SYMBOL];
    },
  };
  (win as unknown as Record<PropertyKey, unknown>)[INSTALL_SYMBOL] = controller;

  elements.status.textContent = "Loading search index…";
  try {
    index = await loadSearchIndex({
      baseUrl:
        options.assetBaseUrl ??
        (typeof doc.baseURI === "string" ? doc.baseURI : undefined),
      fetchImpl: options.fetchImpl,
    });
    elements.status.textContent = `${index.manifest.rowCount} indexed symbols`;
    renderSelection();
    runFilter("");
  } catch (error) {
    elements.status.textContent =
      error instanceof Error ? error.message : String(error);
  }

  return controller;
}

export { hydrateSearchIndex };
