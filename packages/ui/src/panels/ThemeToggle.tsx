/**
 * @file packages/ui/src/panels/ThemeToggle.tsx
 * @description Header theme switch (registry: `sd.panel.theme-toggle`). A single
 * `aria-pressed` button: pressed = light. Colours come from `toggleChip()` (tokens
 * only), so the control re-skins with the theme it selects.
 */
import type React from "react";
import { useState } from "react";
import { chipBox, toggleChip } from "../style_primitives.ts";
import {
  type SdTheme,
  type ThemeRoot,
  type ThemeStorage,
  defaultThemeRoot,
  defaultThemeStorage,
  nextTheme,
  readStoredTheme,
  renderedTheme,
  toggleTheme,
} from "../theme.ts";

export interface ThemeToggleProps {
  /** Overrides the initial theme (otherwise: stored preference, then the DOM, then dark). */
  readonly initialTheme?: SdTheme;
  /** Called after each switch with the new theme. */
  readonly onChange?: (theme: SdTheme) => void;
  /** Test seams; default to `localStorage` / `document.documentElement`. */
  readonly storage?: ThemeStorage | null;
  readonly root?: ThemeRoot | null;
}

const LABEL: Record<SdTheme, string> = {
  dark: "Dark",
  light: "Light",
  "high-contrast": "High contrast",
};
const ICON: Record<SdTheme, string> = {
  dark: "☾",
  light: "☀",
  "high-contrast": "◐",
};

/** `chipBox()` (md, comfortable) + the toggle's font, line height and cursor. */
const baseStyle: React.CSSProperties = {
  ...chipBox(),
  fontFamily: "var(--sd-font-sans)",
  lineHeight: 1.4,
  cursor: "pointer",
};

export function ThemeToggle({
  initialTheme,
  onChange,
  storage,
  root,
}: ThemeToggleProps): React.ReactElement {
  const store = storage === undefined ? defaultThemeStorage() : storage;
  const el = root === undefined ? defaultThemeRoot() : root;
  const [theme, setThemeState] = useState<SdTheme>(
    () => initialTheme ?? readStoredTheme(store) ?? renderedTheme(el),
  );
  const target = nextTheme(theme);
  return (
    <button
      type="button"
      data-theme-toggle={theme}
      aria-pressed={theme === "light"}
      aria-label={`Switch to ${target} theme`}
      title={`${LABEL[theme]} theme (click for ${target})`}
      style={{ ...baseStyle, ...toggleChip(theme === "light") }}
      onClick={() => {
        const next = toggleTheme(theme, store, el).theme;
        setThemeState(next);
        onChange?.(next);
      }}
    >
      <span aria-hidden="true">{ICON[theme]}</span>
      {LABEL[theme]}
    </button>
  );
}
