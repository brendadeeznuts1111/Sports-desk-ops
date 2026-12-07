/**
 * @file packages/ui/src/theme.ts
 * @description Dashboard theme preference (registry: `sd.primitive.theme-preference`).
 *
 * Dark is the default `:root` of tokens.generated.css; light is the opt-in
 * `:root[data-theme="light"]` override map generated from `design/tokens.toml`
 * `[themes.light]`, and high-contrast is the opt-in `:root[data-theme="high-contrast"]`
 * map design/variants.ts emits into desk.css from `[variants.themes.high-contrast]`.
 * With no stored preference nothing touches the DOM, so the dark default stays
 * byte-for-byte what it was. Every storage access is guarded: `localStorage` may be
 * missing (SSR, tests), throw (Safari private mode, sandboxed iframes, disabled
 * storage) or hold a value written by an older build.
 *
 * `initTheme()` is the single boot hook (src/dashboard/index.tsx), so it also restores
 * the stored desk density (`sd.primitive.density-preference`); unset = DOM untouched.
 */
import { initDensity } from "./density.ts";
import { HIGH_CONTRAST_SELECTOR } from "./design_variants.generated.ts";

/** The two themes the header toggle flips between. */
export const SD_THEMES = ["dark", "light"] as const;
/** Every selectable theme: the toggle pair plus the opt-in high-contrast variant. */
export const SD_THEME_VARIANTS = [...SD_THEMES, "high-contrast"] as const;
export type SdTheme = (typeof SD_THEME_VARIANTS)[number];

/** `:root[data-theme="high-contrast"]` (design/variants.ts; desk.css). */
export const HIGH_CONTRAST_THEME_SELECTOR = HIGH_CONTRAST_SELECTOR;

/** The theme rendered when nothing is stored (the generated `:root`). */
export const DEFAULT_THEME: SdTheme = "dark";
/** `localStorage` key; `sd-` keeps it inside the canonical SportsDesk Ops namespace. */
export const THEME_STORAGE_KEY = "sd-theme";
/**
 * Attribute the generated light selector keys on (`LIGHT_THEME_SELECTOR`,
 * `:root[data-theme="light"]`; tests/theme_toggle.test.tsx pins the match).
 */
export const THEME_ATTRIBUTE = "data-theme";

/** Minimal storage surface (a `Storage` or a test double). */
export type ThemeStorage = Pick<Storage, "getItem" | "setItem">;
/** Minimal root-element surface (`document.documentElement` or a test double). */
export type ThemeRoot = Pick<HTMLElement, "dataset">;

/** `value` when it is a known theme, otherwise `null` (unknown/legacy/empty values). */
export function parseTheme(value: unknown): SdTheme | null {
  return value === "dark" || value === "light" || value === "high-contrast"
    ? value
    : null;
}

/** The other theme of the toggle pair (high-contrast toggles back to dark). */
export const nextTheme = (theme: SdTheme): SdTheme =>
  theme === "dark" ? "light" : "dark";

/** `globalThis.localStorage`, or `null` when it is absent or its getter throws. */
export function defaultThemeStorage(): ThemeStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    // ignore: localStorage getter throws in restricted contexts
    return null;
  }
}

/** `document.documentElement`, or `null` outside a DOM (SSR, tests). */
export function defaultThemeRoot(): ThemeRoot | null {
  return typeof document === "undefined"
    ? null
    : (document.documentElement ?? null);
}

/** Stored preference, or `null` when unset, invalid, or storage is unusable. */
export function readStoredTheme(
  storage: ThemeStorage | null = defaultThemeStorage(),
): SdTheme | null {
  if (storage === null) return null;
  try {
    return parseTheme(storage.getItem(THEME_STORAGE_KEY));
  } catch {
    // ignore: storage access blocked or restricted
    return null;
  }
}

/** Persists `theme`; returns `false` (and keeps going) when storage is unusable. */
export function writeStoredTheme(
  theme: SdTheme,
  storage: ThemeStorage | null = defaultThemeStorage(),
): boolean {
  if (storage === null) return false;
  try {
    storage.setItem(THEME_STORAGE_KEY, theme);
    return true;
  } catch {
    // ignore: storage write blocked or quota exceeded
    return false;
  }
}

/**
 * Syncs `data-theme` on the root element. `null` removes the attribute, which is the
 * untouched dark default; a chosen theme is written explicitly.
 */
export function applyTheme(
  theme: SdTheme | null,
  root: ThemeRoot | null = defaultThemeRoot(),
): void {
  if (root === null) return;
  if (theme === null) delete root.dataset.theme;
  else root.dataset.theme = theme;
}

/** Theme currently rendered by `root` (`data-theme` when valid, otherwise dark). */
export function renderedTheme(
  root: ThemeRoot | null = defaultThemeRoot(),
): SdTheme {
  return parseTheme(root?.dataset.theme) ?? DEFAULT_THEME;
}

/**
 * Boot hook: applies a valid stored theme (and desk density) before first paint. With
 * no (or an invalid) stored value the DOM is left alone and the dark default renders.
 */
export function initTheme(
  storage: ThemeStorage | null = defaultThemeStorage(),
  root: ThemeRoot | null = defaultThemeRoot(),
): SdTheme {
  initDensity(storage, root);
  const stored = readStoredTheme(storage);
  if (stored !== null) applyTheme(stored, root);
  return stored ?? renderedTheme(root);
}

/** Applies and persists `theme`; returns whether the preference was persisted. */
export function setTheme(
  theme: SdTheme,
  storage: ThemeStorage | null = defaultThemeStorage(),
  root: ThemeRoot | null = defaultThemeRoot(),
): boolean {
  applyTheme(theme, root);
  return writeStoredTheme(theme, storage);
}

/** Click handler logic of `sd.panel.theme-toggle`: switches, applies and persists. */
export function toggleTheme(
  current: SdTheme,
  storage: ThemeStorage | null = defaultThemeStorage(),
  root: ThemeRoot | null = defaultThemeRoot(),
): { readonly theme: SdTheme; readonly persisted: boolean } {
  const theme = nextTheme(current);
  return { theme, persisted: setTheme(theme, storage, root) };
}
