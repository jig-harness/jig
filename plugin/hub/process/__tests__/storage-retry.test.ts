/**
 * hub: the storage adapter the host's listeners retry through
 * (`process/storage-retry.ts`): a busy atomic call is tried again inside the
 * unit's deadline, without blocking the thread that serves every listener.
 * The clock is controlled here, so the retries' waits cost no real time.
 */
import { describe, expect, test } from "bun:test";
import type { Clock } from "../../../shared/clock.ts";
import { failed, ok, type Outcome } from "../../../shared/outcome.ts";
import {
  operation,
  type StorageFailureCode,
  type StoragePort,
} from "../../core/storage.ts";
import type { UnitContext } from "../../core/unit.ts";
import { BUSY_TIMEOUT_MS } from "../sqlite.ts";
import { retryBusyStorage } from "../storage-retry.ts";

const START = 1_000;
const OP = operation<string, string>("writeWorld", "change");

const busy = () => failed("busy", "the database is locked");
const unwritable = () => failed("unavailable", "the disk is full");

/** A clock whose time the test moves, so a retry's waits are instant. */
function controlledClock(
  start = START,
  onSleep?: () => void,
): {
  clock: Clock;
  now: () => number;
} {
  let now = start;
  return {
    clock: {
      now: () => now,
      sleep: async (ms) => {
        now += ms;
        onSleep?.();
      },
    },
    now: () => now,
  };
}

function context(
  deadlineAt: number,
  signal: AbortSignal = new AbortController().signal,
): UnitContext {
  return { unit: "test", signal, deadlineAt };
}

/**
 * A storage stub answering `results` in order, the last one again once they
 * run out; `calls` counts every run and batch it was asked.
 */
function store(results: readonly Outcome<unknown, StorageFailureCode>[]): {
  storage: StoragePort;
  calls: () => number;
} {
  let calls = 0;
  const next = (): Outcome<unknown, StorageFailureCode> => {
    const answer = results[calls] ?? results[results.length - 1];
    calls += 1;
    return answer ?? unwritable();
  };
  const adapt = <Result>(answer: Outcome<unknown, StorageFailureCode>) =>
    answer as Outcome<Result, StorageFailureCode>;
  return {
    storage: {
      async run() {
        return adapt(next());
      },
      async batch() {
        return adapt(next());
      },
      thrownClass: (thrown) => (thrown === "locked" ? "busy" : null),
    },
    calls: () => calls,
  };
}

describe("the host listeners' busy-storage retry", () => {
  test("retries a busy call until it answers, and passes the store's extras through", async () => {
    const { storage, calls } = store([busy(), ok("done")]);
    const wrapped = retryBusyStorage(storage, controlledClock().clock);

    expect(
      await wrapped.run(context(START + 1_000), "partition", OP, "in"),
    ).toEqual(ok("done"));
    expect(calls()).toBe(2);
    expect(wrapped.thrownClass?.("locked")).toBe("busy");
  });

  test("returns a failure that is not busy at once", async () => {
    const { storage, calls } = store([unwritable()]);
    const wrapped = retryBusyStorage(storage, controlledClock().clock);

    expect(
      await wrapped.run(context(START + 1_000), "partition", OP, "in"),
    ).toEqual(unwritable());
    expect(calls()).toBe(1);
  });

  test("stops at the unit's deadline", async () => {
    const { clock, now } = controlledClock();
    const { storage, calls } = store([busy()]);
    const wrapped = retryBusyStorage(storage, clock);

    const result = await wrapped.run(
      context(START + 50),
      "partition",
      OP,
      "in",
    );

    expect(result).toEqual(busy());
    expect(calls()).toBe(2);
    expect(now()).toBe(START + 50);
  });

  test("stops when the unit is cancelled during a wait", async () => {
    const controller = new AbortController();
    const { clock } = controlledClock(START, () => controller.abort());
    const { storage, calls } = store([busy()]);
    const wrapped = retryBusyStorage(storage, clock);

    const result = await wrapped.run(
      context(START + 60_000, controller.signal),
      "partition",
      OP,
      "in",
    );

    expect(result).toEqual(busy());
    expect(calls()).toBe(1);
  });

  test("stops at the busy timeout when the unit's deadline is later", async () => {
    const { clock, now } = controlledClock();
    const { storage, calls } = store([busy()]);
    const wrapped = retryBusyStorage(storage, clock);

    await wrapped.run(context(START + 60_000), "partition", OP, "in");

    expect(calls()).toBe(BUSY_TIMEOUT_MS / 25);
    expect(now()).toBe(START + BUSY_TIMEOUT_MS);
  });

  test("stops at a custom busy cap when shorter than BUSY_TIMEOUT_MS", async () => {
    const { clock, now } = controlledClock();
    const { storage, calls } = store([busy()]);
    const wrapped = retryBusyStorage(storage, clock, 100);

    const result = await wrapped.run(
      context(START + 60_000),
      "partition",
      OP,
      "in",
    );

    expect(result).toEqual(busy());
    expect(calls()).toBe(4);
    expect(now()).toBe(START + 100);
  });

  test("retries a busy batch the same way and returns its other failures at once", async () => {
    const { storage, calls } = store([busy(), ok([])]);
    const wrapped = retryBusyStorage(storage, controlledClock().clock);

    expect(
      await wrapped.batch(context(START + 1_000), "partition", []),
    ).toEqual(ok([]));
    expect(calls()).toBe(2);

    const other = store([failed("refused", "that step only reads")]);
    const once = retryBusyStorage(other.storage, controlledClock().clock);
    expect(await once.batch(context(START + 1_000), "partition", [])).toEqual(
      failed("refused", "that step only reads"),
    );
    expect(other.calls()).toBe(1);
  });
});
