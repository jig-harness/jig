/**
 * The audit sheet's scroll router: tracks each session-history entry's key and
 * scroll position so Back, Forward and reload return every entry to its own
 * place.
 *
 * Browser history is a stack of entries with an active cursor: Back and
 * Forward move the cursor without discarding entries, while a new navigation
 * (following a fragment link or pushing a state) truncates everything ahead of
 * the cursor. The router mirrors that key stack so it can keep every unsaved
 * scroll position (for example one left by an immediate Back before the 150 ms
 * delayed save runs, or when `replaceState` throws) for as long as its entry
 * remains reachable, and drop entries as soon as either their `history.state`
 * catches up or a new entry discards them from the forward stack.
 *
 * `createScrollRouter` is self-contained (it captures no module-level
 * bindings) so `script.ts` embeds `createScrollRouter.toString()` directly
 * into the self-contained HTML sheet while unit tests import and exercise the
 * exact same implementation under Bun.
 */

/** Persisted history-entry record stored in `history.state`. */
export interface ScrollHistoryState {
  k: string;
  y: number | null;
  i: number | null;
}

/** Snapshot of currently live browser session-history entry identities. */
export interface LiveHistorySnapshot {
  /** Entry identities in oldest-to-newest order. */
  ids: string[];
  /** Index of the active entry inside `ids`. */
  index: number;
}

/** Browser (or test-double) primitives the scroll router drives. */
export interface ScrollRouterHost {
  /** Current document URL, used to read the active fragment. */
  href(): string;
  /** Path and query without fragment, used when leaving the guide for a hashless URL. */
  baseUrl(): string;
  /** Current vertical scroll offset. */
  scrollY(): number;
  /** Current `history.state`. */
  state(): unknown;
  /** Turn off automatic browser scroll restoration (`history.scrollRestoration = "manual"`). */
  setManualScrollRestoration(): void;
  /** Replace the active entry's `history.state`; may throw in restricted contexts. */
  replaceState(state: ScrollHistoryState): void;
  /** Push a new history entry with `state` and `url`. */
  pushState(state: ScrollHistoryState, url: string): void;
  /** Schedule a delayed callback and return an opaque handle. */
  setTimeout(fn: () => void, ms: number): unknown;
  /** Cancel a callback previously scheduled with `setTimeout`. */
  clearTimeout(handle: unknown): void;
  /**
   * Switch to the view for `hash` (from `oldHash`; `first` is true on initial
   * load) and, when `restoreY` is not null, jump to `restoreY`.
   */
  arrive(
    hash: string,
    oldHash: string,
    first: boolean,
    restoreY: number | null,
  ): void;
  /** Optional deterministic key generator for tests. */
  nextKey?: () => string;
  /** Optional delayed-save interval in milliseconds (defaults to 150). */
  saveDelayMs?: number;
  /**
   * Optional snapshot of currently live session-history entry identities
   * (oldest first) and active index, e.g. from the Navigation API. Return
   * `null` when live history cannot be exposed.
   */
  liveHistory?: () => LiveHistorySnapshot | null;
}

/** Control surface of a scroll router instance. */
export interface ScrollRouter {
  /** Run the initial arrival once the rest of the sheet is ready. */
  start(): void;
  /** Handle a `scroll` event on the window. */
  onScroll(): void;
  /** Persist the active entry's scroll position into `history.state` now. */
  keepY(): void;
  /** Record that the reader activated an in-page fragment link (a confirmed push). */
  beforeLinkPush(targetHash: string): void;
  /** Handle a `popstate` event with its `event.state`. */
  onPopstate(state: unknown): void;
  /** Handle a `hashchange` event with its `event.oldURL`. */
  onHashchange(oldUrl?: string): void;
  /** Leave the current view (for example the guide) by pushing a new entry at `targetHash`. */
  leave(targetHash: string): void;
  /** Snapshot of the mirrored session-history key stack, oldest first. */
  keys(): string[];
  /** Active cursor index inside `keys()`. */
  index(): number;
  /** Key of the active history entry. */
  currentKey(): string;
  /** Snapshot of scroll positions currently held only in memory, keyed by entry key. */
  unsaved(): Record<string, number>;
}

/**
 * Create a scroll router bound to `host`.
 *
 * Kept free of module-level references so `createScrollRouter.toString()`
 * evaluates cleanly inside the audit sheet's standalone `<script>`.
 */
export function createScrollRouter(host: ScrollRouterHost): ScrollRouter {
  const delay = typeof host.saveDelayMs === "number" ? host.saveDelayMs : 150;
  let seq = 0;

  function makeKey(): string {
    if (host.nextKey) return host.nextKey();
    const head = Math.random().toString(36).slice(2, 8) || "0";
    const tail = Math.random().toString(36).slice(2, 6) || "0";
    return `${head}.${String(++seq)}.${tail}`;
  }

  function decodeHash(raw: string): string {
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }

  function hashOf(url: string): string {
    const pos = url.indexOf("#");
    if (pos < 0) return "";
    return decodeHash(url.slice(pos + 1));
  }

  function stateOf(raw: unknown): {
    k: string | null;
    y: number | null;
    i: number | null;
  } {
    if (!raw || typeof raw !== "object") return { k: null, y: null, i: null };
    const rec = raw as { k?: unknown; y?: unknown; i?: unknown };
    return {
      k: typeof rec.k === "string" && rec.k.length > 0 ? rec.k : null,
      y: typeof rec.y === "number" && Number.isFinite(rec.y) ? rec.y : null,
      i:
        typeof rec.i === "number" && Number.isSafeInteger(rec.i) ? rec.i : null,
    };
  }

  function readLive(): LiveHistorySnapshot | null {
    if (!host.liveHistory) return null;
    const snap = host.liveHistory();
    if (!snap || !Array.isArray(snap.ids) || snap.ids.length === 0) {
      return null;
    }
    if (
      !Number.isSafeInteger(snap.index) ||
      snap.index < 0 ||
      snap.index >= snap.ids.length
    ) {
      return null;
    }
    return snap;
  }

  // Mirrored session-history stack (oldest first) and cursor index.
  // Entries sharing a `group` have an established relative order (group 0 is
  // the persisted safe-integer `i` sequence; unseen legacy entries without `i`
  // or a live-history direction signal get their own group so pushes never
  // prune entries whose side of the cursor cannot be established).
  interface StackEntry {
    k: string;
    i: number | null;
    h: string;
    unkeyed: boolean;
    navId: string | null;
    group: number;
  }
  const stack: StackEntry[] = [];
  let idx = -1;
  let nextGroup = 1;

  // Scroll positions that differ from what their entry's `history.state` holds.
  // Dropped only when `history.state` catches up, when a new entry discards
  // the key from the forward stack, or when live history reports it disposed.
  const unsaved = new Map<string, number>();

  let currentKey = "";
  let persistedY: number | null = null;
  let timer: unknown = null;
  let want: number | null = null;
  let pendingArrival = false;
  let currentHash = hashOf(host.href());
  let handledHash: string | null = null;
  let pendingPushHash: string | null = null;

  function clearTimer(): void {
    if (timer !== null) {
      host.clearTimeout(timer);
      timer = null;
    }
  }

  function currentEntry(): StackEntry | undefined {
    return idx >= 0 ? stack[idx] : undefined;
  }

  function nextOrder(): number | null {
    const entry = currentEntry();
    if (!entry) return 0;
    if (entry.i === null) return null;
    return entry.i < Number.MAX_SAFE_INTEGER ? entry.i + 1 : null;
  }

  function note(key: string, y: number): void {
    if (y === persistedY) unsaved.delete(key);
    else unsaved.set(key, y);
  }

  function saved(key: string, stateY: number | null): number | null {
    const held = unsaved.get(key);
    return held !== undefined ? held : stateY;
  }

  function liveIndexMap(live: LiveHistorySnapshot): Map<string, number> {
    const pos = new Map<string, number>();
    for (let j = 0; j < live.ids.length; j++) {
      const id = live.ids[j];
      if (id !== undefined) pos.set(id, j);
    }
    return pos;
  }

  function reconcileLive(
    live: LiveHistorySnapshot | null,
  ): Map<string, number> | null {
    if (!live) return null;
    const pos = liveIndexMap(live);
    let write = 0;
    let nextIdx = -1;
    for (let read = 0; read < stack.length; read++) {
      const entry = stack[read];
      if (!entry) continue;
      if (entry.navId !== null && !pos.has(entry.navId)) {
        unsaved.delete(entry.k);
        continue;
      }
      if (read === idx) nextIdx = write;
      stack[write++] = entry;
    }
    stack.length = write;
    idx = nextIdx;
    return pos;
  }

  function findLiveInsertIndex(
    targetIndex: number,
    pos: Map<string, number>,
  ): number {
    for (let j = 0; j < stack.length; j++) {
      const entry = stack[j];
      if (!entry || entry.navId === null) continue;
      const entryPos = pos.get(entry.navId);
      if (entryPos !== undefined && entryPos > targetIndex) return j;
    }
    return stack.length;
  }

  function pruneForward(group: number, onlyWithoutNavId: boolean): void {
    if (idx < 0) return;
    let write = idx + 1;
    for (let read = idx + 1; read < stack.length; read++) {
      const entry = stack[read];
      if (!entry) continue;
      const matches =
        entry.group === group && (!onlyWithoutNavId || entry.navId === null);
      if (matches) {
        unsaved.delete(entry.k);
        continue;
      }
      stack[write++] = entry;
    }
    stack.length = write;
  }

  function pushKey(
    key: string,
    order: number | null,
    hash: string,
    unkeyed: boolean,
    live: LiveHistorySnapshot | null,
  ): void {
    const cur = currentEntry();
    const group = cur ? cur.group : 0;
    const pos = reconcileLive(live);
    pruneForward(group, Boolean(live && pos));
    const at =
      live && pos
        ? findLiveInsertIndex(live.index, pos)
        : idx >= 0
          ? idx + 1
          : stack.length;
    insertEntry(at, {
      k: key,
      i: order,
      h: hash,
      unkeyed,
      navId: live && pos ? (live.ids[live.index] ?? null) : null,
      group,
    });
  }

  function findEntryIndex(key: string): number {
    for (let j = 0; j < stack.length; j++) {
      if (stack[j]?.k === key) return j;
    }
    return -1;
  }

  function insertEntry(at: number, entry: StackEntry): void {
    stack.splice(at, 0, entry);
    idx = at;
  }

  function insertWithLive(
    key: string,
    order: number | null,
    hash: string,
    unkeyed: boolean,
    live: LiveHistorySnapshot,
    pos: Map<string, number>,
  ): void {
    const at = findLiveInsertIndex(live.index, pos);
    const prev = at > 0 ? stack[at - 1] : undefined;
    const next = at < stack.length ? stack[at] : undefined;
    const neighbor =
      prev && prev.navId !== null
        ? prev
        : next && next.navId !== null
          ? next
          : undefined;
    const group = order !== null ? 0 : neighbor ? neighbor.group : nextGroup++;
    insertEntry(at, {
      k: key,
      i: order,
      h: hash,
      unkeyed,
      navId: live.ids[live.index] ?? null,
      group,
    });
  }

  function insertByOrder(
    key: string,
    order: number,
    hash: string,
    unkeyed: boolean,
    activeNavId: string | null,
  ): void {
    let at = stack.length;
    for (let j = 0; j < stack.length; j++) {
      const entry = stack[j];
      if (entry && entry.group === 0 && entry.i !== null && entry.i >= order) {
        at = j;
        break;
      }
    }
    insertEntry(at, {
      k: key,
      i: order,
      h: hash,
      unkeyed,
      navId: activeNavId,
      group: 0,
    });
  }

  function updateEntry(
    entry: StackEntry,
    order: number | null,
    hash: string,
    unkeyed: boolean,
    activeNavId: string | null,
  ): void {
    if (entry.navId === null && activeNavId !== null) {
      entry.navId = activeNavId;
    }
    entry.h = hash;
    entry.unkeyed = unkeyed;
    if (entry.group === 0 && entry.i === null && order !== null) {
      entry.i = order;
    }
  }

  function moveTo(
    key: string,
    order: number | null,
    hash: string,
    unkeyed: boolean,
    live: LiveHistorySnapshot | null,
  ): void {
    const pos = reconcileLive(live);
    const activeNavId = live ? (live.ids[live.index] ?? null) : null;
    const existing = findEntryIndex(key);
    if (existing >= 0) {
      const entry = stack[existing];
      if (entry) updateEntry(entry, order, hash, unkeyed, activeNavId);
      idx = existing;
      return;
    }
    // Unseen key from before a reload: place by live-history position when
    // available, else by persisted safe-integer order, else isolate in its own
    // group so later pushes do not prune entries whose direction is unknown.
    if (live && pos) {
      insertWithLive(key, order, hash, unkeyed, live, pos);
      return;
    }
    if (order !== null) {
      insertByOrder(key, order, hash, unkeyed, activeNavId);
      return;
    }
    insertEntry(Math.max(idx, 0), {
      k: key,
      i: null,
      h: hash,
      unkeyed,
      navId: activeNavId,
      group: nextGroup++,
    });
  }

  function findByNavId(navId: string): number {
    for (let j = 0; j < stack.length; j++) {
      if (stack[j]?.navId === navId) return j;
    }
    return -1;
  }

  function findUnkeyedEntry(
    hash: string,
    live: LiveHistorySnapshot | null,
  ): number {
    const activeNavId = live ? (live.ids[live.index] ?? null) : null;
    if (activeNavId !== null) return findByNavId(activeNavId);
    let best = -1;
    let bestDist = Infinity;
    for (let j = 0; j < stack.length; j++) {
      if (j === idx) continue;
      const entry = stack[j];
      if (!entry?.unkeyed || entry.h !== hash) continue;
      const dist = Math.abs(j - idx);
      if (dist < bestDist) {
        best = j;
        bestDist = dist;
      }
    }
    return best;
  }

  function mintInitial(): string {
    const parsed = stateOf(host.state());
    const live = readLive();
    const activeNavId = live ? (live.ids[live.index] ?? null) : null;
    persistedY = parsed.y;
    if (parsed.k !== null) {
      stack.push({
        k: parsed.k,
        i: parsed.i,
        h: currentHash,
        unkeyed: false,
        navId: activeNavId,
        group: parsed.i !== null ? 0 : nextGroup++,
      });
      idx = 0;
      return parsed.k;
    }
    const key = makeKey();
    let unkeyed = false;
    try {
      host.replaceState({ k: key, y: persistedY, i: 0 });
    } catch {
      persistedY = null;
      unkeyed = true;
    }
    stack.push({
      k: key,
      i: 0,
      h: currentHash,
      unkeyed,
      navId: activeNavId,
      group: 0,
    });
    idx = 0;
    return key;
  }

  function mintNew(hash: string, live: LiveHistorySnapshot | null): string {
    const key = makeKey();
    const order = nextOrder();
    let unkeyed = false;
    persistedY = null;
    try {
      host.replaceState({ k: key, y: null, i: order });
    } catch {
      persistedY = null;
      unkeyed = true;
    }
    pushKey(key, order, hash, unkeyed, live);
    return key;
  }

  function keepY(): void {
    clearTimer();
    if (pendingArrival && want === null) return;
    const y = pendingArrival && want !== null ? want : host.scrollY();
    note(currentKey, y);
    const cur = currentEntry();
    const order = cur ? cur.i : null;
    try {
      host.replaceState({ k: currentKey, y, i: order });
      persistedY = y;
      unsaved.delete(currentKey);
      if (cur) cur.unkeyed = false;
    } catch {
      // History state could not be updated; keep the position in memory.
    }
  }

  function arrive(hash: string, oldHash: string, first: boolean): void {
    const y = want;
    want = null;
    pendingArrival = false;
    currentHash = hash;
    host.arrive(hash, oldHash, first, y);
  }

  function traverseTo(
    parsed: {
      k: string;
      y: number | null;
      i: number | null;
    },
    hash: string,
    live: LiveHistorySnapshot | null,
  ): void {
    if (!pendingArrival) note(currentKey, host.scrollY());
    moveTo(parsed.k, parsed.i, hash, false, live);
    currentKey = parsed.k;
    persistedY = parsed.y;
    want = saved(currentKey, parsed.y);
    pendingArrival = true;
  }

  function handleUnkeyed(hash: string): void {
    const live = readLive();
    const isConfirmedPush =
      pendingPushHash !== null && pendingPushHash === hash;
    pendingPushHash = null;
    if (!isConfirmedPush) {
      reconcileLive(live);
      const matchIdx = findUnkeyedEntry(hash, live);
      const match = matchIdx >= 0 ? stack[matchIdx] : undefined;
      if (match) {
        if (!pendingArrival) note(currentKey, host.scrollY());
        if (match.navId === null && live) {
          match.navId = live.ids[live.index] ?? null;
        }
        idx = matchIdx;
        currentKey = match.k;
        persistedY = null;
        want = saved(currentKey, null);
        pendingArrival = true;
        return;
      }
    }
    currentKey = mintNew(hash, live);
    want = null;
    pendingArrival = true;
  }

  function applyState(
    parsed: { k: string | null; y: number | null; i: number | null },
    hash: string,
  ): void {
    if (parsed.k !== null) {
      pendingPushHash = null;
      traverseTo({ k: parsed.k, y: parsed.y, i: parsed.i }, hash, readLive());
    } else {
      handleUnkeyed(hash);
    }
  }

  host.setManualScrollRestoration();
  currentKey = mintInitial();

  return {
    start(): void {
      want = saved(currentKey, stateOf(host.state()).y);
      pendingArrival = true;
      arrive(hashOf(host.href()), "", true);
    },

    onScroll(): void {
      note(currentKey, host.scrollY());
      if (timer === null) {
        timer = host.setTimeout(keepY, delay);
      }
    },

    keepY,

    beforeLinkPush(targetHash: string): void {
      const h = decodeHash(targetHash);
      pendingPushHash = h === currentHash ? null : h;
    },

    onPopstate(rawState: unknown): void {
      clearTimer();
      const h = hashOf(host.href());
      applyState(stateOf(rawState), h);
      if (h === currentHash) {
        handledHash = null;
        arrive(h, currentHash, false);
      } else {
        handledHash = h;
      }
    },

    onHashchange(oldUrl?: string): void {
      const h = hashOf(host.href());
      const parsed = stateOf(host.state());
      if (handledHash === h) {
        handledHash = null;
      } else if (parsed.k !== currentKey) {
        clearTimer();
        applyState(parsed, h);
      }
      arrive(h, hashOf(oldUrl || ""), false);
    },

    leave(targetHash: string): void {
      keepY();
      const key = makeKey();
      const order = nextOrder();
      const url = targetHash ? `#${targetHash}` : host.baseUrl();
      host.pushState({ k: key, y: null, i: order }, url);
      pushKey(key, order, targetHash, false, readLive());
      currentKey = key;
      persistedY = null;
      want = null;
      pendingArrival = false;
      handledHash = null;
      pendingPushHash = null;
      currentHash = targetHash;
      host.arrive(targetHash, "", false, null);
    },

    keys(): string[] {
      const out: string[] = [];
      for (const entry of stack) out.push(entry.k);
      return out;
    },

    index(): number {
      return idx;
    },

    currentKey(): string {
      return currentKey;
    },

    unsaved(): Record<string, number> {
      const out: Record<string, number> = {};
      unsaved.forEach((v, k) => {
        out[k] = v;
      });
      return out;
    },
  };
}
