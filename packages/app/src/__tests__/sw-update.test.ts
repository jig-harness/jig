import { describe, expect, setSystemTime, test } from "bun:test";
import { Window } from "happy-dom";
import {
  BUILD_QUERY_MESSAGE,
  parseServedRelayBuild,
  RELAY_BUILD_HEADER,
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

function memorySessionStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
  };
}

function makeRecoveryHarness(
  options: {
    readonly build?: string | null;
    readonly busy?: "dialog" | "textarea" | false;
    readonly updateOk?: () => boolean;
    readonly syncOutcome?: () => SyncOutcome;
    readonly hasRegistration?: boolean;
    readonly storage?: ReturnType<typeof memorySessionStorage>;
    readonly wasReload?: boolean;
    readonly isOnline?: () => boolean;
  } = {},
) {
  const win = new Window({ url: `${ORIGIN}/` });
  const page = win.document as unknown as Document;
  const build = options.build === undefined ? BUILD_OLD : options.build;
  if (build) {
    page.documentElement.setAttribute("data-device-build", build);
    page.body.innerHTML = `<script src="/relay-build/${build}/relay.js"></script>`;
  }
  if (options.busy === "dialog") {
    page.body.innerHTML += "<dialog open></dialog>";
  } else if (options.busy === "textarea") {
    const area = page.createElement("textarea");
    area.defaultValue = "";
    area.value = "unsaved draft";
    page.body.append(area);
  }
  const listeners = new Map<string, (() => void)[]>();
  let controller: { state?: string; postMessage?: () => void } | null = {
    state: "activated",
  };
  let reloads = 0;
  let updates = 0;
  let syncs = 0;
  const registration = {
    active: controller,
    waiting: null,
    installing: null,
    async unregister() {
      return true;
    },
    async update() {
      return undefined;
    },
  };
  const storage = options.storage ?? memorySessionStorage();
  const adopter = adoptDashboardReleases({
    page,
    serviceWorker: {
      get controller() {
        return controller;
      },
      addEventListener(type, listener) {
        const list = listeners.get(type) ?? [];
        list.push(listener);
        listeners.set(type, list);
      },
      async getRegistration() {
        return options.hasRegistration === false ? undefined : registration;
      },
    },
    reload: () => {
      reloads += 1;
    },
    update: async () => {
      updates += 1;
      return options.updateOk ? options.updateOk() : true;
    },
    sync: async () => {
      syncs += 1;
      return options.syncOutcome ? options.syncOutcome() : "registered";
    },
    storage,
    wasReload: () => options.wasReload ?? false,
    ...(options.isOnline ? { isOnline: options.isOnline } : {}),
  });
  const fireControllerChange = () => {
    controller = { state: "activated" };
    for (const fn of listeners.get("controllerchange") ?? []) fn();
  };
  return {
    adopter,
    storage,
    fireControllerChange,
    reloads: () => reloads,
    updates: () => updates,
    syncs: () => syncs,
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i++) await Promise.resolve();
}

describe("post-outage feed recovery and loop guards", () => {
  test("parseServedRelayBuild validates build names and off, rejecting malformed values", () => {
    expect(parseServedRelayBuild(BUILD_OLD)).toBe(BUILD_OLD);
    expect(parseServedRelayBuild(`  ${BUILD_NEW}  `)).toBe(BUILD_NEW);
    expect(parseServedRelayBuild("off")).toBe("off");
    expect(parseServedRelayBuild("OFF")).toBe("off");
    expect(parseServedRelayBuild("")).toBeUndefined();
    expect(parseServedRelayBuild(null)).toBeUndefined();
    expect(parseServedRelayBuild("jig-relay-short")).toBeUndefined();
    expect(parseServedRelayBuild("other-value")).toBeUndefined();
    expect(RELAY_BUILD_HEADER).toBe("x-jig-relay-build");
  });

  test("asks once and reloads once after an outage longer than every adoption window", async () => {
    const t0 = Date.now();
    setSystemTime(new Date(t0));
    try {
      const h = makeRecoveryHarness();
      h.adopter.noteSync("unavailable");
      h.adopter.onFeedState(
        { phase: "connecting" },
        { phase: "offline", problem: "Can’t reach Jig." },
      );
      setSystemTime(new Date(t0 + 20_000));
      h.adopter.onFeedState(
        { phase: "offline", problem: "Can’t reach Jig." },
        { phase: "live", relayBuild: BUILD_NEW },
      );
      await flushMicrotasks();
      expect(h.updates()).toBe(1);
      expect(h.syncs()).toBe(0);
      expect(h.reloads()).toBe(0);

      h.fireControllerChange();
      expect(h.reloads()).toBe(1);

      // A further reconnect for the same build never asks or reloads again.
      setSystemTime(new Date(t0 + 45_000));
      h.adopter.onFeedState(
        { phase: "live", relayBuild: BUILD_NEW },
        { phase: "offline", problem: "Can’t reach Jig." },
      );
      setSystemTime(new Date(t0 + 65_000));
      h.adopter.onFeedState(
        { phase: "offline", problem: "Can’t reach Jig." },
        { phase: "live", relayBuild: BUILD_NEW },
      );
      await flushMicrotasks();
      expect(h.updates()).toBe(1);
      expect(h.reloads()).toBe(1);
    } finally {
      setSystemTime();
    }
  });

  test("switches off worker registration and reloads once when Hub returns with serviceWorker false", async () => {
    const t0 = Date.now();
    setSystemTime(new Date(t0));
    try {
      const h = makeRecoveryHarness({ syncOutcome: () => "off" });
      h.adopter.noteSync("unavailable");
      h.adopter.onFeedState(
        { phase: "connecting" },
        { phase: "offline", problem: "Can’t reach Jig." },
      );
      setSystemTime(new Date(t0 + 20_000));
      h.adopter.onFeedState(
        { phase: "offline", problem: "Can’t reach Jig." },
        { phase: "live", relayBuild: "off" },
      );
      await flushMicrotasks();
      expect(h.syncs()).toBe(1);
      expect(h.updates()).toBe(0);
      expect(h.reloads()).toBe(1);
    } finally {
      setSystemTime();
    }
  });

  test("never reloads while a person is writing or has a dialog open, even after outage recovery", async () => {
    const t0 = Date.now();
    setSystemTime(new Date(t0));
    try {
      for (const busy of ["dialog", "textarea"] as const) {
        const upgrade = makeRecoveryHarness({ busy });
        upgrade.adopter.onFeedState(
          { phase: "live" },
          { phase: "offline", problem: "Can’t reach Jig." },
        );
        setSystemTime(new Date(t0 + 20_000));
        upgrade.adopter.onFeedState(
          { phase: "offline", problem: "Can’t reach Jig." },
          { phase: "live", relayBuild: BUILD_NEW },
        );
        await flushMicrotasks();
        upgrade.fireControllerChange();
        expect(upgrade.reloads()).toBe(0);

        const off = makeRecoveryHarness({ busy, syncOutcome: () => "off" });
        off.adopter.onFeedState(
          { phase: "live" },
          { phase: "offline", problem: "Can’t reach Jig." },
        );
        setSystemTime(new Date(t0 + 40_000));
        off.adopter.onFeedState(
          { phase: "offline", problem: "Can’t reach Jig." },
          { phase: "live", relayBuild: "off" },
        );
        await flushMicrotasks();
        expect(off.syncs()).toBe(1);
        expect(off.reloads()).toBe(0);
      }
    } finally {
      setSystemTime();
    }
  });

  test("never reloads twice in a row and never loops when the Hub flaps up and down", async () => {
    const t0 = Date.now();
    setSystemTime(new Date(t0));
    try {
      // 1. Flapping Hub failing /sw.js respects the cooldown and stops once a check succeeds.
      let ok = false;
      const flapping = makeRecoveryHarness({ updateOk: () => ok });
      flapping.adopter.onFeedState(
        { phase: "live" },
        { phase: "offline", problem: "Can’t reach Jig." },
      );
      setSystemTime(new Date(t0 + 20_000));
      flapping.adopter.onFeedState(
        { phase: "offline", problem: "Can’t reach Jig." },
        { phase: "live", relayBuild: BUILD_NEW },
      );
      await flushMicrotasks();
      expect(flapping.updates()).toBe(1);

      // Immediate flap within 10 s cooldown triggers zero additional checks.
      setSystemTime(new Date(t0 + 23_000));
      flapping.adopter.onFeedState(
        { phase: "live", relayBuild: BUILD_NEW },
        { phase: "offline", problem: "Can’t reach Jig." },
      );
      setSystemTime(new Date(t0 + 25_000));
      flapping.adopter.onFeedState(
        { phase: "offline", problem: "Can’t reach Jig." },
        { phase: "live", relayBuild: BUILD_NEW },
      );
      await flushMicrotasks();
      expect(flapping.updates()).toBe(1);

      // After cooldown, one retry succeeds; further flaps for the same build make zero requests.
      ok = true;
      setSystemTime(new Date(t0 + 35_000));
      flapping.adopter.onFeedState(
        { phase: "live", relayBuild: BUILD_NEW },
        { phase: "offline", problem: "Can’t reach Jig." },
      );
      setSystemTime(new Date(t0 + 40_000));
      flapping.adopter.onFeedState(
        { phase: "offline", problem: "Can’t reach Jig." },
        { phase: "live", relayBuild: BUILD_NEW },
      );
      await flushMicrotasks();
      expect(flapping.updates()).toBe(2);

      setSystemTime(new Date(t0 + 60_000));
      flapping.adopter.onFeedState(
        { phase: "live", relayBuild: BUILD_NEW },
        { phase: "offline", problem: "Can’t reach Jig." },
      );
      setSystemTime(new Date(t0 + 80_000));
      flapping.adopter.onFeedState(
        { phase: "offline", problem: "Can’t reach Jig." },
        { phase: "live", relayBuild: BUILD_NEW },
      );
      await flushMicrotasks();
      expect(flapping.updates()).toBe(2);

      // 2. After an automatic reload that still lands on BUILD_OLD, never reload twice in a row.
      const sharedStorage = memorySessionStorage();
      const first = makeRecoveryHarness({ storage: sharedStorage });
      first.adopter.onFeedState(
        { phase: "live" },
        { phase: "offline", problem: "Can’t reach Jig." },
      );
      setSystemTime(new Date(t0 + 100_000));
      first.adopter.onFeedState(
        { phase: "offline", problem: "Can’t reach Jig." },
        { phase: "live", relayBuild: BUILD_NEW },
      );
      await flushMicrotasks();
      first.fireControllerChange();
      expect(first.reloads()).toBe(1);

      const second = makeRecoveryHarness({
        storage: sharedStorage,
        wasReload: true,
      });
      second.adopter.onFeedState(
        { phase: "live" },
        { phase: "offline", problem: "Can’t reach Jig." },
      );
      setSystemTime(new Date(t0 + 125_000));
      second.adopter.onFeedState(
        { phase: "offline", problem: "Can’t reach Jig." },
        { phase: "live", relayBuild: BUILD_NEW },
      );
      await flushMicrotasks();
      second.fireControllerChange();
      expect(second.reloads()).toBe(0);

      // 3. Even when the page moved to BUILD_NEW, flapping back to BUILD_OLD within 10 s does not loop.
      const bounced = makeRecoveryHarness({
        build: BUILD_NEW,
        storage: sharedStorage,
        wasReload: true,
      });
      setSystemTime(new Date(t0 + 103_000));
      bounced.adopter.onFeedState(
        { phase: "live", relayBuild: BUILD_NEW },
        { phase: "offline", problem: "Can’t reach Jig." },
      );
      setSystemTime(new Date(t0 + 105_000));
      bounced.adopter.onFeedState(
        { phase: "offline", problem: "Can’t reach Jig." },
        { phase: "live", relayBuild: BUILD_OLD },
      );
      await flushMicrotasks();
      bounced.fireControllerChange();
      expect(bounced.reloads()).toBe(0);
    } finally {
      setSystemTime();
    }
  });

  test("makes no /sw.js request on short hiccups, hidden-tab switches, or same-build reconnects", async () => {
    const t0 = Date.now();
    setSystemTime(new Date(t0));
    try {
      const h = makeRecoveryHarness();
      // Same-build reconnect even after a 20 s outage: zero requests.
      h.adopter.onFeedState(
        { phase: "live", relayBuild: BUILD_OLD },
        { phase: "offline", problem: "Can’t reach Jig." },
      );
      setSystemTime(new Date(t0 + 20_000));
      h.adopter.onFeedState(
        { phase: "offline", problem: "Can’t reach Jig." },
        { phase: "live", relayBuild: BUILD_OLD },
      );
      await flushMicrotasks();
      expect(h.updates()).toBe(0);
      expect(h.syncs()).toBe(0);

      // Hidden-tab pause (offline with no problem while online): zero requests even without header.
      h.adopter.onFeedState({ phase: "live" }, { phase: "offline" });
      setSystemTime(new Date(t0 + 40_000));
      h.adopter.onFeedState({ phase: "offline" }, { phase: "live" });
      await flushMicrotasks();
      expect(h.updates()).toBe(0);
      expect(h.syncs()).toBe(0);

      // Legacy Hub (no X-Jig-Relay-Build header) with a short 2 s hiccup: zero requests.
      h.adopter.onFeedState(
        { phase: "live" },
        { phase: "offline", problem: "Can’t reach Jig." },
      );
      setSystemTime(new Date(t0 + 42_000));
      h.adopter.onFeedState(
        { phase: "offline", problem: "Can’t reach Jig." },
        { phase: "live" },
      );
      await flushMicrotasks();
      expect(h.updates()).toBe(0);
      expect(h.syncs()).toBe(0);

      // Legacy Hub with a sustained 20 s outage: checks /sw.js once and adopts.
      h.adopter.onFeedState(
        { phase: "live" },
        { phase: "offline", problem: "Can’t reach Jig." },
      );
      setSystemTime(new Date(t0 + 62_000));
      h.adopter.onFeedState(
        { phase: "offline", problem: "Can’t reach Jig." },
        { phase: "live" },
      );
      await flushMicrotasks();
      expect(h.syncs()).toBe(1);
      expect(h.updates()).toBe(1);
      h.fireControllerChange();
      expect(h.reloads()).toBe(1);
    } finally {
      setSystemTime();
    }
  });

  test("second tab whose controller already moved before feed recovery reloads without re-fetching /sw.js", async () => {
    const t0 = Date.now();
    setSystemTime(new Date(t0));
    try {
      const h = makeRecoveryHarness();
      h.adopter.onFeedState(
        { phase: "live" },
        { phase: "offline", problem: "Can’t reach Jig." },
      );
      // Outage lasts past ADOPT_MS; another tab updates the worker first.
      setSystemTime(new Date(t0 + 20_000));
      h.fireControllerChange();
      expect(h.reloads()).toBe(0);

      // Now this tab's feed recovers: adopts immediately with zero /sw.js calls.
      h.adopter.onFeedState(
        { phase: "offline", problem: "Can’t reach Jig." },
        { phase: "live", relayBuild: BUILD_NEW },
      );
      await flushMicrotasks();
      expect(h.updates()).toBe(0);
      expect(h.syncs()).toBe(0);
      expect(h.reloads()).toBe(1);
    } finally {
      setSystemTime();
    }
  });
});
