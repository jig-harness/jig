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
  i: number;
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
}

/** Control surface of a scroll router instance. */
export interface ScrollRouter {
  /** Run the initial arrival once the rest of the sheet is ready. */
  start(): void;
  /** Handle a `scroll` event on the window. */
  onScroll(): void;
  /** Persist the active entry's scroll position into `history.state` now. */
  keepY(): void;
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

  function hashOf(url: string): string {
    const pos = url.indexOf("#");
    if (pos < 0) return "";
    const raw = url.slice(pos + 1);
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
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
      y: typeof rec.y === "number" ? rec.y : null,
      i: typeof rec.i === "number" ? rec.i : null,
    };
  }

  // Mirrored session-history key stack (oldest first) and cursor index.
  // Each entry carries a strictly increasing order `i` persisted in
  // `history.state`, so pre-reload entries visited by Back or Forward slot
  // onto their true side of the cursor.
  const stack: { k: string; i: number }[] = [];
  let idx = -1;

  // Scroll positions that differ from what their entry's `history.state` holds.
  // Dropped only when `history.state` catches up or when a new entry discards
  // the key from the forward stack.
  const unsaved = new Map<string, number>();

  let currentKey = "";
  let persistedY: number | null = null;
  let timer: unknown = null;
  let want: number | null = null;
  let currentHash = hashOf(host.href());
  let handledHash: string | null = null;

  function clearTimer(): void {
    if (timer !== null) {
      host.clearTimeout(timer);
      timer = null;
    }
  }

  function currentOrder(): number {
    const entry = idx >= 0 ? stack[idx] : undefined;
    return entry ? entry.i : 0;
  }

  function note(key: string, y: number): void {
    if (y === persistedY) unsaved.delete(key);
    else unsaved.set(key, y);
  }

  function saved(key: string, stateY: number | null): number | null {
    const held = unsaved.get(key);
    return held !== undefined ? held : stateY;
  }

  function pushKey(key: string, order: number): void {
    const discarded = stack.splice(idx + 1);
    for (const entry of discarded) {
      unsaved.delete(entry.k);
    }
    stack.push({ k: key, i: order });
    idx = stack.length - 1;
  }

  function moveTo(key: string, order: number | null): void {
    for (let j = 0; j < stack.length; j++) {
      const entry = stack[j];
      if (entry && entry.k === key) {
        idx = j;
        return;
      }
    }
    // Unseen key from before a reload: place it on the side its persisted
    // order indicates. Without an order (legacy state), place it ahead of the
    // cursor so forward entries stay reachable until a new entry discards them.
    if (order !== null) {
      let at = stack.length;
      for (let j = 0; j < stack.length; j++) {
        const entry = stack[j];
        if (entry && entry.i >= order) {
          at = j;
          break;
        }
      }
      stack.splice(at, 0, { k: key, i: order });
      idx = at;
      return;
    }
    const at = Math.max(idx, 0);
    const fallbackOrder = idx >= 0 ? currentOrder() - 1 : 0;
    stack.splice(at, 0, { k: key, i: fallbackOrder });
    idx = at;
  }

  function mintInitial(): string {
    const parsed = stateOf(host.state());
    persistedY = parsed.y;
    if (parsed.k !== null) {
      const order = parsed.i !== null ? parsed.i : 0;
      stack.push({ k: parsed.k, i: order });
      idx = 0;
      return parsed.k;
    }
    const key = makeKey();
    stack.push({ k: key, i: 0 });
    idx = 0;
    try {
      host.replaceState({ k: key, y: persistedY, i: 0 });
    } catch {
      persistedY = null;
    }
    return key;
  }

  function mintNew(): string {
    const key = makeKey();
    const order = idx >= 0 ? currentOrder() + 1 : 0;
    pushKey(key, order);
    persistedY = null;
    try {
      host.replaceState({ k: key, y: null, i: order });
    } catch {
      persistedY = null;
    }
    return key;
  }

  function keepY(): void {
    clearTimer();
    const y = want !== null ? want : host.scrollY();
    note(currentKey, y);
    const order = currentOrder();
    try {
      host.replaceState({ k: currentKey, y, i: order });
      persistedY = y;
      unsaved.delete(currentKey);
    } catch {
      // History state could not be updated; keep the position in memory.
    }
  }

  function arrive(hash: string, oldHash: string, first: boolean): void {
    const y = want;
    want = null;
    currentHash = hash;
    host.arrive(hash, oldHash, first, y);
  }

  function traverseTo(parsed: {
    k: string;
    y: number | null;
    i: number | null;
  }): void {
    if (want === null) note(currentKey, host.scrollY());
    moveTo(parsed.k, parsed.i);
    currentKey = parsed.k;
    persistedY = parsed.y;
    want = saved(currentKey, parsed.y);
  }

  host.setManualScrollRestoration();
  currentKey = mintInitial();

  return {
    start(): void {
      want = saved(currentKey, stateOf(host.state()).y);
      arrive(hashOf(host.href()), "", true);
    },

    onScroll(): void {
      note(currentKey, host.scrollY());
      if (timer === null) {
        timer = host.setTimeout(keepY, delay);
      }
    },

    keepY,

    onPopstate(rawState: unknown): void {
      clearTimer();
      const parsed = stateOf(rawState);
      if (parsed.k !== null) {
        traverseTo({ k: parsed.k, y: parsed.y, i: parsed.i });
      } else {
        currentKey = mintNew();
        want = null;
      }
      const h = hashOf(host.href());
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
        if (parsed.k !== null) {
          traverseTo({ k: parsed.k, y: parsed.y, i: parsed.i });
        } else {
          currentKey = mintNew();
          want = null;
        }
      }
      arrive(h, hashOf(oldUrl || ""), false);
    },

    leave(targetHash: string): void {
      keepY();
      const key = makeKey();
      const order = idx >= 0 ? currentOrder() + 1 : 0;
      pushKey(key, order);
      currentKey = key;
      persistedY = null;
      want = null;
      handledHash = null;
      const url = targetHash ? `#${targetHash}` : host.baseUrl();
      host.pushState({ k: key, y: null, i: order }, url);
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
