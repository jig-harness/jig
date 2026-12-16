/**
 * The page's theme: System (follows live OS/device color-scheme changes),
 * Light, or Dark. A person's explicit choice persists in browser storage where
 * supported, with graceful in-memory fallback when storage is unavailable.
 * An optional `?theme=light|dark|system` query parameter overrides storage for
 * that visit without mutating stored preference or breaking routing.
 */
import { useCallback, useEffect, useLayoutEffect, useState } from "react";
import { readKept, writeKept } from "./kept.ts";
import { replaceParam, withParam } from "./search.ts";

export type Theme = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";

const KEY = "theme";
const STORAGE_KEY = `jig-dispatch-dashboard:${KEY}`;
const DARK_QUERY = "(prefers-color-scheme: dark)";

const useIsomorphicLayoutEffect =
  typeof document !== "undefined" ? useLayoutEffect : useEffect;

function parseTheme(value: string | null): Theme | null {
  if (value === "light" || value === "dark" || value === "system") return value;
  // Preserve legacy links and stored preferences that named `auto`.
  if (value === "auto") return "system";
  return null;
}

/** Normalizes any string to a valid Relay theme (`system` by default). */
export function pickTheme(value: string | null): Theme {
  return parseTheme(value) ?? "system";
}

/**
 * The theme the address names (`light`, `dark`, `system`, or legacy `auto`),
 * else the one this browser kept, else `system`.
 */
export function themeOf(search: string, kept: string | null): Theme {
  const fromQuery = parseTheme(new URLSearchParams(search).get("theme"));
  if (fromQuery !== null) return fromQuery;
  return parseTheme(kept) ?? "system";
}

/** Resolves `system` against the device's dark preference, leaving explicit modes as chosen. */
export function resolveTheme(
  theme: Theme,
  prefersDark: boolean,
): ResolvedTheme {
  return theme === "system" ? (prefersDark ? "dark" : "light") : theme;
}

/** The `color-scheme` a theme asks for. */
export function schemeOf(theme: Theme): string {
  return theme === "system" ? "light dark" : theme;
}

/** A shareable query naming the theme without dropping other parameters. */
export function themeSearch(search: string, theme: Theme): string {
  return withParam(search, "theme", theme);
}

function isStorageError(cause: unknown): boolean {
  return cause instanceof DOMException;
}

/** Reads the persisted theme preference, returning `null` if storage is unavailable or restricted. */
export function readStoredTheme(
  storage?: Pick<Storage, "getItem"> | null,
): string | null {
  if (storage === undefined) return readKept(KEY);
  if (storage === null) return null;
  try {
    return storage.getItem(STORAGE_KEY);
  } catch (cause) {
    if (!isStorageError(cause)) throw cause;
    return null;
  }
}

/** Persists the chosen theme preference, returning `false` when storage is unavailable or restricted. */
export function writeStoredTheme(
  theme: Theme,
  storage?: Pick<Storage, "setItem" | "removeItem"> | null,
): boolean {
  const value = theme === "system" ? null : theme;
  if (storage === undefined) return writeKept(KEY, value);
  if (storage === null) return false;
  try {
    if (value === null) storage.removeItem(STORAGE_KEY);
    else storage.setItem(STORAGE_KEY, value);
    return true;
  } catch (cause) {
    if (!isStorageError(cause)) throw cause;
    return false;
  }
}

/**
 * The browser bar's colour follows the chosen theme: the page names one
 * `theme-color` per device scheme, so a choice keeps only the matching one in
 * force, and `system` gives each its own scheme back.
 */
export function syncBarColour(theme: Theme, doc: Document = document): void {
  for (const meta of doc.querySelectorAll<HTMLMetaElement>(
    'meta[name="theme-color"]',
  )) {
    const own = meta.dataset.media ?? meta.media;
    meta.dataset.media = own;
    const scheme = own.includes("dark") ? "dark" : "light";
    meta.media =
      theme === "system" ? own : theme === scheme ? "all" : "not all";
  }
}

/** Applies the resolved theme to `document.documentElement` and browser chrome. */
export function applyDocumentTheme(
  theme: Theme,
  prefersDark: boolean,
  doc: Document = document,
): ResolvedTheme {
  const resolved = resolveTheme(theme, prefersDark);
  doc.documentElement.dataset.theme = resolved;
  doc.documentElement.style.colorScheme = resolved;
  syncBarColour(theme, doc);
  return resolved;
}

function queryDarkMedia(): MediaQueryList | null {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function")
    return null;
  return window.matchMedia(DARK_QUERY);
}

/** The active theme selection, its resolved light/dark value, and how to change it. */
export function useTheme(): {
  theme: Theme;
  resolved: ResolvedTheme;
  setTheme: (theme: Theme) => void;
} {
  const [theme, setThemeState] = useState<Theme>(() =>
    themeOf(
      typeof location === "undefined" ? "" : location.search,
      readStoredTheme(),
    ),
  );
  const [prefersDark, setPrefersDark] = useState<boolean>(
    () => queryDarkMedia()?.matches ?? false,
  );

  useIsomorphicLayoutEffect(() => {
    const media = queryDarkMedia();
    const sync = (dark: boolean) => {
      setPrefersDark(dark);
      applyDocumentTheme(theme, dark);
    };
    sync(media?.matches ?? false);
    if (media === null) return;
    const onChange = (event: MediaQueryListEvent) => sync(event.matches);
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, [theme]);

  const setTheme = useCallback((next: Theme) => {
    const picked = pickTheme(next);
    setThemeState(picked);
    writeStoredTheme(picked);
    // Clear any visit-only `?theme=` query override so the explicit choice takes effect without breaking routing.
    if (
      typeof location !== "undefined" &&
      new URLSearchParams(location.search).has("theme")
    ) {
      try {
        replaceParam("theme", null);
      } catch (cause) {
        if (!(cause instanceof DOMException)) throw cause;
        // Restricted history in sandboxed/file contexts keeps the in-memory choice.
      }
    }
  }, []);

  return {
    theme,
    resolved: resolveTheme(theme, prefersDark),
    setTheme,
  };
}
