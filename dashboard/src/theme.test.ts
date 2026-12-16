import { describe, expect, it } from "bun:test";
import {
  applyDocumentTheme,
  pickTheme,
  readStoredTheme,
  resolveTheme,
  schemeOf,
  syncBarColour,
  themeOf,
  themeSearch,
  writeStoredTheme,
} from "./theme.ts";

function bar(): { metas: HTMLMetaElement[]; doc: Document } {
  const metas = [
    "(prefers-color-scheme: light)",
    "(prefers-color-scheme: dark)",
  ].map((media) => ({ media, dataset: {} }) as unknown as HTMLMetaElement);
  const doc = {
    documentElement: {
      dataset: {} as Record<string, string>,
      style: { colorScheme: "" },
    },
    querySelectorAll: () => metas,
  } as unknown as Document;
  return { metas, doc };
}

describe("the theme", () => {
  it("normalizes system, light, dark, and legacy auto", () => {
    expect(pickTheme("system")).toBe("system");
    expect(pickTheme("light")).toBe("light");
    expect(pickTheme("dark")).toBe("dark");
    expect(pickTheme("auto")).toBe("system");
    expect(pickTheme("other")).toBe("system");
    expect(pickTheme(null)).toBe("system");
  });

  it("is the one the address names, over what the browser kept", () => {
    expect(themeOf("?theme=dark", "light")).toBe("dark");
    expect(themeOf("?theme=light", null)).toBe("light");
    expect(themeOf("?theme=system", "dark")).toBe("system");
    expect(themeOf("?theme=auto", "dark")).toBe("system");
  });

  it("is the one the browser kept when the address names none it knows", () => {
    expect(themeOf("?theme=blue", "dark")).toBe("dark");
    expect(themeOf("", "light")).toBe("light");
  });

  it("follows system otherwise", () => {
    expect(themeOf("", null)).toBe("system");
    expect(themeOf("", "blue")).toBe("system");
  });

  it("resolves system against device preference and keeps explicit modes fixed", () => {
    expect(resolveTheme("system", false)).toBe("light");
    expect(resolveTheme("system", true)).toBe("dark");
    expect(resolveTheme("light", true)).toBe("light");
    expect(resolveTheme("dark", false)).toBe("dark");
  });

  it("names every theme in a shareable query", () => {
    expect(themeSearch("?token=t", "system")).toBe("?token=t&theme=system");
    expect(themeSearch("?theme=dark", "light")).toBe("?theme=light");
  });

  it("asks for the scheme it names, or both for system", () => {
    expect(schemeOf("dark")).toBe("dark");
    expect(schemeOf("light")).toBe("light");
    expect(schemeOf("system")).toBe("light dark");
  });
});

describe("browser storage persistence and graceful fallback", () => {
  it("persists explicit light/dark choices and clears storage on system", () => {
    const map = new Map<string, string>();
    const storage: Pick<Storage, "getItem" | "setItem" | "removeItem"> = {
      getItem: (k) => map.get(k) ?? null,
      setItem: (k, v) => {
        map.set(k, v);
      },
      removeItem: (k) => {
        map.delete(k);
      },
    };
    expect(writeStoredTheme("dark", storage)).toBe(true);
    expect(readStoredTheme(storage)).toBe("dark");
    expect(writeStoredTheme("light", storage)).toBe(true);
    expect(readStoredTheme(storage)).toBe("light");
    expect(writeStoredTheme("system", storage)).toBe(true);
    expect(readStoredTheme(storage)).toBeNull();
  });

  it("falls back gracefully when storage is unavailable or throws", () => {
    expect(readStoredTheme(null)).toBeNull();
    expect(writeStoredTheme("dark", null)).toBe(false);
    const blocked: Pick<Storage, "getItem" | "setItem" | "removeItem"> = {
      getItem: () => {
        throw new DOMException("storage disabled", "SecurityError");
      },
      setItem: () => {
        throw new DOMException("storage full", "QuotaExceededError");
      },
      removeItem: () => {
        throw new DOMException("storage disabled", "SecurityError");
      },
    };
    expect(readStoredTheme(blocked)).toBeNull();
    expect(writeStoredTheme("dark", blocked)).toBe(false);
    expect(writeStoredTheme("system", blocked)).toBe(false);
  });
});

describe("the browser bar's colour and document theme", () => {
  it("keeps only the chosen theme's colour in force", () => {
    const { metas, doc } = bar();
    syncBarColour("dark", doc);
    expect(metas.map((m) => m.media)).toEqual(["not all", "all"]);
    syncBarColour("light", doc);
    expect(metas.map((m) => m.media)).toEqual(["all", "not all"]);
  });

  it("gives each colour its own device scheme back on system", () => {
    const { metas, doc } = bar();
    syncBarColour("dark", doc);
    syncBarColour("system", doc);
    expect(metas.map((m) => m.media)).toEqual([
      "(prefers-color-scheme: light)",
      "(prefers-color-scheme: dark)",
    ]);
  });

  it("applies resolved dataset.theme and colorScheme to documentElement", () => {
    const { doc } = bar();
    expect(applyDocumentTheme("system", true, doc)).toBe("dark");
    expect(doc.documentElement.dataset.theme).toBe("dark");
    expect(doc.documentElement.style.colorScheme).toBe("dark");
    expect(applyDocumentTheme("system", false, doc)).toBe("light");
    expect(doc.documentElement.dataset.theme).toBe("light");
    expect(doc.documentElement.style.colorScheme).toBe("light");
  });
});
