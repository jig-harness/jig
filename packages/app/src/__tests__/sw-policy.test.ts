import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import {
  CLEAR_CACHE_MESSAGE,
  HUB_UNREACHABLE_HTML,
  OFFLINE_NAVIGATION_HTML,
  SERVICE_WORKER_OFF_HEADER,
  STATIC_ICON_PATHS,
  canRegisterServiceWorker,
  shouldCacheAsset,
  shouldServeOfflineNavigation,
  shouldStoreResponse,
} from "../sw-policy.ts";
import { attachServiceWorker, type WorkerGlobalLike } from "../sw.ts";
import {
  busyHere,
  clearDashboardServiceWorkerCache,
  syncServiceWorker,
} from "../sw-register.ts";

const ORIGIN = "https://hub.example.ts.net";

function fakeCaches(initial: Record<string, Map<string, Response>> = {}) {
  const buckets = new Map<string, Map<string, Response>>(
    Object.entries(initial).map(([name, entries]) => [name, new Map(entries)]),
  );
  return {
    buckets,
    storage: {
      async open(name: string) {
        let map = buckets.get(name);
        if (!map) {
          map = new Map();
          buckets.set(name, map);
        }
        return {
          async match(request: Request | string) {
            const key = typeof request === "string" ? request : request.url;
            return map.get(key) ?? map.get(new URL(key, ORIGIN).pathname);
          },
          async put(request: Request | string, response: Response) {
            const key = typeof request === "string" ? request : request.url;
            map.set(key, response);
          },
        };
      },
      async match(request: Request, { cacheName }: { cacheName: string }) {
        const map = buckets.get(cacheName);
        return map?.get(request.url) ?? map?.get(new URL(request.url).pathname);
      },
      async has(name: string) {
        return buckets.has(name);
      },
      async keys() {
        return [...buckets.keys()];
      },
      async delete(name: string) {
        return buckets.delete(name);
      },
    },
  };
}

function fakeWorker(
  fetchImpl: (request: Request) => Promise<Response>,
  initialCaches: Record<string, Map<string, Response>> = {},
) {
  const listeners = new Map<string, ((event: unknown) => void)[]>();
  const caches = fakeCaches(initialCaches);
  let skipped = false;
  let claimed = false;
  const worker: WorkerGlobalLike = {
    location: { origin: ORIGIN },
    caches: caches.storage,
    clients: {
      async claim() {
        claimed = true;
      },
    },
    async skipWaiting() {
      skipped = true;
    },
    fetch: fetchImpl,
    addEventListener(type: string, listener: (event: never) => void) {
      const list = listeners.get(type) ?? [];
      list.push(listener as (event: unknown) => void);
      listeners.set(type, list);
    },
  };
  return {
    worker,
    caches,
    skipped: () => skipped,
    claimed: () => claimed,
    async dispatch(type: string, event: Record<string, unknown>) {
      const pending: Promise<unknown>[] = [];
      let responded: Promise<Response> | undefined;
      const full = {
        ...event,
        waitUntil(promise: Promise<unknown>) {
          pending.push(promise);
        },
        respondWith(response: Response | Promise<Response>) {
          responded = Promise.resolve(response);
        },
      };
      for (const listener of listeners.get(type) ?? []) listener(full);
      await Promise.all(pending);
      return responded !== undefined ? await responded : undefined;
    },
  };
}

describe("sw-policy allowlist and response safety", () => {
  test("caches only icons and immutable content-hashed static files", () => {
    for (const path of STATIC_ICON_PATHS) {
      expect(shouldCacheAsset(new URL(path, ORIGIN), "GET", ORIGIN)).toBe(true);
    }
    expect(
      shouldCacheAsset(
        new URL("/assets/relay.a1b2c3d4.js", ORIGIN),
        "GET",
        ORIGIN,
      ),
    ).toBe(true);
    expect(
      shouldCacheAsset(
        new URL("/assets/styles.0123456789abcdef.css", ORIGIN),
        "GET",
        ORIGIN,
      ),
    ).toBe(true);
    for (const forbidden of [
      "/",
      "/relay.html",
      "/relay.js",
      "/styles.css",
      "/manrope.ttf",
      "/license.third-party.txt",
      "/manifest.webmanifest",
      "/sw.js",
      "/feed/hello",
      "/feed/snapshot",
      "/feed/changes",
      "/feed/work/list",
      "/auth/login",
      "/github/app",
      "/github/device/code",
      "/github/access-token",
      "/v1/hello",
      "/webhooks/github",
      "/mcp",
      "/ready",
      "/health",
      "/assets/relay.js",
      "/assets/relay.short.js",
      "/assets/../relay.a1b2c3d4.js",
      "/icon-192.png?token=secret",
      "/icon-192.png?v=1",
    ]) {
      expect(shouldCacheAsset(new URL(forbidden, ORIGIN), "GET", ORIGIN)).toBe(
        false,
      );
    }
    expect(
      shouldCacheAsset(new URL("/icon-192.png", ORIGIN), "POST", ORIGIN),
    ).toBe(false);
    expect(
      shouldCacheAsset(
        new URL("/icon-192.png", "https://evil.example"),
        "GET",
        ORIGIN,
      ),
    ).toBe(false);
  });

  test("requires X-Jig-Cacheable: static and refuses no-store, non-200, opaque, or non-immutable hashed responses", () => {
    const iconUrl = new URL("/icon-192.png", ORIGIN);
    const hashedUrl = new URL("/assets/relay.a1b2c3d4.js", ORIGIN);
    expect(
      shouldStoreResponse(iconUrl, {
        status: 200,
        type: "basic",
        headers: new Headers({
          "cache-control": "private, max-age=3600",
          "x-jig-cacheable": "static",
        }),
      }),
    ).toBe(true);
    expect(
      shouldStoreResponse(hashedUrl, {
        status: 200,
        type: "basic",
        headers: new Headers({
          "cache-control": "private, max-age=31536000, immutable",
          "x-jig-cacheable": "static",
        }),
      }),
    ).toBe(true);
    expect(
      shouldStoreResponse(hashedUrl, {
        status: 200,
        type: "basic",
        headers: new Headers({
          "cache-control": "private, max-age=3600",
          "x-jig-cacheable": "static",
        }),
      }),
    ).toBe(false);
    for (const bad of [
      {
        status: 200,
        type: "basic",
        headers: new Headers({ "cache-control": "private, max-age=3600" }),
      },
      {
        status: 200,
        type: "basic",
        headers: new Headers({
          "cache-control": "no-store",
          "x-jig-cacheable": "static",
        }),
      },
      {
        status: 206,
        type: "basic",
        headers: new Headers({
          "cache-control": "private, max-age=3600",
          "x-jig-cacheable": "static",
        }),
      },
      {
        status: 403,
        type: "basic",
        headers: new Headers({
          "cache-control": "private, max-age=3600",
          "x-jig-cacheable": "static",
        }),
      },
      {
        status: 200,
        type: "opaque",
        headers: new Headers({
          "cache-control": "private, max-age=3600",
          "x-jig-cacheable": "static",
        }),
      },
    ]) {
      expect(shouldStoreResponse(iconUrl, bad)).toBe(false);
    }
  });

  test("shows offline page only for non-HTML 502/503/504, passing auth and redirects through", () => {
    expect(
      shouldServeOfflineNavigation({
        status: 502,
        type: "basic",
        headers: new Headers({ "content-type": "text/plain; charset=utf-8" }),
      }),
    ).toBe(true);
    expect(
      shouldServeOfflineNavigation({
        status: 504,
        type: "basic",
        headers: new Headers({ "content-type": "text/plain; charset=utf-8" }),
      }),
    ).toBe(true);
    expect(
      shouldServeOfflineNavigation({
        status: 503,
        type: "basic",
        headers: new Headers({ "content-type": "application/json" }),
      }),
    ).toBe(true);
    for (const passthrough of [
      {
        status: 200,
        type: "basic",
        headers: new Headers({ "content-type": "text/html; charset=utf-8" }),
      },
      { status: 0, type: "opaqueredirect", headers: new Headers() },
      {
        status: 401,
        type: "basic",
        headers: new Headers({ "content-type": "text/plain" }),
      },
      {
        status: 403,
        type: "basic",
        headers: new Headers({ "content-type": "text/plain" }),
      },
      {
        status: 421,
        type: "basic",
        headers: new Headers({ "content-type": "text/plain" }),
      },
      {
        status: 503,
        type: "basic",
        headers: new Headers({ "content-type": "text/html; charset=utf-8" }),
      },
    ]) {
      expect(shouldServeOfflineNavigation(passthrough)).toBe(false);
    }
  });

  test("only registers in tokenless secure contexts", () => {
    expect(
      canRegisterServiceWorker({
        isSecureContext: true,
        search: "",
        hasServiceWorker: true,
      }),
    ).toBe(true);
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
        search: "?token=secret",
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

describe("attachServiceWorker lifecycle and fetch isolation", () => {
  test("activation keeps the last complete build across a failed install", async () => {
    const previous = "jig-relay-111111111111111111111111";
    const failed = "jig-relay-222222222222222222222222";
    const next = "jig-relay-333333333333333333333333";
    const files = ["/relay.html", "/relay.js", "/styles.css", "/manrope.ttf"];
    const bucket = (build: string, paths: readonly string[]) =>
      new Map(
        paths.map((path) => [
          `${ORIGIN}/relay-build/${build}${path}`,
          new Response(path),
        ]),
      );
    const harness = fakeWorker(async () => Response.error(), {
      [previous]: bucket(previous, files),
      [failed]: bucket(failed, ["/relay.js"]),
      [next]: bucket(next, files),
    });
    attachServiceWorker(harness.worker, next, {});
    await harness.dispatch("activate", {});
    expect([...harness.caches.buckets.keys()]).toEqual([previous, next]);
  });

  test("a missing build asset asks the Hub for the expected bytes", async () => {
    const build = "jig-relay-111111111111111111111111";
    const expected = "sha256-example";
    const harness = fakeWorker(async (request) => {
      expect(request.url).toBe(`${ORIGIN}/relay.js`);
      expect(request.headers.get("X-Jig-Relay-Shell")).toBe("1");
      return new Response("bundle", {
        headers: {
          "Cache-Control": "private, no-cache",
          "X-Jig-Cacheable": "static",
          "X-Private-Header": "Alice",
        },
      });
    });
    attachServiceWorker(harness.worker, build, { "/relay.js": expected });
    const reply = await harness.dispatch("fetch", {
      request: new Request(`${ORIGIN}/relay-build/${build}/relay.js`),
    });
    expect(await reply?.text()).toBe("bundle");
    expect(reply?.headers.has("X-Private-Header")).toBe(false);
  });

  test("a full device drops the old build, and a cut connection keeps it", async () => {
    const old = "jig-relay-111111111111111111111111";
    const next = "jig-relay-222222222222222222222222";
    const files = { "/relay.html": "sha256-a", "/relay.js": "sha256-b" };
    const install = async (full: boolean) => {
      const harness = fakeWorker(
        async (request) => {
          if (!full && request.url.endsWith("/relay.js"))
            throw new TypeError("Failed to fetch");
          return new Response("<html lang>", {
            headers: { "X-Jig-Cacheable": "static" },
          });
        },
        { [old]: new Map() },
      );
      const { open } = harness.caches.storage;
      harness.caches.storage.open = async (name) => ({
        ...(await open(name)),
        async put() {
          throw new DOMException("No room", "QuotaExceededError");
        },
      });
      attachServiceWorker(harness.worker, next, files);
      await expect(harness.dispatch("install", {})).rejects.toThrow();
      expect(harness.skipped()).toBe(false);
      return harness.caches.buckets.has(old);
    };
    expect(await install(true)).toBe(false);
    expect(await install(false)).toBe(true);
  });

  test("a server without a worker switches off one that opens a saved page", async () => {
    const build = "jig-relay-111111111111111111111111";
    for (const [status, gone, page] of [
      [404, true, "page"],
      [404, true, undefined],
      [502, false, "page"],
      [403, false, "page"],
    ] as const) {
      const harness = fakeWorker(async () => new Response("", { status }), {
        [build]: new Map(
          ["/relay.html", "/relay.js", "/styles.css", "/manrope.ttf"].map(
            (path) => [
              `${ORIGIN}/relay-build/${build}${path}`,
              new Response(path),
            ],
          ),
        ),
      });
      let unregistered = false;
      const reopened: string[] = [];
      attachServiceWorker(
        {
          ...harness.worker,
          registration: {
            showNotification: () => Promise.resolve(),
            async unregister() {
              unregistered = true;
              return true;
            },
          },
          clients: {
            ...harness.worker.clients,
            get: async () => ({
              url: `${ORIGIN}/`,
              focus: () => Promise.resolve(),
              navigate: async (url) => void reopened.push(url),
            }),
          },
        },
        build,
        {},
      );
      await harness.dispatch("fetch", {
        request: Object.defineProperty(new Request(`${ORIGIN}/`), "mode", {
          value: "navigate",
        }),
        resultingClientId: page,
      });
      expect(unregistered).toBe(gone);
      expect(harness.caches.buckets.has(build)).toBe(!gone);
      expect(reopened).toEqual(gone && page ? [`${ORIGIN}/`] : []);
    }
  });

  test("an already installed worker bypasses a token navigation", async () => {
    const harness = fakeWorker(async () => new Response("network"));
    attachServiceWorker(harness.worker, "jig-relay-new");
    const request = Object.defineProperty(
      new Request(`${ORIGIN}/?token=private`),
      "mode",
      { value: "navigate" },
    );
    expect(await harness.dispatch("fetch", { request })).toBeUndefined();
  });

  test("precaches icons, evicts older buckets, bypasses dynamic routes, and handles offline navigations", async () => {
    let networkCalls = 0;
    const harness = fakeWorker(
      async (request) => {
        networkCalls += 1;
        const url = new URL(request.url);
        if (url.pathname.endsWith(".png") || url.pathname === "/favicon.svg") {
          return new Response("icon-bytes", {
            status: 200,
            headers: {
              "cache-control": "private, max-age=3600",
              "x-jig-cacheable": "static",
            },
          });
        }
        if (url.pathname === "/down") {
          throw new TypeError("Failed to fetch");
        }
        if (url.pathname === "/hub-stopped") {
          return new Response("The Hub does not answer.\n", {
            status: 502,
            headers: { "content-type": "text/plain; charset=utf-8" },
          });
        }
        if (url.pathname === "/denied") {
          return new Response("Open this address from your tailnet.\n", {
            status: 403,
            headers: { "content-type": "text/plain; charset=utf-8" },
          });
        }
        return new Response("<html>fresh</html>", {
          status: 200,
          headers: {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
          },
        });
      },
      {
        "jig-relay-old": new Map([["/icon-192.png", new Response("old")]]),
        "other-app-v1": new Map([["/other", new Response("keep")]]),
      },
    );
    attachServiceWorker(harness.worker, "jig-relay-new");

    await harness.dispatch("install", {});
    expect(harness.skipped()).toBe(true);
    expect(harness.caches.buckets.get("jig-relay-new")?.size).toBe(
      STATIC_ICON_PATHS.length,
    );

    await harness.dispatch("activate", {});
    expect(harness.claimed()).toBe(true);
    expect([...harness.caches.buckets.keys()].sort()).toEqual([
      "jig-relay-new",
      "other-app-v1",
    ]);

    const beforeIcon = networkCalls;
    const iconReply = await harness.dispatch("fetch", {
      request: new Request(`${ORIGIN}/icon-192.png`),
    });
    expect(await iconReply?.text()).toBe("icon-bytes");
    expect(networkCalls).toBe(beforeIcon);

    // Non-navigation dynamic and unhashed routes are never intercepted.
    for (const req of [
      new Request(`${ORIGIN}/relay.js`),
      new Request(`${ORIGIN}/styles.css`),
      new Request(`${ORIGIN}/manifest.webmanifest`),
      new Request(`${ORIGIN}/sw.js`),
      new Request(`${ORIGIN}/feed/changes`, { method: "POST" }),
      new Request(`${ORIGIN}/github/app`),
      new Request("https://api.github.com/user"),
    ]) {
      expect(await harness.dispatch("fetch", { request: req })).toBeUndefined();
    }

    const navRequest = (path: string) =>
      Object.defineProperty(new Request(`${ORIGIN}${path}`), "mode", {
        value: "navigate",
      });

    // Online navigation goes straight to network and is never cached.
    const navReply = await harness.dispatch("fetch", {
      request: navRequest("/"),
    });
    expect(await navReply?.text()).toBe("<html>fresh</html>");
    expect(harness.caches.buckets.get("jig-relay-new")?.has("/")).toBe(false);

    // Tailnet/front 403 passes straight through untouched.
    const deniedReply = await harness.dispatch("fetch", {
      request: navRequest("/denied"),
    });
    expect(deniedReply?.status).toBe(403);

    // Network failure shows plain 503 offline page.
    const offlineReply = await harness.dispatch("fetch", {
      request: navRequest("/down"),
    });
    expect(offlineReply?.status).toBe(503);
    expect(offlineReply?.headers.get("cache-control")).toBe("no-store");
    expect(await offlineReply?.text()).toBe(OFFLINE_NAVIGATION_HTML);

    // Front 502 (Hub stopped) also shows plain 503 offline page.
    const stoppedReply = await harness.dispatch("fetch", {
      request: navRequest("/hub-stopped"),
    });
    expect(stoppedReply?.status).toBe(503);
    expect(await stoppedReply?.text()).toBe(HUB_UNREACHABLE_HTML);

    // A session change removes the transient cache and leaves the public build.
    const publicBuild = "jig-relay-123456789012345678901234";
    await harness.caches.storage.open(publicBuild);
    await harness.dispatch("message", { data: { type: CLEAR_CACHE_MESSAGE } });
    expect([...harness.caches.buckets.keys()]).toEqual([
      "other-app-v1",
      publicBuild,
    ]);

    // The worker still serves the open page: an icon it fetches after the
    // purge comes from the network and does not bring the bucket back.
    const purgedReply = await harness.dispatch("fetch", {
      request: new Request(`${ORIGIN}/icon-192.png`),
    });
    expect(await purgedReply?.text()).toBe("icon-bytes");
    expect([...harness.caches.buckets.keys()]).toEqual([
      "other-app-v1",
      publicBuild,
    ]);
  });

  test("falls back to network response when Cache Storage throws", async () => {
    const listeners = new Map<string, ((event: unknown) => void)[]>();
    const worker: WorkerGlobalLike = {
      location: { origin: ORIGIN },
      caches: {
        async open() {
          throw new Error("QuotaExceededError");
        },
        async match() {
          throw new Error("QuotaExceededError");
        },
        async has() {
          throw new Error("CacheStorageDisabled");
        },
        async keys() {
          throw new Error("CacheStorageDisabled");
        },
        async delete() {
          return false;
        },
      },
      clients: {
        async claim() {
          return undefined;
        },
      },
      async skipWaiting() {
        return undefined;
      },
      async fetch() {
        return new Response("live-icon", {
          status: 200,
          headers: {
            "cache-control": "private, max-age=3600",
            "x-jig-cacheable": "static",
          },
        });
      },
      addEventListener(type: string, listener: (event: never) => void) {
        const list = listeners.get(type) ?? [];
        list.push(listener as (event: unknown) => void);
        listeners.set(type, list);
      },
    };
    attachServiceWorker(worker, "jig-relay-new");
    let responded: Promise<Response> | undefined;
    for (const fn of listeners.get("fetch") ?? []) {
      fn({
        request: new Request(`${ORIGIN}/icon-192.png`),
        waitUntil() {
          return undefined;
        },
        respondWith(r: Response | Promise<Response>) {
          responded = Promise.resolve(r);
        },
      });
    }
    expect(await (await responded)?.text()).toBe("live-icon");
  });
});

test("a release waits while something is written or decided on the page", () => {
  const { document } = new Window();
  const page = document as unknown as Document;
  page.body.innerHTML =
    '<input value="kept"><input type="checkbox"><textarea></textarea><dialog></dialog>';
  const [input, , area] =
    page.querySelectorAll<HTMLInputElement>("input, textarea");
  expect(busyHere(page)).toBe(false);
  if (input) input.value = "an answer";
  expect(busyHere(page)).toBe(true);
  if (input) input.value = "kept";
  if (area) area.value = "a reason";
  expect(busyHere(page)).toBe(true);
  if (area) area.value = "";
  page.querySelector("dialog")?.setAttribute("open", "");
  expect(busyHere(page)).toBe(true);
});

describe("syncServiceWorker server kill switch and compatibility", () => {
  test("registers when /sw.js is enabled", async () => {
    const registered: [string, RegistrationOptions | undefined][] = [];
    const caches = fakeCaches();
    await syncServiceWorker({
      fetch: async () =>
        new Response("/* sw */", {
          status: 200,
          headers: { "content-type": "text/javascript; charset=utf-8" },
        }),
      serviceWorker: {
        controller: null,
        async register(url, options) {
          registered.push([url, options]);
        },
        async getRegistrations() {
          return [];
        },
      },
      caches: caches.storage,
    });
    expect(registered).toEqual([
      ["/sw.js", { scope: "/", updateViaCache: "none" }],
    ]);
  });

  test("unregisters only Relay's /sw.js and clears only jig-relay- caches when server sends kill switch header", async () => {
    const registered: string[] = [];
    let relayUnregistered = 0;
    let otherUnregistered = 0;
    const caches = fakeCaches({
      "jig-relay-v1": new Map([["/icon-192.png", new Response("x")]]),
      "other-app-v1": new Map([["/other", new Response("y")]]),
    });
    await syncServiceWorker({
      fetch: async () =>
        new Response("/* off */", {
          status: 200,
          headers: {
            "content-type": "text/javascript; charset=utf-8",
            [SERVICE_WORKER_OFF_HEADER]: "off",
          },
        }),
      serviceWorker: {
        controller: null,
        async register(url) {
          registered.push(url);
        },
        async getRegistrations() {
          return [
            {
              active: { scriptURL: `${ORIGIN}/sw.js` },
              async unregister() {
                relayUnregistered += 1;
                return true;
              },
            },
            {
              active: { scriptURL: `${ORIGIN}/other/sw.js` },
              async unregister() {
                otherUnregistered += 1;
                return true;
              },
            },
          ];
        },
      },
      caches: caches.storage,
    });
    expect(registered).toEqual([]);
    expect(relayUnregistered).toBe(1);
    expect(otherUnregistered).toBe(0);
    expect([...caches.buckets.keys()]).toEqual(["other-app-v1"]);
  });

  test("skips cleanly when an older Hub or front returns 404 for /sw.js", async () => {
    const registered: string[] = [];
    await syncServiceWorker({
      fetch: async () => new Response("Not found", { status: 404 }),
      serviceWorker: {
        controller: null,
        async register(url) {
          registered.push(url);
        },
        async getRegistrations() {
          return [];
        },
      },
    });
    expect(registered).toEqual([]);
  });

  test("clearDashboardServiceWorkerCache works when serviceWorker and caches are absent", async () => {
    await expect(clearDashboardServiceWorkerCache()).resolves.toBeUndefined();
  });
});
