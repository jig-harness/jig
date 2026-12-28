// Scope: how long the Hub stands still for its database. While it waits for an
// answer nothing else runs, so what counts is all the waiting between two turns
// of the event loop, however many statements it was for (ADR-0016, 2026-12-23).

export interface Standstill {
  /** Milliseconds that the next wait may take, or zero. */
  left(): number;
  /** Count the time that `wait` takes. */
  spend<Result>(wait: () => Result): Result;
  /** Statements may use half of the time. The rest is for this: opening a
   * session, and finding out what became of a lost answer. */
  recover<Result>(work: () => Result): Result;
  /** From here on the waits of one turn share the limit. */
  share(): void;
}

/** A Hub that still recovers serves nobody, and it may have thousands of
 * entries to write back. Unless it `isShared`, each wait has the limit alone. */
export function standstill(mostMs: number, isShared = true): Standstill {
  let shared = isShared;
  let limit = mostMs / 2;
  let spent = 0;
  let isCounting = false;
  return {
    left: () => Math.max(0, Math.floor(limit - spent)),
    share() {
      shared = true;
    },
    spend(wait) {
      if (!shared) return wait();
      if (!isCounting) {
        isCounting = true;
        // Runs once everything else had its turn.
        setImmediate(() => {
          isCounting = false;
          spent = 0;
        });
      }
      const from = performance.now();
      try {
        return wait();
      } finally {
        // A wait ends at the limit. What the clock shows beyond it, the whole
        // machine stood still for, and recovery keeps its half.
        spent = Math.min(limit, spent + performance.now() - from);
      }
    },
    recover(work) {
      const before = limit;
      limit = mostMs;
      try {
        return work();
      } finally {
        limit = before;
      }
    },
  };
}

/** Wait until another thread has counted `flag` on from `seen`. A thread that
 * is woken need not have its answer: the call that wakes it comes after the
 * count, so the one for the last answer can arrive during the next wait. */
export function awaitCount(flag: Int32Array, seen: number, mostMs: number) {
  const until = performance.now() + mostMs;
  let left = mostMs;
  while (Atomics.load(flag, 0) === seen && left > 0) {
    Atomics.wait(flag, 0, seen, left);
    left = until - performance.now();
  }
}
