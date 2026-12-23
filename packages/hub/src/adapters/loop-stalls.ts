// Scope: bounded process-local timing of synchronous work on the hub's loop.
import { AsyncLocalStorage } from "node:async_hooks";

export interface LoopStall {
  readonly name: string;
  readonly milliseconds: number;
  readonly rows: number;
  readonly bytes: number;
}

interface Sample {
  readonly stall: LoopStall;
  readonly endedAt: number;
}

interface Turn {
  milliseconds: number;
  startedAt: number;
  endedAt: number;
  rows: number;
  bytes: number;
}

interface Pass {
  readonly name: string;
  turn: Turn | undefined;
  measuring: boolean;
}

const HOUR_MS = 3_600_000;
const LIMIT_MS = 100;
class LoopMonitorAlreadyEnabled extends Error {}
const context = new AsyncLocalStorage<Pass>();
let active: ReturnType<typeof monitor> | undefined;

type ScheduleFlush = (flush: () => void) => () => void;

const scheduleFlush: ScheduleFlush = (flush) => {
  const immediate = setImmediate(flush);
  immediate.unref();
  return () => clearImmediate(immediate);
};

function monitor(
  emit: (stall: LoopStall) => void,
  limitMs: number,
  now: () => number,
  schedule: ScheduleFlush,
) {
  let candidates: Sample[] = [];
  let first = 0;
  const pending = new Set<Pass>();
  let cancelFlush: (() => void) | undefined;
  let measuringTurn: Turn | undefined;

  function expire() {
    const cutoff = now() - HOUR_MS;
    for (
      let sample = candidates[first];
      sample && sample.endedAt <= cutoff;
      sample = candidates[first]
    )
      first++;
    if (first > 64 && first * 2 >= candidates.length) {
      candidates = candidates.slice(first);
      first = 0;
    }
  }

  function publish(
    { name }: Pass,
    { milliseconds, rows, bytes, endedAt }: Turn,
  ) {
    const stall = { name, milliseconds: Math.ceil(milliseconds), rows, bytes };
    expire();
    // A longer, newer sample outlives every smaller sample ahead of it.
    while (
      candidates.length > first &&
      (candidates.at(-1)?.stall.milliseconds ?? 0) <= stall.milliseconds
    )
      candidates.pop();
    candidates.push({ stall, endedAt });
    emit(stall);
  }

  function finish() {
    cancelFlush = undefined;
    const slow: { pass: Pass; turn: Turn }[] = [];
    for (const pass of pending) {
      const turn = pass.turn;
      pass.turn = undefined;
      if (turn && turn.milliseconds > limitMs) slow.push({ pass, turn });
    }
    pending.clear();
    for (const { pass, turn } of slow.sort(
      (a, b) => a.turn.endedAt - b.turn.endedAt,
    ))
      publish(pass, turn);
  }

  return {
    measure<T>(pass: Pass, work: () => T): T {
      if (pass.measuring) return work();
      if (!pass.turn) {
        pass.turn = {
          milliseconds: 0,
          startedAt: 0,
          endedAt: 0,
          rows: 0,
          bytes: 0,
        };
        pending.add(pass);
        cancelFlush ??= schedule(finish);
      }
      const turn = pass.turn;
      pass.measuring = true;
      turn.startedAt = now();
      // A named step can run inside another pass. Suspend the caller's clock
      // until the step returns, so the two accounts do not include the same work.
      const caller = measuringTurn;
      if (caller) caller.milliseconds += turn.startedAt - caller.startedAt;
      measuringTurn = turn;
      try {
        return work();
      } finally {
        const ended = now();
        turn.milliseconds += ended - turn.startedAt;
        turn.endedAt = ended;
        if (caller) caller.startedAt = ended;
        measuringTurn = caller;
        pass.measuring = false;
      }
    },
    worst(): LoopStall | null {
      expire();
      return candidates[first]?.stall ?? null;
    },
    stop() {
      cancelFlush?.();
      finish();
    },
  };
}

export function enableLoopStalls({
  emit,
  limitMs = LIMIT_MS,
  now = () => performance.now(),
  schedule = scheduleFlush,
}: {
  readonly emit: (stall: LoopStall) => void;
  readonly limitMs?: number;
  readonly now?: () => number;
  readonly schedule?: ScheduleFlush;
}) {
  if (active) throw new LoopMonitorAlreadyEnabled();
  const installed = monitor(emit, limitMs, now, schedule);
  active = installed;
  return {
    worst: installed.worst,
    [Symbol.dispose]() {
      if (active !== installed) return;
      active = undefined;
      installed.stop();
    },
  };
}

/** Name a scheduled pass or a selected contract operation using its fixed name. */
export function observeLoopPass<T>(name: string, work: () => T): T {
  const installed = active;
  if (!installed) return work();
  const pass: Pass = { name, measuring: false, turn: undefined };
  return context.run(pass, () => installed.measure(pass, work));
}

/** Count only the synchronous portion of a call. Async I/O and long polls
 * keep the pass name across awaits but add no elapsed time while waiting. */
export function measureLoopWork<T>(work: () => T): T {
  const installed = active;
  if (!installed) return work();
  const pass = context.getStore();
  return pass ? installed.measure(pass, work) : work();
}

/** Actual rows delivered by SQLite or bytes materialized by a handler. */
export function countLoopRead(rows: number, bytes = 0): void {
  const turn = active && context.getStore()?.turn;
  if (!turn) return;
  turn.rows += rows;
  turn.bytes += bytes;
}
