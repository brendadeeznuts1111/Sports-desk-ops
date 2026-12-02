/**
 * @file tests/theme_toggle.test.tsx
 * @description `sd.primitive.theme-preference` (packages/ui/src/theme.ts) and
 * `sd.panel.theme-toggle` (ThemeToggle.tsx): dark default untouched when nothing is
 * stored, light/dark toggling, localStorage persistence, invalid/unavailable storage
 * fallbacks, and `data-theme` sync on the root element.
 */
import { afterEach, describe, expect, test } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ThemeToggle } from "../packages/ui/src/panels/ThemeToggle.tsx";
import * as uiBarrel from "../packages/ui/src/index.ts";
import {
  DEFAULT_THEME,
  SD_THEMES,
  THEME_ATTRIBUTE,
  THEME_STORAGE_KEY,
  type ThemeRoot,
  type ThemeStorage,
  applyTheme,
  defaultThemeRoot,
  defaultThemeStorage,
  initTheme,
  nextTheme,
  parseTheme,
  readStoredTheme,
  renderedTheme,
  setTheme,
  toggleTheme,
  writeStoredTheme,
} from "../packages/ui/src/theme.ts";
import { LIGHT_THEME_SELECTOR } from "../packages/ui/src/tokens.registry.generated.ts";

/** In-memory Storage double. */
function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  const storage: ThemeStorage = {
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, String(v)),
  };
  return { storage, data };
}

/** Storage that throws like Safari private mode / disabled storage. */
const throwingStorage: ThemeStorage = {
  getItem: () => {
    throw new DOMException("denied", "SecurityError");
  },
  setItem: () => {
    throw new DOMException("quota", "QuotaExceededError");
  },
};

/** Root-element double: `dataset` behaves like DOMStringMap for set/delete. */
const fakeRoot = (theme?: string): ThemeRoot & { dataset: DOMStringMap } => ({
  dataset: (theme === undefined ? {} : { theme }) as DOMStringMap,
});

describe("theme contract", () => {
  test("dark is the default and the two themes are dark/light", () => {
    expect(DEFAULT_THEME).toBe("dark");
    expect(SD_THEMES).toEqual(["dark", "light"]);
    expect(THEME_STORAGE_KEY).toBe("sd-theme");
  });

  test("the toggled attribute is the one the generated light selector keys on", () => {
    expect(LIGHT_THEME_SELECTOR).toBe(':root[data-theme="light"]');
    expect(LIGHT_THEME_SELECTOR).toContain(`[${THEME_ATTRIBUTE}="light"]`);
  });

  test("parseTheme accepts only dark/light", () => {
    expect(parseTheme("dark")).toBe("dark");
    expect(parseTheme("light")).toBe("light");
    for (const bad of ["", "Light", "DARK", "blue", "auto", null, undefined, 1])
      expect(parseTheme(bad)).toBeNull();
  });

  test("nextTheme flips", () => {
    expect(nextTheme("dark")).toBe("light");
    expect(nextTheme("light")).toBe("dark");
  });
});

describe("default dark stays untouched", () => {
  test("initTheme with nothing stored leaves the root element alone", () => {
    const { storage, data } = memoryStorage();
    const root = fakeRoot();
    expect(initTheme(storage, root)).toBe("dark");
    expect("theme" in root.dataset).toBe(false);
    expect(data.size).toBe(0);
  });

  test("initTheme with an invalid stored value leaves the root alone and reports dark", () => {
    const { storage } = memoryStorage({ [THEME_STORAGE_KEY]: "neon" });
    const root = fakeRoot();
    expect(initTheme(storage, root)).toBe("dark");
    expect("theme" in root.dataset).toBe(false);
  });

  test("initTheme with unavailable storage (null or throwing) leaves the root alone", () => {
    for (const storage of [null, throwingStorage]) {
      const root = fakeRoot();
      expect(initTheme(storage, root)).toBe("dark");
      expect("theme" in root.dataset).toBe(false);
    }
  });

  test("outside a DOM every helper is a safe no-op", () => {
    expect(defaultThemeRoot()).toBeNull();
    expect(() => applyTheme("light", null)).not.toThrow();
    expect(renderedTheme(null)).toBe("dark");
    expect(initTheme(null, null)).toBe("dark");
  });
});

describe("persistence", () => {
  test("a stored light preference is applied before first paint", () => {
    const { storage } = memoryStorage({ [THEME_STORAGE_KEY]: "light" });
    const root = fakeRoot();
    expect(initTheme(storage, root)).toBe("light");
    expect(root.dataset.theme).toBe("light");
  });

  test("a stored dark preference is applied explicitly", () => {
    const { storage } = memoryStorage({ [THEME_STORAGE_KEY]: "dark" });
    const root = fakeRoot();
    expect(initTheme(storage, root)).toBe("dark");
    expect(root.dataset.theme).toBe("dark");
  });

  test("read/write round-trip under the sd-theme key", () => {
    const { storage, data } = memoryStorage();
    expect(readStoredTheme(storage)).toBeNull();
    expect(writeStoredTheme("light", storage)).toBe(true);
    expect(data.get(THEME_STORAGE_KEY)).toBe("light");
    expect(readStoredTheme(storage)).toBe("light");
  });

  test("throwing storage reads as null and writes report false without throwing", () => {
    expect(readStoredTheme(throwingStorage)).toBeNull();
    expect(writeStoredTheme("light", throwingStorage)).toBe(false);
    expect(readStoredTheme(null)).toBeNull();
    expect(writeStoredTheme("dark", null)).toBe(false);
  });
});

describe("toggle + DOM attribute sync", () => {
  test("toggleTheme dark → light → dark syncs data-theme and persists each step", () => {
    const { storage, data } = memoryStorage();
    const root = fakeRoot();
    const a = toggleTheme("dark", storage, root);
    expect(a).toEqual({ theme: "light", persisted: true });
    expect(root.dataset.theme).toBe("light");
    expect(data.get(THEME_STORAGE_KEY)).toBe("light");
    const b = toggleTheme(a.theme, storage, root);
    expect(b).toEqual({ theme: "dark", persisted: true });
    expect(root.dataset.theme).toBe("dark");
    expect(data.get(THEME_STORAGE_KEY)).toBe("dark");
    expect(renderedTheme(root)).toBe("dark");
  });

  test("toggling still re-skins the page when storage is unavailable", () => {
    const root = fakeRoot();
    expect(toggleTheme("dark", throwingStorage, root)).toEqual({
      theme: "light",
      persisted: false,
    });
    expect(root.dataset.theme).toBe("light");
  });

  test("applyTheme(null) restores the attribute-free dark default", () => {
    const root = fakeRoot("light");
    applyTheme(null, root);
    expect("theme" in root.dataset).toBe(false);
    expect(renderedTheme(root)).toBe("dark");
  });

  test("setTheme writes both the attribute and the preference", () => {
    const { storage, data } = memoryStorage();
    const root = fakeRoot();
    expect(setTheme("light", storage, root)).toBe(true);
    expect(root.dataset.theme).toBe("light");
    expect(data.get(THEME_STORAGE_KEY)).toBe("light");
  });

  test("renderedTheme ignores an invalid attribute value", () => {
    expect(renderedTheme(fakeRoot("sepia"))).toBe("dark");
    expect(renderedTheme(fakeRoot("light"))).toBe("light");
  });
});

describe("defaultThemeStorage fallbacks", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  afterEach(() => {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
  });

  test("returns null when the localStorage getter throws", () => {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("denied", "SecurityError");
      },
    });
    expect(defaultThemeStorage()).toBeNull();
    expect(readStoredTheme()).toBeNull();
    expect(writeStoredTheme("light")).toBe(false);
  });

  test("uses globalThis.localStorage when present", () => {
    const { storage, data } = memoryStorage({ [THEME_STORAGE_KEY]: "light" });
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: storage,
    });
    expect(defaultThemeStorage()).toBe(storage);
    expect(readStoredTheme()).toBe("light");
    expect(writeStoredTheme("dark")).toBe(true);
    expect(data.get(THEME_STORAGE_KEY)).toBe("dark");
  });
});

describe("ThemeToggle markup (sd.panel.theme-toggle)", () => {
  const render = (props: React.ComponentProps<typeof ThemeToggle>) =>
    renderToStaticMarkup(React.createElement(ThemeToggle, props));

  test("defaults to dark with nothing stored: unpressed, offers light", () => {
    const html = render({ storage: memoryStorage().storage, root: fakeRoot() });
    expect(html).toContain('type="button"');
    expect(html).toContain('data-theme-toggle="dark"');
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain('aria-label="Switch to light theme"');
    expect(html).toContain(">Dark</button>");
  });

  test("reflects a stored light preference: pressed, offers dark", () => {
    const html = render({
      storage: memoryStorage({ [THEME_STORAGE_KEY]: "light" }).storage,
      root: fakeRoot(),
    });
    expect(html).toContain('data-theme-toggle="light"');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('aria-label="Switch to dark theme"');
  });

  test("falls back to the DOM attribute, then dark, when storage is unusable", () => {
    expect(
      render({ storage: throwingStorage, root: fakeRoot("light") }),
    ).toContain('data-theme-toggle="light"');
    expect(render({ storage: null, root: null })).toContain(
      'data-theme-toggle="dark"',
    );
  });

  test("initialTheme overrides storage", () => {
    const html = render({
      initialTheme: "light",
      storage: memoryStorage({ [THEME_STORAGE_KEY]: "dark" }).storage,
      root: fakeRoot(),
    });
    expect(html).toContain('aria-pressed="true"');
  });

  test("styles are tokens only: no raw hex or rgba(), icon is decorative", () => {
    for (const html of [
      render({ initialTheme: "dark", storage: null, root: null }),
      render({ initialTheme: "light", storage: null, root: null }),
    ]) {
      expect(html).not.toMatch(/#[0-9a-f]{3,8}\b/iu);
      expect(html).not.toMatch(/\b(?:rgba?|hsla?)\(\s*\d/u);
      expect(html).toContain("var(--sd-");
      expect(html).toContain('<span aria-hidden="true">');
    }
  });

  test("is exported from the package barrel with the theme helpers", () => {
    expect(uiBarrel.ThemeToggle).toBe(ThemeToggle);
    expect(uiBarrel.initTheme).toBe(initTheme);
    expect(uiBarrel.THEME_STORAGE_KEY).toBe("sd-theme");
  });

  test("the App header renders the toggle in the status cluster", () => {
    const html = renderToStaticMarkup(React.createElement(uiBarrel.App));
    const status = /<div class="sd-header-status">([\s\S]*?)<\/div>/u.exec(
      html,
    )?.[1];
    expect(status).toContain('data-theme-toggle="dark"');
  });
});
