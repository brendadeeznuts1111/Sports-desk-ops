/**
 * @file packages/ui/src/density.ts
 * @description Desk density preference (registry: `sd.primitive.density-preference`).
 *
 * `comfortable` is the shipped literal desk geometry and the default; `compact` is the
 * opt-in `:root[data-density="compact"]` block that design/variants.ts emits into
 * desk.css from `design/tokens.toml` `[variants.density]`. With no stored preference
 * nothing touches the DOM, so the default render stays byte-for-byte what it was.
 *
 * Pure: no globals. Callers pass the storage and root (theme.ts `initTheme()` passes
 * `localStorage` / `document.documentElement` at boot); every storage access is
 * guarded, because storage may be missing, throw, or hold a value from another build.
 */
import {
  DEFAULT_DENSITY,
  DENSITIES,
  DENSITY_ATTRIBUTE,
  type Density,
} from "./design_variants.generated.ts";

export { DEFAULT_DENSITY, DENSITIES, DENSITY_ATTRIBUTE, type Density };

/** `localStorage` key; `sd-` keeps it inside the canonical `--sd-` namespace. */
export const DENSITY_STORAGE_KEY = "sd-density";

/** Minimal storage surface (a `Storage` or a test double). */
export type DensityStorage = Pick<Storage, "getItem" | "setItem">;
/** Minimal root-element surface (`document.documentElement` or a test double). */
export type DensityRoot = Pick<HTMLElement, "dataset">;

/** `value` when it is a known density, otherwise `null`. */
export function parseDensity(value: unknown): Density | null {
  return value === "comfortable" || value === "compact" ? value : null;
}

/** The other density. */
export const nextDensity = (density: Density): Density =>
  density === "comfortable" ? "compact" : "comfortable";

/** Stored preference, or `null` when unset, invalid, or storage is unusable. */
export function readStoredDensity(
  storage: DensityStorage | null,
): Density | null {
  if (storage === null) return null;
  try {
    return parseDensity(storage.getItem(DENSITY_STORAGE_KEY));
  } catch {
    // ignore: storage access blocked or restricted
    return null;
  }
}

/** Persists `density`; returns `false` (and keeps going) when storage is unusable. */
export function writeStoredDensity(
  density: Density,
  storage: DensityStorage | null,
): boolean {
  if (storage === null) return false;
  try {
    storage.setItem(DENSITY_STORAGE_KEY, density);
    return true;
  } catch {
    // ignore: storage write blocked or quota exceeded
    return false;
  }
}

/**
 * Syncs `data-density` on the root. `null` removes the attribute (the untouched
 * comfortable default); a chosen density is written explicitly.
 */
export function applyDensity(
  density: Density | null,
  root: DensityRoot | null,
): void {
  if (root === null) return;
  if (density === null) delete root.dataset.density;
  else root.dataset.density = density;
}

/** Density currently rendered by `root` (`data-density` when valid, else comfortable). */
export function renderedDensity(root: DensityRoot | null): Density {
  return parseDensity(root?.dataset.density) ?? DEFAULT_DENSITY;
}

/** Boot hook: applies a valid stored preference; otherwise leaves the DOM alone. */
export function initDensity(
  storage: DensityStorage | null,
  root: DensityRoot | null,
): Density {
  const stored = readStoredDensity(storage);
  if (stored !== null) applyDensity(stored, root);
  return stored ?? renderedDensity(root);
}

/** Applies and persists `density`; returns whether the preference was persisted. */
export function setDensity(
  density: Density,
  storage: DensityStorage | null,
  root: DensityRoot | null,
): boolean {
  applyDensity(density, root);
  return writeStoredDensity(density, storage);
}

/** Switches, applies and persists the density. */
export function toggleDensity(
  current: Density,
  storage: DensityStorage | null,
  root: DensityRoot | null,
): { readonly density: Density; readonly persisted: boolean } {
  const density = nextDensity(current);
  return { density, persisted: setDensity(density, storage, root) };
}
