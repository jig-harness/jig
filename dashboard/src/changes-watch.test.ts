import { describe, expect, test } from "bun:test";
import type { ChangesAnswer, ReadResult } from "./api.ts";
import { startChangesWatch } from "./changes-watch.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

describe("startChangesWatch", () => {
  test("stops permanently on 404 changes-unavailable and surfaces refusal on 403", async () => {
    const calls: string[] = [];
    const stop1 = startChangesWatch({
      cursor: "c0",
      readChanges: async (cursor) => {
        calls.push(cursor);
        return {
          kind: "failed",
          code: "changes-unavailable",
          reason: "local dashboard",
        };
      },
      onChange: () => undefined,
      isHidden: () => false,
      subscribeVisibility: () => () => undefined,
    });
    await flushMicrotasks();
    expect(calls).toEqual(["c0"]);
    stop1();

    let refused = 0;
    const stop2 = startChangesWatch({
      cursor: "c0",
      readChanges: async () => ({ kind: "refused", reason: "token refused" }),
      onChange: () => undefined,
      onRefused: () => {
        refused += 1;
      },
      isHidden: () => false,
      subscribeVisibility: () => () => undefined,
    });
    await flushMicrotasks();
    expect(refused).toBe(1);
    stop2();
  });

  test("backs off on transient errors and fast empty responses, then recovers on change", async () => {
    const sleeps: number[] = [];
    const warnings: string[] = [];
    const cursors: string[] = [];
    let changes = 0;
    let fakeNow = 1000;
    const replies: ReadResult<ChangesAnswer>[] = [
      { kind: "gone" },
      { kind: "answer", value: { changed: false, reset: false, cursor: "c1" } },
      { kind: "answer", value: { changed: true, reset: false, cursor: "c2" } },
    ];
    const gate = deferred<ReadResult<ChangesAnswer>>();

    const stop = startChangesWatch({
      cursor: "c0",
      backoffBaseMs: 2_000,
      backoffMaxMs: 30_000,
      minEmptyHoldMs: 1_000,
      now: () => fakeNow,
      sleep: async (ms) => {
        sleeps.push(ms);
        fakeNow += ms;
      },
      readChanges: async (cursor) => {
        cursors.push(cursor);
        const next = replies.shift();
        if (next !== undefined) return next;
        return gate.promise;
      },
      onChange: () => {
        changes += 1;
      },
      onTransientFailure: (out) => {
        warnings.push(out.kind);
      },
      isHidden: () => false,
      subscribeVisibility: () => () => undefined,
    });

    await flushMicrotasks(20);
    expect(warnings).toEqual(["gone"]);
    // First transient error backs off 2000ms; subsequent fast empty response backs off 4000ms.
    expect(sleeps).toEqual([2_000, 4_000]);
    expect(changes).toBe(1);
    // Watcher continues looping with updated cursor c2 after onChange.
    expect(cursors).toEqual(["c0", "c0", "c1", "c2"]);

    stop();
    gate.resolve({ kind: "gone" });
  });

  test("aborts when tab hides and resumes watching + refreshes when tab becomes visible", async () => {
    let hidden = false;
    const listeners: (() => void)[] = [];
    const fireVisibility = () => {
      for (const listener of listeners) listener();
    };
    let aborted = 0;
    let refreshes = 0;
    const calls: string[] = [];
    const first = deferred<ReadResult<ChangesAnswer>>();
    const second = deferred<ReadResult<ChangesAnswer>>();
    let callIndex = 0;

    const stop = startChangesWatch({
      cursor: "c0",
      readChanges: async (cursor, _waitMs, signal) => {
        calls.push(cursor);
        const idx = callIndex++;
        signal.addEventListener("abort", () => {
          aborted += 1;
        });
        return idx === 0 ? first.promise : second.promise;
      },
      onChange: () => {
        refreshes += 1;
      },
      isHidden: () => hidden,
      subscribeVisibility: (listener) => {
        listeners.push(listener);
        return () => {
          const index = listeners.indexOf(listener);
          if (index >= 0) listeners.splice(index, 1);
        };
      },
    });

    await flushMicrotasks();
    expect(calls).toEqual(["c0"]);

    // Tab hides: active request is aborted and watcher suspends.
    hidden = true;
    fireVisibility();
    first.resolve({ kind: "gone" });
    await flushMicrotasks();
    expect(aborted).toBe(1);
    expect(calls).toEqual(["c0"]);

    // Tab becomes visible again: refreshes state and restarts watching even with unchanged cursor.
    hidden = false;
    fireVisibility();
    await flushMicrotasks();
    expect(refreshes).toBe(1);
    expect(calls).toEqual(["c0", "c0"]);

    stop();
    second.resolve({ kind: "gone" });
  });

  test("handles rapid hide then show before aborted fetch settles without spinning or dying", async () => {
    let hidden = false;
    const listeners: (() => void)[] = [];
    const fireVisibility = () => {
      for (const listener of listeners) listener();
    };
    const signals: AbortSignal[] = [];
    const transient: string[] = [];
    const first = deferred<ReadResult<ChangesAnswer>>();
    const second = deferred<ReadResult<ChangesAnswer>>();

    const stop = startChangesWatch({
      cursor: "c0",
      readChanges: async (_cursor, _waitMs, signal) => {
        signals.push(signal);
        return signals.length === 1 ? first.promise : second.promise;
      },
      onChange: () => undefined,
      onTransientFailure: (out) => {
        transient.push(out.kind);
      },
      isHidden: () => hidden,
      subscribeVisibility: (listener) => {
        listeners.push(listener);
        return () => {
          const index = listeners.indexOf(listener);
          if (index >= 0) listeners.splice(index, 1);
        };
      },
    });

    await flushMicrotasks();
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);

    // Hide (aborts first controller) then immediately show BEFORE first.promise settles.
    hidden = true;
    fireVisibility();
    expect(signals[0]?.aborted).toBe(true);
    hidden = false;
    fireVisibility();

    // Now the aborted first fetch settles as `{ kind: "gone" }`.
    first.resolve({ kind: "gone" });
    await flushMicrotasks(15);

    // No transient failure logged, no spin, and a fresh loop started with a fresh unaborted signal!
    expect(transient).toEqual([]);
    expect(signals).toHaveLength(2);
    expect(signals[1]?.aborted).toBe(false);

    stop();
    second.resolve({ kind: "gone" });
  });
});
