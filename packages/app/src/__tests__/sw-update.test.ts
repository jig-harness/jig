import { describe, expect, setSystemTime, test } from "bun:test";
import { Window } from "happy-dom";
import {
  BUILD_QUERY_MESSAGE,
  SERVICE_WORKER_OFF_HEADER,
  SKIP_WAITING_MESSAGE,
} from "../sw-policy.ts";
import { adoptDashboardReleases, syncServiceWorker } from "../sw-register.ts";
import { installShell } from "../sw-shell.ts";
import { attachServiceWorker, type WorkerGlobalLike } from "../sw.ts";

const ORIGIN = "https://hub.example.ts.net";
const BUILD_OLD = "jig-relay-111111111111111111111111";
const BUILD_NEW = "jig-relay-222222222222222222222222";

function memoryCaches(initial: Record<string, Map<string, Response>> = {}) {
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

function workerHarness(
  fetchImpl: (request: Request) => Promise<Response>,
  initialCaches: Record<string, Map<string, Response>> = {},
) {
  const listeners = new Map<string, ((event: unknown) => void)[]>();
  const caches = memoryCaches(initialCaches);
  let skipCount = 0;
  const worker: WorkerGlobalLike = {
    location: { origin: ORIGIN },
    caches: caches.storage,
    clients: {
      async claim() {
        return undefined;
      },
    },
    async skipWaiting() {
      skipCount += 1;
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
    skipCount: () => skipCount,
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

describe("service worker update and recovery races", () => {
  test("a waiting worker skips waiting when nudged by message and answers build queries", async () => {
    const harness = workerHarness(async () => new Response("ok"));
    attachServiceWorker(harness.worker, BUILD_NEW, {}, 0);

    await harness.dispatch("message", {
      data: { type: SKIP_WAITING_MESSAGE },
    });
    expect(harness.skipCount()).toBe(1);

    const replies: unknown[] = [];
    await harness.dispatch("message", {
      data: { type: BUILD_QUERY_MESSAGE },
      ports: [{ postMessage: (msg: unknown) => replies.push(msg) }],
    });
    expect(replies).toEqual([{ build: BUILD_NEW }]);
  });

  test("an installed worker retries skipWaiting on its own until activate runs", async () => {
    const harness = workerHarness(
      async (req) =>
        new Response(
          req.url.endsWith("/relay.html") ? '<html lang="en"></html>' : "ok",
          {
            status: 200,
            headers: {
              "Cache-Control": "private, no-cache",
              "X-Jig-Cacheable": "static",
            },
          },
        ),
    );
    attachServiceWorker(
      harness.worker,
      BUILD_NEW,
      { "/relay.html": "sha256-a" },
      10,
    );
    await harness.dispatch("install", {});
    expect(harness.skipCount()).toBe(1);
    const deadline = Date.now() + 2_000;
    while (harness.skipCount() < 3 && Date.now() < deadline) {
      await Bun.sleep(5);
    }
    expect(harness.skipCount()).toBeGreaterThanOrEqual(3);
    await harness.dispatch("activate", {});
    const afterActivate = harness.skipCount();
    await Bun.sleep(30);
    expect(harness.skipCount()).toBe(afterActivate);
  });

  test("install bypasses POST requests via static routing and still succeeds if addRoutes rejects", async () => {
    const routes: unknown[] = [];
    const shellFetch = async (req: Request) =>
      new Response(
        req.url.endsWith("/relay.html") ? '<html lang="en"></html>' : "ok",
        {
          status: 200,
          headers: {
            "Cache-Control": "private, no-cache",
            "X-Jig-Cacheable": "static",
          },
        },
      );
    const okHarness = workerHarness(shellFetch);
    attachServiceWorker(
      okHarness.worker,
      BUILD_NEW,
      { "/relay.html": "sha256-a" },
      0,
    );
    await okHarness.dispatch("install", {
      addRoutes: async (rules: unknown[]) => {
        routes.push(...rules);
      },
    });
    expect(routes).toEqual([
      { condition: { requestMethod: "POST" }, source: "network" },
    ]);

    const rejectedHarness = workerHarness(shellFetch);
    attachServiceWorker(
      rejectedHarness.worker,
      BUILD_NEW,
      { "/relay.html": "sha256-a" },
      0,
    );
    await rejectedHarness.dispatch("install", {
      addRoutes: async () => {
        throw new TypeError("unsupported router rule");
      },
    });
    expect(rejectedHarness.skipCount()).toBe(1);
  });

  test("installShell stamps the build identifier on data-device-build", async () => {
    const harness = workerHarness(
      async (req) =>
        new Response(
          req.url.endsWith("/relay.html")
            ? '<html lang="en"><script src="./relay.js"></script></html>'
            : "ok",
          {
            status: 200,
            headers: {
              "Cache-Control": "private, no-cache",
              "X-Jig-Cacheable": "static",
            },
          },
        ),
    );
    await installShell(harness.worker, BUILD_OLD, {
      "/relay.html": "sha256-a",
      "/relay.js": "sha256-b",
    });
    const page = harness.caches.buckets
      .get(BUILD_OLD)
      ?.get(`${ORIGIN}/relay-build/${BUILD_OLD}/relay.html`);
    expect(await page?.text()).toContain(`data-device-build="${BUILD_OLD}"`);
  });

  test("syncServiceWorker nudges a waiting worker and follows installing workers into installed", async () => {
    const posted: unknown[] = [];
    const stateListeners: (() => void)[] = [];
    const installing = {
      scriptURL: `${ORIGIN}/sw.js`,
      state: "installing",
      postMessage(message: unknown) {
        posted.push(message);
        installing.state = "activating";
        for (const fn of [...stateListeners]) fn();
      },
      addEventListener(_type: "statechange", listener: () => void) {
        stateListeners.push(listener);
      },
      removeEventListener(_type: "statechange", listener: () => void) {
        const idx = stateListeners.indexOf(listener);
        if (idx >= 0) stateListeners.splice(idx, 1);
      },
    };
    const registration = {
      active: { scriptURL: `${ORIGIN}/sw.js`, state: "activated" },
      waiting: null as typeof installing | null,
      installing: null as typeof installing | null,
      updateListeners: [] as (() => void)[],
      async unregister() {
        return true;
      },
      addEventListener(_type: "updatefound", listener: () => void) {
        registration.updateListeners.push(listener);
      },
    };
    await syncServiceWorker({
      fetch: async () =>
        new Response("/* sw */", {
          status: 200,
          headers: { "content-type": "text/javascript; charset=utf-8" },
        }),
      serviceWorker: {
        controller: { postMessage: () => undefined },
        async register() {
          return registration;
        },
        async getRegistrations() {
          return [registration];
        },
      },
    });
    registration.installing = installing;
    for (const fn of registration.updateListeners) fn();
    expect(posted).toEqual([]);
    installing.state = "installed";
    for (const fn of [...stateListeners]) fn();
    expect(posted).toEqual([{ type: SKIP_WAITING_MESSAGE }]);
    expect(stateListeners).toEqual([]);
  });

  test("checkRecovery backs off and navigates again across repeated same-client results", async () => {
    const clientId = "client-cached-1";
    const navigatedIds: string[] = [];
    let calls = 0;
    let getCalls = 0;
    const client = {
      id: clientId,
      url: `${ORIGIN}/`,
      focus: () => Promise.resolve(),
      navigate: async (url: string) => {
        calls += 1;
        navigatedIds.push(`${calls}:${url}`);
        if (calls < 3) return client;
        return {
          id: "client-network-2",
          url,
          focus: () => Promise.resolve(),
        };
      },
    };
    const harness = workerHarness(
      async () =>
        new Response("", {
          status: 200,
          headers: { [SERVICE_WORKER_OFF_HEADER]: "off" },
        }),
      {
        [BUILD_OLD]: new Map(
          ["/relay.html", "/relay.js", "/styles.css", "/manrope.ttf"].map(
            (path) => [
              `${ORIGIN}/relay-build/${BUILD_OLD}${path}`,
              new Response(path),
            ],
          ),
        ),
      },
    );
    attachServiceWorker(
      {
        ...harness.worker,
        registration: {
          showNotification: () => Promise.resolve(),
          async unregister() {
            return true;
          },
        },
        clients: {
          ...harness.worker.clients,
          get: async (id) => {
            getCalls += 1;
            // First lookup happens before the cached page is execution-ready.
            return id === clientId && getCalls > 1 ? client : undefined;
          },
        },
      },
      BUILD_OLD,
      {},
      0,
    );
    await harness.dispatch("fetch", {
      request: Object.defineProperty(new Request(`${ORIGIN}/`), "mode", {
        value: "navigate",
      }),
      resultingClientId: clientId,
    });
    expect(navigatedIds).toEqual([
      `1:${ORIGIN}/`,
      `2:${ORIGIN}/`,
      `3:${ORIGIN}/`,
    ]);
  });

  test("a device-built page whose controller already moved reloads once, or waits while busy until a later return", async () => {
    const startPage = (busy: boolean) => {
      const win = new Window({ url: `${ORIGIN}/` });
      const page = win.document as unknown as Document;
      page.documentElement.setAttribute("data-device-build", BUILD_OLD);
      page.body.innerHTML = busy
        ? `<script src="/relay-build/${BUILD_OLD}/relay.js"></script><dialog open></dialog>`
        : `<script src="/relay-build/${BUILD_OLD}/relay.js"></script>`;
      let reloads = 0;
      const queries: unknown[] = [];
      const done = Promise.withResolvers<void>();
      const controller = {
        postMessage(message: unknown, transfer?: Transferable[]) {
          queries.push(message);
          const port = transfer?.[0];
          if (port instanceof MessagePort) {
            port.postMessage({ build: BUILD_NEW });
          }
          queueMicrotask(() => done.resolve());
        },
      };
      adoptDashboardReleases({
        page,
        serviceWorker: {
          controller,
          addEventListener() {
            return undefined;
          },
          async getRegistration() {
            return undefined;
          },
        },
        reload: () => {
          reloads += 1;
        },
        update: () => Promise.resolve(),
      });
      return { win, page, queries, done, reloads: () => reloads };
    };

    const idle = startPage(false);
    await idle.done.promise;
    const deadline = Date.now() + 2_000;
    while (idle.reloads() === 0 && Date.now() < deadline) {
      await Bun.sleep(5);
    }
    expect(idle.queries).toContainEqual({ type: BUILD_QUERY_MESSAGE });
    expect(idle.reloads()).toBe(1);

    const editing = startPage(true);
    try {
      await editing.done.promise;
      await Bun.sleep(20);
      expect(editing.queries).toContainEqual({ type: BUILD_QUERY_MESSAGE });
      expect(editing.reloads()).toBe(0);

      // Once editing finishes and the person returns after a long absence, the retained mismatch reloads.
      editing.page.querySelector("dialog")?.removeAttribute("open");
      const now = Date.now();
      Object.defineProperty(editing.page, "visibilityState", {
        configurable: true,
        value: "hidden",
      });
      editing.win.document.dispatchEvent(
        new editing.win.Event("visibilitychange"),
      );
      setSystemTime(new Date(now + 2 * 60 * 60_000));
      Object.defineProperty(editing.page, "visibilityState", {
        configurable: true,
        value: "visible",
      });
      editing.win.document.dispatchEvent(
        new editing.win.Event("visibilitychange"),
      );
      expect(editing.reloads()).toBe(1);
    } finally {
      setSystemTime();
    }
  });
});
