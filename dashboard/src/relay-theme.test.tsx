import { describe, expect, it } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { ThemeSelector } from "./relay-theme.tsx";
import { type Theme, useTheme } from "./theme.ts";

type ThemeSnapshot = {
  theme: Theme;
  resolved: "light" | "dark";
  setTheme: (next: Theme) => void;
};

function ThemeProbe({ onValue }: { onValue: (value: ThemeSnapshot) => void }) {
  const value = useTheme();
  onValue(value);
  return <ThemeSelector theme={value.theme} setTheme={value.setTheme} />;
}

function mountHarness(url: string, initialDark: boolean, blockStorage = false) {
  const dom = new Window({ url });
  const listeners = new Set<(event: MediaQueryListEvent) => void>();
  let matches = initialDark;
  const media = {
    get matches() {
      return matches;
    },
    media: "(prefers-color-scheme: dark)",
    addEventListener: (
      type: string,
      fn: (event: MediaQueryListEvent) => void,
    ) => {
      if (type === "change") listeners.add(fn);
    },
    removeEventListener: (
      type: string,
      fn: (event: MediaQueryListEvent) => void,
    ) => {
      if (type === "change") listeners.delete(fn);
    },
  };
  if (blockStorage) {
    Object.defineProperty(dom, "localStorage", {
      get() {
        throw new DOMException("storage blocked", "SecurityError");
      },
      configurable: true,
    });
  }
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    location: globalThis.location,
    history: globalThis.history,
    matchMedia: globalThis.matchMedia,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>)
      .IS_REACT_ACT_ENVIRONMENT,
  };
  Object.assign(dom, { matchMedia: () => media });
  Object.assign(globalThis, {
    window: dom,
    document: dom.document,
    location: dom.location,
    history: dom.history,
    matchMedia: () => media,
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  const container = dom.document.createElement("div");
  dom.document.body.appendChild(container);
  let latest: ThemeSnapshot | null = null;

  const root = createRoot(container as unknown as Element);
  return {
    dom,
    container,
    mount: () => {
      act(() => {
        root.render(
          <ThemeProbe
            onValue={(value) => {
              latest = value;
            }}
          />,
        );
      });
    },
    setOsDark: (next: boolean) => {
      matches = next;
      act(() => {
        for (const listener of listeners) {
          listener({ matches: next } as MediaQueryListEvent);
        }
      });
    },
    current: () => latest,
    cleanup: () => {
      act(() => {
        root.unmount();
      });
      Object.assign(globalThis, prev);
      void dom.close();
    },
  };
}

describe("Relay theme control and reactive useTheme", () => {
  it("tracks live prefers-color-scheme changes in system mode and ignores them in light/dark mode", () => {
    const h = mountHarness("https://dash.example/?token=t#work", false);
    try {
      h.mount();
      expect(h.current()?.theme).toBe("system");
      expect(h.current()?.resolved).toBe("light");
      expect(h.dom.document.documentElement.dataset.theme).toBe("light");

      h.setOsDark(true);
      expect(h.current()?.resolved).toBe("dark");
      expect(h.dom.document.documentElement.dataset.theme).toBe("dark");

      act(() => {
        h.current()?.setTheme("light");
      });
      expect(h.current()?.theme).toBe("light");
      expect(h.current()?.resolved).toBe("light");
      expect(h.dom.document.documentElement.dataset.theme).toBe("light");

      // Explicit light mode ignores subsequent OS scheme flips.
      h.setOsDark(false);
      h.setOsDark(true);
      expect(h.current()?.resolved).toBe("light");
      expect(h.dom.document.documentElement.dataset.theme).toBe("light");
    } finally {
      h.cleanup();
    }
  });

  it("overrides storage with ?theme= for that visit without mutating storage or breaking routing", () => {
    const h = mountHarness(
      "https://dash.example/?token=t&view=merge&theme=dark#merge/88",
      false,
    );
    try {
      h.dom.localStorage.setItem("jig-dispatch-dashboard:theme", "light");
      h.mount();
      expect(h.current()?.theme).toBe("dark");
      expect(h.dom.document.documentElement.dataset.theme).toBe("dark");
      expect(h.dom.localStorage.getItem("jig-dispatch-dashboard:theme")).toBe(
        "light",
      );
      expect(h.dom.location.search).toContain("token=t");
      expect(h.dom.location.search).toContain("view=merge");
      expect(h.dom.location.hash).toBe("#merge/88");

      act(() => {
        h.current()?.setTheme("system");
      });
      expect(h.current()?.theme).toBe("system");
      expect(
        h.dom.localStorage.getItem("jig-dispatch-dashboard:theme"),
      ).toBeNull();
      expect(h.dom.location.search).not.toContain("theme=");
      expect(h.dom.location.search).toContain("token=t");
      expect(h.dom.location.search).toContain("view=merge");
      expect(h.dom.location.hash).toBe("#merge/88");
    } finally {
      h.cleanup();
    }
  });

  it("keeps working in memory when browser storage is blocked", () => {
    const h = mountHarness("https://dash.example/?token=t", false, true);
    try {
      h.mount();
      expect(h.current()?.theme).toBe("system");
      act(() => {
        h.current()?.setTheme("dark");
      });
      expect(h.current()?.theme).toBe("dark");
      expect(h.dom.document.documentElement.dataset.theme).toBe("dark");
    } finally {
      h.cleanup();
    }
  });
});
