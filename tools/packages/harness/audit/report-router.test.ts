/**
 * Unit tests for the audit sheet's scroll router: session-history key stack
 * mirroring, unsaved position retention across immediate Back departures and
 * Forward restoration, and discarding only keys a new entry removes from
 * history.
 */
import { describe, expect, test } from "bun:test";
import { DATA_BLOCK_ID } from "../../../../packages/harness/src/skills/audit/report/data.ts";
import { REPORT_SCRIPT } from "../../../../packages/harness/src/skills/audit/report/script.ts";
import {
  createScrollRouter,
  type ScrollHistoryState,
  type ScrollRouter,
  type ScrollRouterHost,
} from "../../../../packages/harness/src/skills/audit/report/scroll-router.ts";

interface HistoryEntry {
  url: string;
  state: unknown;
}

interface Arrival {
  hash: string;
  oldHash: string;
  first: boolean;
  restoreY: number | null;
}

/**
 * In-memory browser history + timer harness for directly driving
 * `createScrollRouter` without a DOM.
 */
function createRouterHarness(options?: {
  initialUrl?: string;
  initialState?: unknown;
  initialEntries?: HistoryEntry[];
  initialIndex?: number;
  initialScrollY?: number;
  throwOnReplaceState?: boolean;
  throwOnPushState?: boolean;
  keyPrefix?: string;
  maxHistory?: number;
  factory?: typeof createScrollRouter;
}) {
  const base = "file:///audit.html";
  let navSeq = 0;
  const navIds: string[] = [];
  const entries: HistoryEntry[] = options?.initialEntries
    ? options.initialEntries.map((entry) => {
        navIds.push(`n${++navSeq}`);
        return { ...entry };
      })
    : [
        {
          url: options?.initialUrl ?? base,
          state: options?.initialState ?? null,
        },
      ];
  if (!options?.initialEntries) navIds.push(`n${++navSeq}`);
  const maxHistory = options?.maxHistory;
  const liveEnabled = maxHistory !== undefined;
  let idx = options?.initialIndex ?? 0;
  let scrollY = options?.initialScrollY ?? 0;
  let manualScrollRestoration = false;
  let throwOnReplaceState = options?.throwOnReplaceState ?? false;
  let throwOnPushState = options?.throwOnPushState ?? false;
  const keyPrefix = options?.keyPrefix ?? "k";
  let keySeq = 0;
  let timerSeq = 1;
  const timers = new Map<number, () => void>();
  const arrivals: Arrival[] = [];

  function trimHistory() {
    if (maxHistory === undefined) return;
    while (entries.length > maxHistory) {
      entries.shift();
      navIds.shift();
      idx--;
    }
  }

  const host: ScrollRouterHost = {
    href: () => entries[idx]?.url ?? base,
    baseUrl: () => "/audit.html",
    scrollY: () => scrollY,
    state: () => entries[idx]?.state ?? null,
    setManualScrollRestoration: () => {
      manualScrollRestoration = true;
    },
    replaceState: (state: ScrollHistoryState) => {
      if (throwOnReplaceState) throw new Error("replaceState blocked");
      const cur = entries[idx];
      if (cur) cur.state = state;
    },
    pushState: (state: ScrollHistoryState, url: string) => {
      if (throwOnPushState) throw new Error("pushState blocked");
      entries.splice(idx + 1);
      navIds.splice(idx + 1);
      const nextUrl = url.startsWith("#") ? base + url : base;
      entries.push({ url: nextUrl, state });
      navIds.push(`n${++navSeq}`);
      idx = entries.length - 1;
      trimHistory();
    },
    setTimeout: (fn: () => void) => {
      const id = timerSeq++;
      timers.set(id, fn);
      return id;
    },
    clearTimeout: (handle: unknown) => {
      timers.delete(handle as number);
    },
    arrive: (
      hash: string,
      oldHash: string,
      first: boolean,
      restoreY: number | null,
    ) => {
      arrivals.push({ hash, oldHash, first, restoreY });
      if (restoreY !== null) scrollY = restoreY;
    },
    nextKey: () => `${keyPrefix}${++keySeq}`,
    ...(liveEnabled
      ? { liveHistory: () => ({ ids: [...navIds], index: idx }) }
      : {}),
  };

  const factory = options?.factory ?? createScrollRouter;
  const router: ScrollRouter = factory(host);
  router.start();

  return {
    router,
    arrivals,
    get manualScrollRestoration() {
      return manualScrollRestoration;
    },
    get scrollY() {
      return scrollY;
    },
    get historyIndex() {
      return idx;
    },
    get historyEntries() {
      return entries;
    },
    get pendingTimerCount() {
      return timers.size;
    },
    setThrowOnReplaceState(value: boolean) {
      throwOnReplaceState = value;
    },
    setThrowOnPushState(value: boolean) {
      throwOnPushState = value;
    },
    /** Move scrollY synchronously without firing a scroll event (e.g. instant scroll + Back). */
    setScrollInstant(y: number) {
      scrollY = y;
    },
    /** Move scrollY and deliver a window `scroll` event. */
    scroll(y: number) {
      scrollY = y;
      router.onScroll();
    },
    /** Run all pending delayed-save timers. */
    flushTimers() {
      const pending = [...timers.entries()];
      timers.clear();
      for (const [, fn] of pending) fn();
    },
    /** Simulate clicking an `<a href="#hash">` link (capture click persists current entry, then browser pushes fragment entry). */
    followLink(hash: string) {
      router.keepY();
      router.beforeLinkPush(hash);
      const oldUrl = entries[idx]?.url ?? base;
      entries.splice(idx + 1);
      navIds.splice(idx + 1);
      entries.push({ url: `${base}#${hash}`, state: null });
      navIds.push(`n${++navSeq}`);
      idx = entries.length - 1;
      trimHistory();
      router.onPopstate(null);
      router.onHashchange(oldUrl);
    },
    /** Simulate programmatic `location.hash = hash` (no click listener runs before navigation). */
    setLocationHash(hash: string) {
      const oldUrl = entries[idx]?.url ?? base;
      entries.splice(idx + 1);
      navIds.splice(idx + 1);
      entries.push({ url: hash ? `${base}#${hash}` : base, state: null });
      navIds.push(`n${++navSeq}`);
      idx = entries.length - 1;
      trimHistory();
      router.onPopstate(null);
      if ((entries[idx]?.url ?? base) !== oldUrl) router.onHashchange(oldUrl);
    },
    /** Simulate only the `popstate` half of a traversal (before the browser's queued `hashchange` fires). */
    popOnly(delta: number) {
      idx += delta;
      const target = entries[idx];
      if (!target) throw new Error(`history index ${idx} out of bounds`);
      router.onPopstate(target.state);
    },
    /** Simulate a history traversal (`history.go(delta)` / Back / Forward). */
    go(delta: number) {
      const oldUrl = entries[idx]?.url ?? base;
      idx += delta;
      const target = entries[idx];
      if (!target) throw new Error(`history index ${idx} out of bounds`);
      router.onPopstate(target.state);
      if (target.url !== oldUrl) router.onHashchange(oldUrl);
    },
    /** Simulate a traversal that delivers only `hashchange` (without `popstate`). */
    goHashOnly(delta: number) {
      const oldUrl = entries[idx]?.url ?? base;
      idx += delta;
      const target = entries[idx];
      if (!target) throw new Error(`history index ${idx} out of bounds`);
      router.onHashchange(oldUrl);
    },
  };
}

/**
 * Minimal browser-like harness for executing the embedded `REPORT_SCRIPT`
 * directly with a session-history stack so the rendered sheet script itself is
 * exercised without needing Chrome.
 */
function runEmbeddedScript() {
  const base = "file:///audit.html";
  const entries: HistoryEntry[] = [{ url: base, state: null }];
  let index = 0;
  let scrollY = 0;
  let scrollBehavior = "";
  let guideOn = false;

  const winListeners = new Map<string, ((event: unknown) => void)[]>();
  const docListeners = new Map<string, ((event: unknown) => void)[]>();
  const addListener = (
    map: Map<string, ((event: unknown) => void)[]>,
    type: string,
    fn: (event: unknown) => void,
  ) => {
    const list = map.get(type) ?? [];
    list.push(fn);
    map.set(type, list);
  };
  const emit = (
    map: Map<string, ((event: unknown) => void)[]>,
    type: string,
    event: unknown,
  ) => {
    for (const fn of map.get(type) ?? []) fn(event);
  };

  let nextTimerId = 1;
  const timers = new Map<number, () => void>();
  const setTimer = (fn: () => void) => {
    const id = nextTimerId++;
    timers.set(id, fn);
    return id;
  };
  const clearTimer = (id: number) => {
    timers.delete(id);
  };
  const flushTimers = () => {
    const pending = [...timers.entries()];
    timers.clear();
    for (const [, fn] of pending) fn();
  };

  const dataJson = JSON.stringify({
    source: {
      repository: { name: "example/repo" },
      recommendations: [],
    },
    record: {
      commit: "abcdef1234567",
      date: "2026-10-12",
      criteria: {},
    },
    report: "fp",
  });

  const makeEl = (id: string) => ({
    id,
    hidden: false,
    textContent: id === DATA_BLOCK_ID ? dataJson : "word ".repeat(50),
    style: { scrollBehavior: "" },
    scrollIntoView: () => undefined,
    closest: () => null,
    matches: () => false,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => undefined,
    getAttribute: () => null,
    cloneNode: () => ({
      textContent: "word ".repeat(50),
      querySelectorAll: () => [],
    }),
  });

  const elements = new Map<string, ReturnType<typeof makeEl>>([
    [DATA_BLOCK_ID, makeEl(DATA_BLOCK_ID)],
    ["guide", makeEl("guide")],
    ["d-M1", makeEl("d-M1")],
    ["d-M2", makeEl("d-M2")],
  ]);

  const docEl = {
    scrollHeight: 5000,
    clientHeight: 900,
    clientWidth: 1440,
    scrollTop: 0,
    style: {
      get scrollBehavior() {
        return scrollBehavior;
      },
      set scrollBehavior(v: string) {
        scrollBehavior = v;
      },
      setProperty: () => undefined,
    },
    classList: {
      add: (c: string) => {
        if (c === "guide-on") guideOn = true;
      },
      remove: (c: string) => {
        if (c === "guide-on") guideOn = false;
      },
      contains: (c: string) => (c === "guide-on" ? guideOn : false),
      toggle: (c: string, force?: boolean) => {
        if (c === "guide-on") guideOn = force ?? !guideOn;
        return guideOn;
      },
    },
  };

  const history = {
    scrollRestoration: "auto",
    get state() {
      return entries[index]?.state ?? null;
    },
    replaceState(state: unknown) {
      const cur = entries[index];
      if (cur) cur.state = state;
    },
    pushState(state: unknown, _title: string, url?: string) {
      entries.splice(index + 1);
      const nextUrl = url
        ? url.startsWith("#")
          ? base + url
          : base
        : (entries[index]?.url ?? base);
      entries.push({ url: nextUrl, state });
      index = entries.length - 1;
    },
  };

  const location = {
    get href() {
      return entries[index]?.url ?? base;
    },
    pathname: "/audit.html",
    search: "",
  };

  const win = {
    history,
    location,
    innerHeight: 900,
    get scrollY() {
      return scrollY;
    },
    scrollTo(opts: { top: number }) {
      scrollY = opts.top;
    },
    requestAnimationFrame(fn: () => void) {
      fn();
      return 1;
    },
    addEventListener(type: string, fn: (event: unknown) => void) {
      addListener(winListeners, type, fn);
    },
  };

  const doc = {
    documentElement: docEl,
    getElementById: (id: string) => elements.get(id) ?? null,
    querySelector: (q: string) => (q === "main" ? makeEl("main") : null),
    querySelectorAll: () => [],
    addEventListener(type: string, fn: (event: unknown) => void) {
      addListener(docListeners, type, fn);
    },
  };

  const storage = new Map<string, string>();
  const localStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => {
      storage.set(k, v);
    },
    removeItem: (k: string) => {
      storage.delete(k);
    },
  };

  const exec = new Function(
    "window",
    "document",
    "localStorage",
    "setTimeout",
    "clearTimeout",
    "navigator",
    REPORT_SCRIPT,
  );
  exec(win, doc, localStorage, setTimer, clearTimer, {});

  function scrollToAndEvent(y: number) {
    scrollY = y;
    emit(winListeners, "scroll", {});
  }

  function clickHashLink(hash: string) {
    emit(docListeners, "click", {
      button: 0,
      target: {
        closest: (q: string) =>
          q === 'a[href^="#"]' ? { getAttribute: () => `#${hash}` } : null,
      },
    });
    const oldURL = entries[index]?.url ?? base;
    entries.splice(index + 1);
    entries.push({ url: `${base}#${hash}`, state: null });
    index = entries.length - 1;
    emit(winListeners, "popstate", { state: null });
    emit(winListeners, "hashchange", { oldURL });
  }

  function pressEscape() {
    emit(docListeners, "keydown", { key: "Escape" });
  }

  function go(delta: number) {
    const oldURL = entries[index]?.url ?? base;
    index += delta;
    const next = entries[index];
    if (!next) throw new Error(`history index ${index} out of bounds`);
    emit(winListeners, "popstate", { state: next.state });
    if (next.url !== oldURL) emit(winListeners, "hashchange", { oldURL });
  }

  return {
    get scrollY() {
      return scrollY;
    },
    get guideOn() {
      return guideOn;
    },
    setScrollInstant(y: number) {
      scrollY = y;
    },
    scrollToAndEvent,
    clickHashLink,
    pressEscape,
    go,
    flushTimers,
  };
}

describe("scroll router module", () => {
  test("sets manual scroll restoration, mints an initial key, and restores a reloaded state", () => {
    const fresh = createRouterHarness();
    expect(fresh.manualScrollRestoration).toBe(true);
    expect(fresh.router.keys()).toEqual(["k1"]);
    expect(fresh.router.index()).toBe(0);
    expect(fresh.historyEntries[0]?.state).toEqual({ k: "k1", y: null, i: 0 });
    expect(fresh.arrivals).toEqual([
      { hash: "", oldHash: "", first: true, restoreY: null },
    ]);

    const reloaded = createRouterHarness({
      initialUrl: "file:///audit.html#guide",
      initialState: { k: "saved-key", y: 640, i: 3 },
    });
    expect(reloaded.router.keys()).toEqual(["saved-key"]);
    expect(reloaded.router.index()).toBe(0);
    expect(reloaded.scrollY).toBe(640);
    expect(reloaded.arrivals).toEqual([
      { hash: "guide", oldHash: "", first: true, restoreY: 640 },
    ]);
  });

  test("retains more than 20 unsaved immediate Back departures and restores every one on Forward", () => {
    const h = createRouterHarness();
    const count = 25;
    const hashes = ["d-M1", "d-M2"];

    for (let i = 0; i < count; i++) {
      h.followLink(hashes[i % 2] as string);
      h.scroll(100 + i);
    }
    h.flushTimers();
    expect(h.router.unsaved()).toEqual({});

    // Leave every entry via immediate Back before its 150 ms delayed save runs.
    const expected: number[] = [];
    for (let i = count - 1; i >= 0; i--) {
      const y = 2000 + i * 10;
      expected[i] = y;
      h.setScrollInstant(y);
      h.go(-1);
    }

    expect(h.router.index()).toBe(0);
    expect(Object.keys(h.router.unsaved())).toHaveLength(count);

    // Every Forward step restores its unsaved position rather than stale state.y.
    const restored: number[] = [];
    for (let i = 0; i < count; i++) {
      h.go(1);
      restored.push(h.scrollY);
    }
    expect(restored).toEqual(expected);

    // Jumping directly from the start to the oldest unsaved entry also restores it.
    h.go(-count);
    h.go(count);
    expect(h.scrollY).toBe(2000 + (count - 1) * 10);
  });

  test("drops only forward keys discarded by a new entry, preserving reachable back keys", () => {
    const h = createRouterHarness();
    h.scroll(50);
    h.followLink("d-M1"); // k2
    h.scroll(100);
    h.setLocationHash("d-M2"); // k3 (k2 left unsaved at 100!)
    h.followLink("d-M1"); // k4
    h.followLink("d-M2"); // k5
    h.flushTimers();

    // Immediate Back from k5 -> k4 -> k3, leaving k5 and k4 unsaved in forward stack.
    h.setScrollInstant(555);
    h.go(-1); // now at k4
    h.setScrollInstant(444);
    h.go(-1); // now at k3
    expect(h.router.keys()).toEqual(["k1", "k2", "k3", "k4", "k5"]);
    expect(h.router.index()).toBe(2);
    expect(h.router.unsaved()).toEqual({ k2: 100, k4: 444, k5: 555 });

    // A new link from k3 discards k4 and k5, but keeps k2 (reachable via Back).
    h.followLink("guide"); // k6
    expect(h.router.keys()).toEqual(["k1", "k2", "k3", "k6"]);
    expect(h.router.index()).toBe(3);
    expect(h.router.unsaved()).toEqual({ k2: 100 });

    // Going Back to k2 still restores its unsaved position.
    h.go(-2);
    expect(h.router.currentKey()).toBe("k2");
    expect(h.scrollY).toBe(100);
  });

  test("leave() persists the current entry and discards forward keys from stack and memory", () => {
    const h = createRouterHarness();
    h.scroll(300);
    h.followLink("guide"); // k2
    h.scroll(600);
    h.followLink("guide-levels"); // k3
    h.setScrollInstant(900);
    h.go(-1); // back to k2; k3 is unsaved at 900 in forward stack
    expect(h.router.unsaved()).toEqual({ k3: 900 });

    // Leaving the guide pushes a new entry (k4), saving k2 and dropping k3.
    h.router.leave("");
    expect(h.router.keys()).toEqual(["k1", "k2", "k4"]);
    expect(h.router.index()).toBe(2);
    expect(h.router.unsaved()).toEqual({});
    expect(h.historyEntries[1]?.state).toEqual({ k: "k2", y: 600, i: 1 });
  });

  test("holds no unsaved entries when walking Back through saved entries or branching repeatedly", () => {
    const h = createRouterHarness();
    const hashes = ["d-M1", "d-M2"];

    for (let i = 0; i < 40; i++) {
      h.followLink(hashes[i % 2] as string);
      h.scroll(100 + i);
    }
    h.flushTimers();
    for (let i = 0; i < 30; i++) {
      h.go(-1);
      expect(h.router.unsaved()).toEqual({});
    }

    // Branch 40 times after immediate Back: every discarded forward key is dropped.
    const branch = createRouterHarness();
    for (let i = 0; i < 40; i++) {
      const target = hashes[i % 2] as string;
      branch.followLink(target);
      branch.setScrollInstant(200 + i);
      branch.go(-1);
      expect(Object.keys(branch.router.unsaved())).toHaveLength(1);
      branch.followLink(target);
      expect(branch.router.unsaved()).toEqual({});
    }
    expect(branch.router.keys()).toHaveLength(41);
  });

  test("cancels a pending delayed save on popstate and clears unsaved when scroll returns to state.y", () => {
    const h = createRouterHarness();
    h.scroll(500);
    h.flushTimers();
    expect(h.historyEntries[0]?.state).toEqual({ k: "k1", y: 500, i: 0 });
    expect(h.router.unsaved()).toEqual({});

    // Scroll away and back to persistedY before the timer fires.
    h.scroll(800);
    expect(h.router.unsaved()).toEqual({ k1: 800 });
    h.scroll(500);
    expect(h.router.unsaved()).toEqual({});

    // Start a delayed save on k2, then go Back before it fires: timer must cancel
    // so flushing timers does not overwrite k1's history.state.
    h.followLink("d-M1");
    h.scroll(950);
    expect(h.pendingTimerCount).toBe(1);
    h.go(-1);
    expect(h.pendingTimerCount).toBe(0);
    h.flushTimers();
    expect(h.historyEntries[0]?.state).toEqual({ k: "k1", y: 500, i: 0 });
    expect(h.router.unsaved()).toEqual({ k2: 950 });
  });

  test("keeps positions in memory when replaceState throws and avoids double-minting on hashchange", () => {
    const h = createRouterHarness();
    h.followLink("d-M1"); // k2
    h.setThrowOnReplaceState(true);
    h.scroll(1234);
    h.flushTimers();
    expect(h.router.unsaved()).toEqual({ k2: 1234 });

    // Leaving and returning still restores 1234 from memory.
    h.go(-1);
    h.go(1);
    expect(h.scrollY).toBe(1234);

    // Following a new link while replaceState throws must mint only one key
    // across popstate + hashchange, and Forward back to that unkeyed entry
    // must keep its key and restore its in-memory scroll position.
    const countBefore = h.router.keys().length;
    h.followLink("d-M2");
    expect(h.router.keys()).toHaveLength(countBefore + 1);
    const unkeyedKey = h.router.currentKey();
    h.scroll(500);
    h.flushTimers();
    expect(h.historyEntries[h.historyIndex]?.state).toBeNull();
    h.go(-1);
    expect(h.scrollY).toBe(1234);
    h.go(1);
    expect(h.router.keys()).toHaveLength(countBefore + 1);
    expect(h.router.currentKey()).toBe(unkeyedKey);
    expect(h.scrollY).toBe(500);

    // A confirmed push to the same hash still mints a distinct key.
    h.go(-1);
    h.followLink("d-M2");
    expect(h.router.currentKey()).not.toBe(unkeyedKey);

    // Initial fragment entry whose replaceState fails stays reachable on Back,
    // including via hashchange without a prior popstate, even after a same-hash
    // link click that triggers no navigation.
    const init = createRouterHarness({
      initialUrl: "file:///audit.html#d-M1",
      throwOnReplaceState: true,
    });
    init.scroll(310);
    init.setLocationHash("d-M2");
    init.setThrowOnReplaceState(false);
    init.followLink("d-M1");
    init.scroll(90);
    init.flushTimers();
    init.router.beforeLinkPush("d-M1");
    init.go(-2);
    expect(init.scrollY).toBe(310);
    init.go(1);
    init.goHashOnly(-1);
    expect(init.scrollY).toBe(310);
  });

  test("reconciles live history eviction, legacy direction, and unkeyed identity", () => {
    const ev = createRouterHarness({ maxHistory: 5 });
    for (let i = 0; i < 8; i++) {
      ev.followLink(i % 2 === 0 ? "d-M1" : "d-M2");
      ev.setScrollInstant(100 + i);
      ev.go(-1);
      ev.setScrollInstant(200 + i);
      ev.go(1);
      // Leave current unsaved while pushing past the 5-entry browser limit.
      ev.scroll(300 + i);
    }
    expect(ev.router.keys()).toHaveLength(5);
    expect(ev.router.unsaved()).not.toHaveProperty("k1");
    expect(ev.router.unsaved()).not.toHaveProperty("k2");

    const legFwd = createRouterHarness({
      initialEntries: [
        { url: "file:///audit.html", state: { k: "a", y: 80 } },
        { url: "file:///audit.html#d-M1", state: { k: "b", y: 200 } },
      ],
      initialIndex: 0,
      maxHistory: 10,
      keyPrefix: "new-",
    });
    legFwd.setScrollInstant(320);
    legFwd.go(1);
    legFwd.followLink("guide");
    expect(legFwd.router.keys()).toEqual(["a", "b", "new-1"]);
    expect(legFwd.router.unsaved()).toEqual({ a: 320 });

    const legBack = createRouterHarness({
      initialEntries: [
        { url: "file:///audit.html", state: { k: "a", y: 80 } },
        { url: "file:///audit.html#d-M1", state: { k: "b", y: 200 } },
      ],
      initialIndex: 1,
      maxHistory: 10,
      keyPrefix: "new-",
    });
    legBack.setScrollInstant(320);
    legBack.go(-1);
    legBack.followLink("guide");
    expect(legBack.router.keys()).toEqual(["a", "new-1"]);
    expect(legBack.router.unsaved()).toEqual({});

    const unk = createRouterHarness({ maxHistory: 10 });
    unk.scroll(50);
    unk.flushTimers();
    unk.setThrowOnReplaceState(true);
    unk.followLink("d-M2");
    const origKey = unk.router.currentKey();
    unk.scroll(500);
    unk.go(-1);
    unk.go(1);
    expect(unk.router.currentKey()).toBe(origKey);
    expect(unk.scrollY).toBe(500);
    unk.go(-1);
    unk.setLocationHash("d-M2");
    expect(unk.router.currentKey()).not.toBe(origKey);
  });

  test("preserves forward unsaved offsets when leave() pushState throws", () => {
    const h = createRouterHarness();
    h.followLink("guide"); // k2
    h.scroll(600);
    h.followLink("guide-levels"); // k3
    h.setScrollInstant(900);
    h.go(-1); // back to k2; k3 is unsaved at 900
    expect(h.router.unsaved()).toEqual({ k3: 900 });

    h.setThrowOnPushState(true);
    expect(() => h.router.leave("")).toThrow("pushState blocked");
    expect(h.router.currentKey()).toBe("k2");
    expect(h.router.keys()).toEqual(["k1", "k2", "k3"]);
    expect(h.router.unsaved()).toEqual({ k3: 900 });
    h.go(1);
    expect(h.scrollY).toBe(900);
  });

  test("rejects non-finite offsets and non-safe-integer orders in history.state", () => {
    const infOrder = createRouterHarness({
      initialUrl: "file:///audit.html#d-M1",
      initialState: {
        k: "a",
        y: Number.POSITIVE_INFINITY,
        i: Number.POSITIVE_INFINITY,
      },
      keyPrefix: "new-",
    });
    expect(infOrder.arrivals[0]?.restoreY).toBeNull();
    infOrder.setScrollInstant(120);
    infOrder.followLink("guide");
    expect(infOrder.historyEntries[1]?.state).toEqual({
      k: "new-1",
      y: null,
      i: null,
    });

    const nanState = createRouterHarness({
      initialEntries: [
        { url: "file:///audit.html", state: { k: "neg", y: 40, i: -2 } },
        {
          url: "file:///audit.html#d-M1",
          state: { k: "cur", y: Number.NaN, i: 1.5 },
        },
      ],
      initialIndex: 1,
      keyPrefix: "new-",
    });
    expect(nanState.arrivals[0]?.restoreY).toBeNull();
    nanState.go(-1);
    expect(nanState.scrollY).toBe(40);

    const maxSafe = createRouterHarness({
      initialUrl: "file:///audit.html#d-M1",
      initialState: { k: "max", y: 10, i: Number.MAX_SAFE_INTEGER },
      keyPrefix: "new-",
    });
    maxSafe.followLink("guide");
    expect(maxSafe.historyEntries[1]?.state).toEqual({
      k: "new-1",
      y: null,
      i: null,
    });
  });

  test("places unseen pre-reload keys on the right side of the stack by persisted order", () => {
    // Reload at entry k2 (i = 2), then step Back through unseen k1 (i = 1) and k0 (i = 0).
    const h = createRouterHarness({
      initialEntries: [
        { url: "file:///audit.html", state: { k: "k0", y: 50, i: 0 } },
        { url: "file:///audit.html#d-M1", state: { k: "k1", y: 100, i: 1 } },
        { url: "file:///audit.html#d-M2", state: { k: "k2", y: 200, i: 2 } },
      ],
      initialIndex: 2,
      keyPrefix: "new-",
    });
    h.setScrollInstant(250);
    h.go(-1);
    h.setScrollInstant(150);
    h.go(-1);

    expect(h.router.keys()).toEqual(["k0", "k1", "k2"]);
    expect(h.router.index()).toBe(0);
    expect(h.router.unsaved()).toEqual({ k2: 250, k1: 150 });

    // A new navigation from k0 discards both k1 and k2 (and their unsaved positions).
    h.followLink("guide");
    expect(h.router.keys()).toEqual(["k0", "new-1"]);
    expect(h.router.unsaved()).toEqual({});

    // Reload at k1 (i = 1) and go Forward to unseen k2 (i = 2): k1 stays behind cursor.
    const fwd = createRouterHarness({
      initialEntries: [
        { url: "file:///audit.html#d-M1", state: { k: "k1", y: 100, i: 1 } },
        { url: "file:///audit.html#d-M2", state: { k: "k2", y: 200, i: 2 } },
      ],
      initialIndex: 0,
      keyPrefix: "new-",
    });
    fwd.setScrollInstant(175);
    fwd.go(1);
    expect(fwd.router.keys()).toEqual(["k1", "k2"]);
    expect(fwd.router.index()).toBe(1);
    fwd.followLink("guide");
    expect(fwd.router.keys()).toEqual(["k1", "k2", "new-1"]);
    // k1 is behind k2, so pushing from k2 must NOT drop k1's unsaved position.
    expect(fwd.router.unsaved()).toEqual({ k1: 175 });
  });

  test("handles legacy pre-reload states without order, same-hash popstate, and rapid popstate", () => {
    // Legacy state without numeric `i`: without a direction signal, pushing
    // after traversing Forward must not prune the earlier legacy entry.
    const legacy = createRouterHarness({
      initialEntries: [
        { url: "file:///audit.html", state: { k: "legacy-a", y: 80 } },
        { url: "file:///audit.html#d-M1", state: { k: "legacy-b", y: 200 } },
      ],
      initialIndex: 0,
      keyPrefix: "new-",
    });
    legacy.setScrollInstant(320);
    legacy.go(1); // Forward to unseen legacy-b
    expect(legacy.router.unsaved()).toEqual({ "legacy-a": 320 });
    legacy.followLink("guide");
    expect(legacy.router.unsaved()).toEqual({ "legacy-a": 320 });
    legacy.go(-2);
    expect(legacy.scrollY).toBe(320);

    // Same-hash popstate (e.g. jumping over #guide from "" back to "") calls arrive directly.
    const sameHash = createRouterHarness();
    sameHash.scroll(400);
    sameHash.followLink("guide");
    sameHash.router.leave(""); // pushes "" as k3
    sameHash.scroll(900);
    sameHash.go(-2); // "" -> "" (no hashchange fires)
    expect(sameHash.router.currentKey()).toBe("k1");
    expect(sameHash.scrollY).toBe(400);

    // Rapid back-to-back popstate before hashchange/arrive does not overwrite
    // the skipped entry's position even when that entry has y: null.
    const rapid = createRouterHarness();
    rapid.scroll(100);
    rapid.followLink("d-M1"); // k2 with y: null
    rapid.followLink("d-M2"); // k3
    rapid.scroll(300);
    rapid.flushTimers();
    rapid.historyEntries[1] = {
      url: "file:///audit.html#d-M1",
      state: { k: "k2", y: null, i: 1 },
    };
    rapid.popOnly(-1);
    rapid.router.keepY(); // must not persist source scrollY under pending y: null
    rapid.popOnly(-1);
    rapid.router.onHashchange("file:///audit.html#d-M2");
    expect(rapid.historyEntries[1]?.state).toEqual({ k: "k2", y: null, i: 1 });
    expect(rapid.router.unsaved()).toEqual({});
    expect(rapid.scrollY).toBe(100);
  });

  test("createScrollRouter.toString() is standalone with no module-scope closure", () => {
    const standalone = new Function(
      `return (${createScrollRouter.toString()})`,
    )() as typeof createScrollRouter;
    const h = createRouterHarness({ factory: standalone });
    for (let i = 0; i < 25; i++) {
      h.followLink(i % 2 === 0 ? "d-M1" : "d-M2");
      h.scroll(50 + i);
    }
    h.flushTimers();
    for (let i = 24; i >= 0; i--) {
      h.setScrollInstant(1500 + i);
      h.go(-1);
    }
    for (let i = 0; i < 25; i++) {
      h.go(1);
      expect(h.scrollY).toBe(1500 + i);
    }
  });
});

describe("embedded REPORT_SCRIPT scroll router", () => {
  test("parses cleanly and contains no closing script tag", () => {
    expect(REPORT_SCRIPT.toLowerCase()).not.toContain("</script");
    expect(() => new Function(REPORT_SCRIPT)).not.toThrow();
  });

  test("restores more than 20 unsaved immediate Back departures on Forward", () => {
    const sim = runEmbeddedScript();
    const count = 25;
    const hashes = ["d-M1", "d-M2"];

    // Build 25 history entries, each saved with an initial stale position (100 + i).
    for (let i = 0; i < count; i++) {
      sim.clickHashLink(hashes[i % 2] as string);
      sim.scrollToAndEvent(100 + i);
    }
    sim.flushTimers();

    // Scroll each entry to a distinct unsaved position and go Back immediately
    // before the 150 ms delayed save runs.
    const expected: number[] = [];
    for (let i = count - 1; i >= 0; i--) {
      const y = 2000 + i * 10;
      expected[i] = y;
      sim.setScrollInstant(y);
      sim.go(-1);
    }

    // Step Forward through all 25 entries: every single one must restore its
    // unsaved position rather than its stale history.state.y (100 + i).
    const restored: number[] = [];
    for (let i = 0; i < count; i++) {
      sim.go(1);
      restored.push(sim.scrollY);
    }

    expect(restored).toEqual(expected);
  });

  test("restores report and guide positions across Escape leave, Back and Forward", () => {
    const sim = runEmbeddedScript();
    sim.scrollToAndEvent(2400);
    sim.clickHashLink("guide");
    expect(sim.guideOn).toBe(true);
    sim.scrollToAndEvent(600);
    sim.pressEscape();
    expect(sim.guideOn).toBe(false);
    sim.scrollToAndEvent(1200);

    sim.go(-1);
    expect(sim.guideOn).toBe(true);
    expect(sim.scrollY).toBe(600);

    sim.go(-1);
    expect(sim.guideOn).toBe(false);
    expect(sim.scrollY).toBe(2400);

    sim.go(1);
    expect(sim.guideOn).toBe(true);
    expect(sim.scrollY).toBe(600);

    sim.go(1);
    expect(sim.guideOn).toBe(false);
    expect(sim.scrollY).toBe(1200);
  });
});
