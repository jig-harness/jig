import { describe, expect, it } from "bun:test";
import { attachServiceWorker, type WorkerGlobalLike } from "./sw.ts";
import {
  CLEAR_CACHE_MESSAGE,
  OFFLINE_NAVIGATION_HTML,
  STATIC_SHELL_PATHS,
  canRegisterServiceWorker,
  safeNotificationPath,
  shouldCacheAsset,
  shouldStoreResponse,
} from "./sw-policy.ts";

const ORIGIN = "https://hub.example.ts.net:8443";

describe("service worker cache policy", () => {
  it("allows only allowlisted same-origin GET icon paths without query strings", () => {
    for (const path of STATIC_SHELL_PATHS) {
      expect(shouldCacheAsset(new URL(path, ORIGIN), "GET", ORIGIN)).toBe(true);
    }
  });

  it("refuses authenticated, dynamic, query-bearing, cross-origin and non-GET requests", () => {
    const refused: [string, string][] = [
      ["/", "GET"],
      ["/manifest.webmanifest", "GET"],
      ["/sw.js", "GET"],
      ["/state", "GET"],
      ["/rows", "GET"],
      ["/scoreboard", "GET"],
      ["/health", "GET"],
      ["/checks", "GET"],
      ["/capacity", "GET"],
      ["/pr?repo=a/b&pr=1", "GET"],
      ["/receipt", "GET"],
      ["/changes?since=1", "GET"],
      ["/feed/snapshot", "POST"],
      ["/feed/changes", "POST"],
      ["/auth/me", "GET"],
      ["/auth/login", "GET"],
      ["/mcp", "POST"],
      ["/icons/icon-192.png?token=secret", "GET"],
      ["/icons/icon-192.png", "POST"],
      ["/icons/other.png", "GET"],
    ];
    for (const [path, method] of refused) {
      expect({
        path,
        method,
        cached: shouldCacheAsset(new URL(path, ORIGIN), method, ORIGIN),
      }).toEqual({ path, method, cached: false });
    }
    expect(
      shouldCacheAsset(
        new URL("/icons/icon-192.png", "https://other.example"),
        "GET",
        ORIGIN,
      ),
    ).toBe(false);
  });

  it("refuses non-ok, opaque and Cache-Control: no-store responses", () => {
    expect(
      shouldStoreResponse({
        ok: true,
        type: "basic",
        headers: new Headers({ "cache-control": "private, max-age=3600" }),
      }),
    ).toBe(true);
    expect(
      shouldStoreResponse({
        ok: true,
        type: "basic",
        headers: new Headers({ "cache-control": "no-store" }),
      }),
    ).toBe(false);
    expect(
      shouldStoreResponse({
        ok: true,
        type: "basic",
        headers: new Headers({
          "cache-control": "private, no-store, max-age=0",
        }),
      }),
    ).toBe(false);
    expect(
      shouldStoreResponse({
        ok: false,
        type: "basic",
        headers: new Headers(),
      }),
    ).toBe(false);
    expect(
      shouldStoreResponse({
        ok: true,
        type: "opaque",
        headers: new Headers(),
      }),
    ).toBe(false);
  });
});

describe("service worker registration guard", () => {
  it("registers only in a secure context without a URL token", () => {
    expect(
      canRegisterServiceWorker({
        isSecureContext: true,
        search: "",
        hasServiceWorker: true,
      }),
    ).toBe(true);
    expect(
      canRegisterServiceWorker({
        isSecureContext: true,
        search: "?view=merge",
        hasServiceWorker: true,
      }),
    ).toBe(true);
    expect(
      canRegisterServiceWorker({
        isSecureContext: true,
        search: "?token=secret",
        hasServiceWorker: true,
      }),
    ).toBe(false);
    expect(
      canRegisterServiceWorker({
        isSecureContext: true,
        search: "?view=merge&token=secret",
        hasServiceWorker: true,
      }),
    ).toBe(false);
    expect(
      canRegisterServiceWorker({
        isSecureContext: false,
        search: "",
        hasServiceWorker: true,
      }),
    ).toBe(false);
    expect(
      canRegisterServiceWorker({
        isSecureContext: true,
        search: "",
        hasServiceWorker: false,
      }),
    ).toBe(false);
  });
});

describe("safeNotificationPath", () => {
  it("keeps valid same-origin relative paths and rejects unsafe values", () => {
    expect(safeNotificationPath("/#inbox/46", ORIGIN)).toBe("/#inbox/46");
    expect(safeNotificationPath("/?view=merge#83", ORIGIN)).toBe(
      "/?view=merge#83",
    );
    for (const unsafe of [
      null,
      undefined,
      "",
      "https://evil.example/phish",
      "//evil.example/phish",
      "/\\evil.example",
      "javascript:alert(1)",
      "/#inbox\nLocation: https://evil.example",
      "/\u0000bad",
    ]) {
      expect({
        unsafe,
        resolved: safeNotificationPath(unsafe, ORIGIN),
      }).toEqual({ unsafe, resolved: "/" });
    }
  });

  it("keeps the offline navigation fallback static and script-free", () => {
    expect(OFFLINE_NAVIGATION_HTML).not.toContain("<script");
    expect(OFFLINE_NAVIGATION_HTML).toContain("viewport-fit=cover");
  });
});

describe("attachServiceWorker lifecycle and push handlers", () => {
  function mockWorker(initialCaches: string[]) {
    const cacheNames = new Set(initialCaches);
    const listeners = new Map<string, (event: unknown) => void>();
    const notifications: { title: string; options: unknown }[] = [];
    const opened: string[] = [];
    const focused: string[] = [];
    const navigated: string[] = [];
    const windows: {
      url: string;
      focus: () => Promise<unknown>;
      navigate: (url: string) => Promise<unknown>;
    }[] = [];

    const worker: WorkerGlobalLike = {
      location: new URL(ORIGIN) as unknown as Location,
      caches: {
        keys: async () => [...cacheNames],
        delete: async (name: string) => cacheNames.delete(name),
        open: async () => ({
          match: async () => undefined,
          put: async () => undefined,
        }),
      } as unknown as CacheStorage,
      clients: {
        claim: async () => undefined,
        matchAll: async () => windows as never,
        openWindow: async (url: string) => {
          opened.push(url);
          return null;
        },
      },
      registration: {
        showNotification: async (title, options) => {
          notifications.push({ title, options });
        },
      },
      skipWaiting: async () => undefined,
      addEventListener: ((type: string, listener: (event: unknown) => void) => {
        listeners.set(type, listener);
      }) as WorkerGlobalLike["addEventListener"],
    };

    const emit = async (type: string, event: Record<string, unknown> = {}) => {
      const pending: Promise<unknown>[] = [];
      listeners.get(type)?.({
        ...event,
        waitUntil: (p: Promise<unknown>) => pending.push(p),
      });
      await Promise.all(pending);
    };

    return {
      worker,
      cacheNames,
      notifications,
      opened,
      focused,
      navigated,
      windows,
      emit,
    };
  }

  it("drops stale caches on activate and purges all caches on JIG_SW_CLEAR_CACHE", async () => {
    const env = mockWorker(["jig-dashboard-old", "jig-dashboard-current"]);
    attachServiceWorker(env.worker, "jig-dashboard-current");

    await env.emit("activate");
    expect([...env.cacheNames]).toEqual(["jig-dashboard-current"]);

    await env.emit("message", { data: { type: CLEAR_CACHE_MESSAGE } });
    expect([...env.cacheNames]).toEqual([]);
  });

  it("sanitizes push notification payloads and routes clicks only to same-origin paths", async () => {
    const env = mockWorker([]);
    attachServiceWorker(env.worker, "jig-dashboard-current");

    await env.emit("push", {
      data: {
        json: () => ({
          title: "PR ready to merge",
          body: "Checks passed on #201",
          url: "https://evil.example/steal",
          tag: "pr-201",
        }),
      },
    });
    expect(env.notifications).toEqual([
      {
        title: "PR ready to merge",
        options: {
          body: "Checks passed on #201",
          icon: "/icons/icon-192.png",
          tag: "pr-201",
          data: { url: "/" },
        },
      },
    ]);

    let closed = false;
    await env.emit("notificationclick", {
      notification: {
        data: { url: "/#merge/83" },
        close: () => {
          closed = true;
        },
      },
    });
    expect(closed).toBe(true);
    expect(env.opened).toEqual([`${ORIGIN}/#merge/83`]);

    env.windows.push({
      url: `${ORIGIN}/`,
      focus: async () => {
        env.focused.push(`${ORIGIN}/`);
      },
      navigate: async (url: string) => {
        env.navigated.push(url);
      },
    });
    await env.emit("notificationclick", {
      notification: {
        data: { url: "//evil.example/phish" },
        close: () => undefined,
      },
    });
    expect(env.focused).toEqual([`${ORIGIN}/`]);
    expect(env.navigated).toEqual([]);
  });
});
