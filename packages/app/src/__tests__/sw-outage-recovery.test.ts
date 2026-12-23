import { describe, expect, setSystemTime, test } from "bun:test";
import { Window } from "happy-dom";
import {
  parseServedRelayBuild,
  RELAY_BUILD_HEADER,
  SERVICE_WORKER_OFF_HEADER,
} from "../sw-policy.ts";
import {
  adoptDashboardReleases,
  syncServiceWorker,
  type SyncOutcome,
} from "../sw-register.ts";
import { SW_ORIGIN as ORIGIN } from "./sw-fixture.ts";

const BUILD_OLD = "jig-relay-111111111111111111111111";
const BUILD_NEW = "jig-relay-222222222222222222222222";
const BUILD_MIDDLE = "jig-relay-333333333333333333333333";

function buildController(build: string | null) {
  return {
    state: "activated",
    postMessage(_message: unknown, transfer?: Transferable[]) {
      const port = transfer?.[0];
      if (port instanceof MessagePort) {
        port.postMessage({ build });
        port.close();
      }
    },
  };
}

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
    readonly retryCooldownMs?: number;
    readonly retryScheduleMs?: readonly number[];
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
  const regListeners = new Map<string, (() => void)[]>();
  let controller =
    options.hasRegistration === false ? null : buildController(build);
  let reloads = 0;
  let updates = 0;
  let syncs = 0;
  const registration: {
    active: typeof controller;
    waiting: { state?: string } | null;
    installing: {
      state?: string;
      addEventListener?(type: "statechange", fn: () => void): void;
      removeEventListener?(type: "statechange", fn: () => void): void;
    } | null;
    unregister(): Promise<boolean>;
    update(): Promise<undefined>;
    addEventListener(type: string, fn: () => void): void;
  } = {
    active: controller,
    waiting: null,
    installing: null,
    async unregister() {
      return true;
    },
    async update() {
      return undefined;
    },
    addEventListener(type, fn) {
      const list = regListeners.get(type) ?? [];
      list.push(fn);
      regListeners.set(type, list);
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
    ...(options.retryCooldownMs === undefined
      ? {}
      : { retryCooldownMs: options.retryCooldownMs }),
    ...(options.retryScheduleMs === undefined
      ? {}
      : { retryScheduleMs: options.retryScheduleMs }),
  });
  const fireControllerChange = (served = BUILD_NEW) => {
    controller = buildController(served);
    registration.active = controller;
    for (const fn of listeners.get("controllerchange") ?? []) fn();
  };
  const fireUpdateFound = () => {
    for (const fn of regListeners.get("updatefound") ?? []) fn();
  };
  return {
    win,
    page,
    registration,
    adopter,
    storage,
    fireControllerChange,
    fireUpdateFound,
    reloads: () => reloads,
    updates: () => updates,
    syncs: () => syncs,
  };
}

async function flushMicrotasks(): Promise<void> {
  await Bun.sleep(1);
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
    expect(RELAY_BUILD_HEADER).toBe("x-jig-dashboard-build");
  });

  test("an intermediate controller leaves the named release pending", async () => {
    const h = makeRecoveryHarness();
    h.adopter.onFeedState(
      { phase: "connecting" },
      { phase: "live", relayBuild: BUILD_NEW },
    );
    await flushMicrotasks();
    h.fireControllerChange(BUILD_MIDDLE);
    await flushMicrotasks();
    expect(h.reloads()).toBe(0);
    h.fireControllerChange(BUILD_NEW);
    await flushMicrotasks();
    expect(h.reloads()).toBe(1);
  });

  test("one reload per named build survives loading an intermediate page", async () => {
    const t0 = Date.now();
    const storage = memorySessionStorage();
    try {
      const first = makeRecoveryHarness({ storage });
      first.adopter.onFeedState(
        { phase: "connecting" },
        { phase: "live", relayBuild: BUILD_NEW },
      );
      await flushMicrotasks();
      first.fireControllerChange();
      await flushMicrotasks();
      expect(first.reloads()).toBe(1);

      setSystemTime(new Date(t0 + 30_000));
      const second = makeRecoveryHarness({
        build: BUILD_MIDDLE,
        storage,
        wasReload: true,
      });
      second.adopter.onFeedState(
        { phase: "connecting" },
        { phase: "live", relayBuild: BUILD_NEW },
      );
      await flushMicrotasks();
      second.fireControllerChange();
      await flushMicrotasks();
      expect(second.reloads()).toBe(0);
    } finally {
      setSystemTime();
    }
  });

  test("a return to Live starts a fresh bounded series after exhaustion", async () => {
    const h = makeRecoveryHarness({ retryCooldownMs: 1, retryScheduleMs: [5] });
    const live = { phase: "live", relayBuild: BUILD_NEW };
    const offline = { phase: "offline", problem: "Can’t reach Jig." };
    h.adopter.onFeedState(offline, live);
    await Bun.sleep(30);
    expect(h.updates()).toBe(2);
    h.adopter.onFeedState(live, offline);
    h.adopter.onFeedState(offline, live);
    await Bun.sleep(30);
    expect(h.updates()).toBe(4);
    expect(h.reloads()).toBe(0);
  });

  test("bounds checks across five minutes of returns to Live and looks again when the budget opens", async () => {
    const start = Date.now();
    const h = makeRecoveryHarness();
    const live = { phase: "live", relayBuild: BUILD_NEW };
    const offline = { phase: "offline", problem: "Can’t reach Jig." };
    try {
      for (let flap = 0; flap <= 28; flap += 1) {
        setSystemTime(new Date(start + flap * 10_500));
        h.adopter.onFeedState(live, offline);
        h.adopter.onFeedState(offline, live);
        await flushMicrotasks();
      }
      expect(h.updates()).toBe(6);
      expect(h.reloads()).toBe(0);

      setSystemTime(new Date(start + 300_100));
      h.adopter.onFeedState(live, offline);
      h.adopter.onFeedState(offline, live);
      await flushMicrotasks();
      expect(h.updates()).toBe(7);
      h.fireControllerChange();
      await flushMicrotasks();
      expect(h.reloads()).toBe(1);
    } finally {
      setSystemTime();
    }
  });

  test("accepts a matching controller after the last look and past thirteen seconds", async () => {
    const t0 = Date.now();
    try {
      const h = makeRecoveryHarness({ retryScheduleMs: [] });
      h.adopter.onFeedState(
        { phase: "connecting" },
        { phase: "live", relayBuild: BUILD_NEW },
      );
      await flushMicrotasks();
      expect(h.updates()).toBe(1);
      setSystemTime(new Date(t0 + 13_500));
      h.fireControllerChange();
      await flushMicrotasks();
      expect(h.reloads()).toBe(1);
    } finally {
      setSystemTime();
    }
  });

  test("asks once and reloads once after an outage longer than every adoption window", async () => {
    const t0 = Date.now();
    setSystemTime(new Date(t0));
    try {
      const h = makeRecoveryHarness();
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
      await flushMicrotasks();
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
        await flushMicrotasks();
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
        expect(off.syncs()).toBe(0);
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

      // After cooldown, one retry installs a new worker; further flaps make zero requests.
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
      flapping.fireControllerChange();
      await flushMicrotasks();
      expect(flapping.reloads()).toBe(1);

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
      await flushMicrotasks();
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
      await flushMicrotasks();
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
      bounced.fireControllerChange(BUILD_OLD);
      await flushMicrotasks();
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
      await flushMicrotasks();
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
      await flushMicrotasks();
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

  test("busy page that suppressed an off-switch reload still reloads once idle after a long absence", async () => {
    const t0 = Date.now();
    setSystemTime(new Date(t0));
    try {
      const h = makeRecoveryHarness({
        busy: "dialog",
        syncOutcome: () => "off",
      });
      h.adopter.onFeedState(
        { phase: "live" },
        { phase: "offline", problem: "Can’t reach Jig." },
      );
      setSystemTime(new Date(t0 + 20_000));
      h.adopter.onFeedState(
        { phase: "offline", problem: "Can’t reach Jig." },
        { phase: "live", relayBuild: "off" },
      );
      await flushMicrotasks();
      expect(h.syncs()).toBe(0);
      expect(h.reloads()).toBe(0);

      // Once the dialog closes and the person returns after a long absence, reload proceeds.
      h.page.querySelector("dialog")?.removeAttribute("open");
      Object.defineProperty(h.page, "visibilityState", {
        configurable: true,
        value: "hidden",
      });
      h.win.document.dispatchEvent(new h.win.Event("visibilitychange"));
      setSystemTime(new Date(t0 + 2 * 60 * 60_000));
      Object.defineProperty(h.page, "visibilityState", {
        configurable: true,
        value: "visible",
      });
      h.win.document.dispatchEvent(new h.win.Event("visibilitychange"));
      await flushMicrotasks();
      expect(h.syncs()).toBe(1);
      expect(h.reloads()).toBe(1);
    } finally {
      setSystemTime();
    }
  });

  test("network-loaded page cleans up an existing registration on off-switch, and skips when none exists", async () => {
    const t0 = Date.now();
    setSystemTime(new Date(t0));
    try {
      const withReg = makeRecoveryHarness({
        build: null,
        hasRegistration: true,
        syncOutcome: () => "off",
      });
      withReg.adopter.onFeedState(
        { phase: "connecting" },
        { phase: "offline", problem: "Can’t reach Jig." },
      );
      setSystemTime(new Date(t0 + 20_000));
      withReg.adopter.onFeedState(
        { phase: "offline", problem: "Can’t reach Jig." },
        { phase: "live", relayBuild: "off" },
      );
      await flushMicrotasks();
      expect(withReg.syncs()).toBe(1);
      expect(withReg.reloads()).toBe(0);

      const withoutReg = makeRecoveryHarness({
        build: null,
        hasRegistration: false,
        syncOutcome: () => "off",
      });
      withoutReg.adopter.onFeedState(
        { phase: "connecting" },
        { phase: "offline", problem: "Can’t reach Jig." },
      );
      setSystemTime(new Date(t0 + 40_000));
      withoutReg.adopter.onFeedState(
        { phase: "offline", problem: "Can’t reach Jig." },
        { phase: "live", relayBuild: "off" },
      );
      await flushMicrotasks();
      expect(withoutReg.syncs()).toBe(0);
      expect(withoutReg.reloads()).toBe(0);
    } finally {
      setSystemTime();
    }
  });

  test("failed worker installation allows retry on a later recovery", async () => {
    const t0 = Date.now();
    setSystemTime(new Date(t0));
    try {
      const stateListeners: (() => void)[] = [];
      const installing = {
        state: "installing",
        addEventListener(_type: "statechange", fn: () => void) {
          stateListeners.push(fn);
        },
        removeEventListener(_type: "statechange", fn: () => void) {
          const i = stateListeners.indexOf(fn);
          if (i >= 0) stateListeners.splice(i, 1);
        },
      };
      const h = makeRecoveryHarness();
      (h.registration as { installing: typeof installing | null }).installing =
        installing;

      h.adopter.onFeedState(
        { phase: "live" },
        { phase: "offline", problem: "Can’t reach Jig." },
      );
      setSystemTime(new Date(t0 + 20_000));
      h.adopter.onFeedState(
        { phase: "offline", problem: "Can’t reach Jig." },
        { phase: "live", relayBuild: BUILD_NEW },
      );
      await flushMicrotasks();
      expect(h.updates()).toBe(1);

      // Simulate installBuild rejecting so the installing worker becomes redundant.
      installing.state = "redundant";
      for (const fn of [...stateListeners]) fn();
      (h.registration as { installing: typeof installing | null }).installing =
        null;

      setSystemTime(new Date(t0 + 35_000));
      h.adopter.onFeedState(
        { phase: "live", relayBuild: BUILD_NEW },
        { phase: "offline", problem: "Can’t reach Jig." },
      );
      setSystemTime(new Date(t0 + 55_000));
      h.adopter.onFeedState(
        { phase: "offline", problem: "Can’t reach Jig." },
        { phase: "live", relayBuild: BUILD_NEW },
      );
      await flushMicrotasks();
      expect(h.updates()).toBe(2);
    } finally {
      setSystemTime();
    }
  });

  test("recovery deferred during cooldown retries once after cooldown even while feed stays live", async () => {
    let ok = false;
    const h = makeRecoveryHarness({
      updateOk: () => ok,
      retryCooldownMs: 25,
    });
    h.adopter.onFeedState(
      { phase: "live" },
      { phase: "offline", problem: "Can’t reach Jig." },
    );
    h.adopter.onFeedState(
      { phase: "offline", problem: "Can’t reach Jig." },
      { phase: "live", relayBuild: BUILD_NEW },
    );
    await flushMicrotasks();
    expect(h.updates()).toBe(1);

    // Feed flaps and returns during cooldown, then stays live indefinitely.
    ok = true;
    h.adopter.onFeedState(
      { phase: "live", relayBuild: BUILD_NEW },
      { phase: "offline", problem: "Can’t reach Jig." },
    );
    h.adopter.onFeedState(
      { phase: "offline", problem: "Can’t reach Jig." },
      { phase: "live", relayBuild: BUILD_NEW },
    );
    await flushMicrotasks();
    expect(h.updates()).toBe(1);

    const deadline = Date.now() + 2_000;
    while (h.updates() < 2 && Date.now() < deadline) {
      await Bun.sleep(10);
    }
    expect(h.updates()).toBe(2);
    h.fireControllerChange();
    await flushMicrotasks();
    expect(h.reloads()).toBe(1);
  });

  test("staggered release retries at growing delays and stops after exhausting the budget when front never catches up", async () => {
    const timestamps: number[] = [];
    const h = makeRecoveryHarness({
      retryCooldownMs: 10,
      retryScheduleMs: [25, 55, 110],
      updateOk: () => {
        timestamps.push(Date.now());
        return true;
      },
    });
    h.adopter.onFeedState(
      { phase: "live" },
      { phase: "offline", problem: "Can’t reach Jig." },
    );
    h.adopter.onFeedState(
      { phase: "offline", problem: "Can’t reach Jig." },
      { phase: "live", relayBuild: BUILD_NEW },
    );
    const deadline = Date.now() + 2_000;
    while (h.updates() < 4 && Date.now() < deadline) {
      await Bun.sleep(10);
    }
    expect(h.updates()).toBe(4);
    expect(h.reloads()).toBe(0);
    // Distances grow across the retries.
    const d1 = (timestamps[1] ?? 0) - (timestamps[0] ?? 0);
    const d2 = (timestamps[2] ?? 0) - (timestamps[1] ?? 0);
    const d3 = (timestamps[3] ?? 0) - (timestamps[2] ?? 0);
    expect(d1).toBeGreaterThanOrEqual(15);
    expect(d2).toBeGreaterThan(d1);
    expect(d3).toBeGreaterThan(d2);

    // The series ends while the feed stays Live.
    await Bun.sleep(160);
    expect(h.updates()).toBe(4);
    expect(h.reloads()).toBe(0);
  });

  test("staggered release adopts once front catches up on timed retry or later Live return, and respects busy pages", async () => {
    let frontUpdated = false;
    const idle = makeRecoveryHarness({
      retryCooldownMs: 10,
      retryScheduleMs: [35, 120, 300],
      updateOk: () => {
        if (frontUpdated)
          idle.registration.installing = { state: "installing" };
        return true;
      },
    });
    idle.adopter.onFeedState(
      { phase: "live" },
      { phase: "offline", problem: "Can’t reach Jig." },
    );
    idle.adopter.onFeedState(
      { phase: "offline", problem: "Can’t reach Jig." },
      { phase: "live", relayBuild: BUILD_NEW },
    );
    await flushMicrotasks();
    expect(idle.updates()).toBe(1);
    expect(idle.reloads()).toBe(0);

    frontUpdated = true;
    const deadline = Date.now() + 1_500;
    while (idle.updates() < 2 && Date.now() < deadline) {
      await Bun.sleep(10);
    }
    expect(idle.updates()).toBe(2);
    idle.fireControllerChange();
    await flushMicrotasks();
    expect(idle.reloads()).toBe(1);

    // A busy tab neither checks the front nor reloads after another tab finds the build.
    const busy = makeRecoveryHarness({
      busy: "dialog",
      retryCooldownMs: 10,
      retryScheduleMs: [35, 120, 300],
    });
    busy.adopter.onFeedState(
      { phase: "live" },
      { phase: "offline", problem: "Can’t reach Jig." },
    );
    busy.adopter.onFeedState(
      { phase: "offline", problem: "Can’t reach Jig." },
      { phase: "live", relayBuild: BUILD_NEW },
    );
    await flushMicrotasks();
    expect(busy.updates()).toBe(0);
    busy.fireControllerChange();
    await flushMicrotasks();
    expect(busy.reloads()).toBe(0);
    await Bun.sleep(80);
    expect(busy.updates()).toBe(0);
  });

  test("split worker-off retries while staying Live until front switches off, or stops at cap", async () => {
    let frontOff = false;
    const split = makeRecoveryHarness({
      retryCooldownMs: 10,
      retryScheduleMs: [30, 80, 160],
      syncOutcome: () => (frontOff ? "off" : "registered"),
    });
    split.adopter.onFeedState(
      { phase: "live" },
      { phase: "offline", problem: "Can’t reach Jig." },
    );
    split.adopter.onFeedState(
      { phase: "offline", problem: "Can’t reach Jig." },
      { phase: "live", relayBuild: "off" },
    );
    await flushMicrotasks();
    expect(split.syncs()).toBe(1);
    expect(split.reloads()).toBe(0);

    frontOff = true;
    const deadline = Date.now() + 1_500;
    while (split.reloads() < 1 && Date.now() < deadline) {
      await Bun.sleep(10);
    }
    expect(split.syncs()).toBe(2);
    expect(split.reloads()).toBe(1);

    // If front never switches off, stops after 4 syncs.
    const stuck = makeRecoveryHarness({
      retryCooldownMs: 10,
      retryScheduleMs: [20, 40, 80],
      syncOutcome: () => "registered",
    });
    stuck.adopter.onFeedState(
      { phase: "live" },
      { phase: "offline", problem: "Can’t reach Jig." },
    );
    stuck.adopter.onFeedState(
      { phase: "offline", problem: "Can’t reach Jig." },
      { phase: "live", relayBuild: "off" },
    );
    const stuckDeadline = Date.now() + 1_500;
    while (stuck.syncs() < 4 && Date.now() < stuckDeadline) {
      await Bun.sleep(10);
    }
    await Bun.sleep(120);
    expect(stuck.syncs()).toBe(4);
    expect(stuck.reloads()).toBe(0);
  });

  test("startup leaves a controlled page alone until the hub names a different build", async () => {
    const h = makeRecoveryHarness({
      retryCooldownMs: 10,
      retryScheduleMs: [35, 100, 200],
    });
    h.adopter.start();
    await flushMicrotasks();
    expect(h.syncs()).toBe(0);
    h.adopter.onFeedState(
      { phase: "connecting" },
      { phase: "live", relayBuild: BUILD_NEW },
    );
    await flushMicrotasks();
    expect(h.updates()).toBe(1);
  });

  test("syncServiceWorker bounds fetch with an AbortSignal and returns unavailable when off cleanup fails", async () => {
    let seenSignal: AbortSignal | null | undefined;
    const outcome = await syncServiceWorker({
      fetch: async (_url, init) => {
        seenSignal = init.signal;
        return new Response("", {
          status: 200,
          headers: { [SERVICE_WORKER_OFF_HEADER]: "off" },
        });
      },
      serviceWorker: {
        controller: null,
        async register() {
          return undefined;
        },
        async getRegistrations() {
          throw new Error("storage locked");
        },
      },
    });
    expect(seenSignal).toBeInstanceOf(AbortSignal);
    expect(outcome).toBe("unavailable");
  });
});
