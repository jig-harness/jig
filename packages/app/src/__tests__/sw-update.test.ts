import { describe, expect, setSystemTime, test } from "bun:test";
import { Window } from "happy-dom";
import {
  BUILD_QUERY_MESSAGE,
  RECOVERY_READY_MESSAGE,
  SERVICE_WORKER_OFF_HEADER,
  SKIP_WAITING_MESSAGE,
} from "../sw-policy.ts";
import {
  adoptDashboardReleases,
  registerDashboardServiceWorker,
  syncServiceWorker,
  type SyncOutcome,
} from "../sw-register.ts";
import { installShell } from "../sw-shell.ts";
import { attachServiceWorker } from "../sw.ts";
import {
  fakeWorker as workerHarness,
  SW_ORIGIN as ORIGIN,
} from "./sw-fixture.ts";

const BUILD_OLD = "jig-relay-111111111111111111111111";
const BUILD_NEW = "jig-relay-222222222222222222222222";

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

  test("a cached page ready to recover owns its own reload", async () => {
    const id = "opening-page";
    const off = Promise.withResolvers<Response>();
    const harness = workerHarness(async () => off.promise);
    let unregistered = false;
    let navigated = false;
    attachServiceWorker(
      {
        ...harness.worker,
        registration: {
          showNotification: async () => undefined,
          async unregister() {
            unregistered = true;
            return true;
          },
        },
        clients: {
          ...harness.worker.clients,
          get: async () => ({
            id,
            url: `${ORIGIN}/`,
            focus: async () => undefined,
            navigate: async () => {
              navigated = true;
            },
          }),
        },
      },
      BUILD_OLD,
      {},
      0,
    );
    const opening = harness.dispatch("fetch", {
      request: Object.defineProperty(new Request(`${ORIGIN}/`), "mode", {
        value: "navigate",
      }),
      resultingClientId: id,
    });
    await harness.dispatch("message", {
      data: { type: RECOVERY_READY_MESSAGE },
      source: { id },
    });
    off.resolve(
      new Response("", { headers: { [SERVICE_WORKER_OFF_HEADER]: "off" } }),
    );
    await opening;
    expect({ navigated, unregistered }).toEqual({
      navigated: false,
      unregistered: false,
    });
  });

  test("worker-off reopens from the network and retries rejected cache deletion without a registration", async () => {
    const id = "cached-opening";
    const url = `${ORIGIN}/`;
    const front = async () =>
      new Response("", { headers: { [SERVICE_WORKER_OFF_HEADER]: "off" } });
    const harness = workerHarness(front, {
      [BUILD_OLD]: new Map(
        ["/relay.html", "/relay.js", "/styles.css", "/manrope.ttf"].map(
          (path) => [
            `${ORIGIN}/relay-build/${BUILD_OLD}${path}`,
            new Response(path),
          ],
        ),
      ),
      "other-app-v1": new Map(),
    });
    let storageUsable = false;
    let rejectedDeletes = 0;
    const caches = {
      ...harness.caches.storage,
      async delete(name: string) {
        if (storageUsable) return harness.caches.storage.delete(name);
        rejectedDeletes += 1;
        throw new Error("Cache Storage unavailable");
      },
    };
    let registered = true;
    const navigations: string[] = [];
    attachServiceWorker(
      {
        ...harness.worker,
        caches,
        registration: {
          showNotification: async () => undefined,
          async unregister() {
            registered = false;
            return true;
          },
        },
        clients: {
          ...harness.worker.clients,
          get: async () => ({
            id,
            url,
            focus: async () => undefined,
            navigate: async (target: string) => {
              expect(registered).toBe(false);
              navigations.push(target);
            },
          }),
        },
      },
      BUILD_OLD,
      {},
      0,
    );
    const opening = await harness.dispatch("fetch", {
      request: Object.defineProperty(new Request(url), "mode", {
        value: "navigate",
      }),
      resultingClientId: id,
    });
    expect(await opening?.text()).toBe("/relay.html");
    expect(rejectedDeletes).toBe(1);
    expect(registered).toBe(false);
    expect(navigations).toEqual([url]);
    expect(await caches.keys()).toEqual([BUILD_OLD, "other-app-v1"]);

    const win = new Window({ url });
    const serviceWorker = {
      controller: null,
      getRegistration: async () => undefined,
      getRegistrations: async () => [],
      register: () => Promise.reject(new Error("worker is off")),
    };
    let synced: SyncOutcome | undefined;
    let reloads = 0;
    const network = adoptDashboardReleases({
      page: win.document as unknown as Document,
      serviceWorker,
      reload: () => {
        reloads += 1;
      },
      update: async () => undefined,
      sync: async (options) => {
        synced = await syncServiceWorker(
          { fetch: front, serviceWorker, caches },
          options,
        );
        return synced;
      },
      storage: win.sessionStorage,
    });
    storageUsable = true;
    network.onFeedState(
      { phase: "offline" },
      { phase: "live", relayBuild: "off" },
    );
    network.start();
    const deadline = Date.now() + 1_000;
    while (synced === undefined && Date.now() < deadline) {
      await Bun.sleep(5);
    }
    expect(await caches.keys()).toEqual(["other-app-v1"]);
    expect(synced).toBe("off");
    expect(reloads).toBe(0);
  });

  test("a controller replaced before the page script ran never stops the page from opening", () => {
    const win = new Window({ url: `${ORIGIN}/` });
    const page = win.document as unknown as Document;
    page.documentElement.setAttribute("data-device-build", BUILD_OLD);
    let reloads = 0;
    // A browser may refuse a message to a worker that is already redundant.
    const controller = {
      state: "redundant",
      postMessage() {
        throw new win.DOMException(
          "ServiceWorker is in redundant state.",
          "InvalidStateError",
        );
      },
    };
    expect(() =>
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
      }),
    ).not.toThrow();
    expect(reloads).toBe(0);
  });

  test("registration that the browser refuses never throws into the page start", () => {
    const names = ["window", "navigator", "document"] as const;
    const originals = names.map(
      (name) =>
        [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
    );
    const win = new Window({ url: `${ORIGIN}/` });
    const refusing = {};
    // Firefox with storage blocked throws on reading the container.
    Object.defineProperty(refusing, "serviceWorker", {
      enumerable: true,
      get() {
        throw new win.DOMException(
          "The operation is insecure.",
          "SecurityError",
        );
      },
    });
    const values = {
      window: { isSecureContext: true, location: { search: "" } },
      navigator: refusing,
      document: win.document,
    };
    for (const name of names)
      Object.defineProperty(globalThis, name, {
        configurable: true,
        value: values[name],
      });
    try {
      expect(() => registerDashboardServiceWorker()).not.toThrow();
    } finally {
      for (const [name, original] of originals) {
        if (original) Object.defineProperty(globalThis, name, original);
        else Reflect.deleteProperty(globalThis, name);
      }
    }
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
      const adopter = adoptDashboardReleases({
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
        storage: win.sessionStorage,
      });
      adopter.onFeedState(
        { phase: "connecting" },
        { phase: "live", relayBuild: BUILD_NEW },
      );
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
