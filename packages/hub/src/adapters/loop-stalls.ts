// Scope: bounded process-local timing of synchronous work on the hub's loop.
import { AsyncLocalStorage } from "node:async_hooks";

export interface LoopStall {
  readonly name: string;
  readonly milliseconds: number;
  readonly rows: number;
  readonly bytes: number;
}

/** A wait for the disk that held up its caller, and not the loop. */
export type StorageWait = Pick<LoopStall, "name" | "milliseconds">;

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
  nested?: NestedWork;
  outermost?: Turn;
}

interface NestedWork {
  milliseconds: number;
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

function wholeTurn(turn: Turn): Turn {
  const { nested } = turn;
  return nested
    ? {
        ...turn,
        milliseconds: turn.milliseconds + nested.milliseconds,
        rows: turn.rows + nested.rows,
        bytes: turn.bytes + nested.bytes,
      }
    : turn;
}

const stallOf = (name: string, { milliseconds, rows, bytes }: Turn) => ({
  name,
  milliseconds: Math.ceil(milliseconds),
  rows,
  bytes,
});

/** Report a combined turn when each named part is below the limit. */
function overLimit(
  name: string,
  turn: Turn,
  whole: Turn,
  limit: number,
  hasSlowChild: boolean,
) {
  if (turn.milliseconds > limit) return { name, turn };
  if (turn.outermost || hasSlowChild || whole.milliseconds <= limit)
    return undefined;
  return { name: "loop.combined", turn: whole };
}

function healthName(
  name: string,
  callerIsSlow: boolean,
  slowChild: string | null | undefined,
) {
  if (callerIsSlow && (slowChild === undefined || slowChild === name))
    return name;
  if (!callerIsSlow && typeof slowChild === "string") return slowChild;
  return "loop.combined";
}

function addSlowChild(
  children: Map<Turn, string | null>,
  name: string,
  outermost: Turn | undefined,
) {
  if (!outermost) return;
  const previous = children.get(outermost);
  children.set(
    outermost,
    previous === undefined || previous === name ? name : null,
  );
}

function addNested(caller: Turn, work: NestedWork) {
  caller.nested ??= {
    milliseconds: 0,
    rows: 0,
    bytes: 0,
  };
  const part = caller.nested;
  part.milliseconds += work.milliseconds;
  part.rows += work.rows;
  part.bytes += work.bytes;
}

const readsOf = (turn: Turn) => ({
  rows: turn.rows + (turn.nested?.rows ?? 0),
  bytes: turn.bytes + (turn.nested?.bytes ?? 0),
});

function monitor(
  emit: (stall: LoopStall) => void,
  emitWait: (wait: StorageWait) => void,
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

  function remember(stall: LoopStall, endedAt: number) {
    expire();
    // A longer, newer sample outlives every smaller sample ahead of it.
    while (
      candidates.length > first &&
      (candidates.at(-1)?.stall.milliseconds ?? 0) <= stall.milliseconds
    )
      candidates.pop();
    candidates.push({ stall, endedAt });
  }

  function finish() {
    cancelFlush = undefined;
    const finished: { name: string; turn: Turn }[] = [];
    // Each outer turn keeps the name of its slow child, or null when the
    // pause includes more than one slow operation.
    const slowChildren = new Map<Turn, string | null>();
    for (const pass of pending) {
      const { name, turn } = pass;
      pass.turn = undefined;
      if (!turn) continue;
      finished.push({ name, turn });
      if (turn.milliseconds > limitMs)
        addSlowChild(slowChildren, name, turn.outermost);
    }
    pending.clear();
    for (const { name, turn } of finished.sort(
      (a, b) => a.turn.endedAt - b.turn.endedAt,
    )) {
      const whole = wholeTurn(turn);
      const slowChild = slowChildren.get(turn);
      // Health measures how long the loop was blocked. The journal attributes
      // the work to individual passes so adding its samples counts it once.
      if (!turn.outermost && whole.milliseconds > limitMs)
        remember(
          stallOf(
            healthName(name, turn.milliseconds > limitMs, slowChild),
            whole,
          ),
          whole.endedAt,
        );
      const sample = overLimit(
        name,
        turn,
        whole,
        limitMs,
        slowChild !== undefined,
      );
      if (sample) emit(stallOf(sample.name, sample.turn));
    }
  }

  function time<T>(turn: Turn, work: () => T): T {
    const started = now();
    turn.startedAt = started;
    // A named step can run inside another pass. Suspend the caller's clock
    // until the step returns, so the two accounts do not include the same work.
    const caller = measuringTurn;
    const parent = caller ?? turn.outermost;
    const before = parent && readsOf(turn);
    if (caller) {
      caller.milliseconds += started - caller.startedAt;
      turn.outermost ??= caller.outermost ?? caller;
    }
    measuringTurn = turn;
    try {
      return work();
    } finally {
      const ended = now();
      turn.milliseconds += ended - turn.startedAt;
      turn.endedAt = ended;
      if (parent && before) {
        if (caller) caller.startedAt = ended;
        else parent.endedAt = Math.max(parent.endedAt, ended);
        const after = readsOf(turn);
        addNested(parent, {
          milliseconds: ended - started,
          rows: after.rows - before.rows,
          bytes: after.bytes - before.bytes,
        });
      }
      measuringTurn = caller;
    }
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
      pass.measuring = true;
      try {
        return time(pass.turn, work);
      } finally {
        pass.measuring = false;
      }
    },
    async wait<T>(name: string, work: () => Promise<T>): Promise<T> {
      const started = now();
      try {
        return await work();
      } finally {
        const milliseconds = Math.ceil(now() - started);
        if (milliseconds > limitMs) emitWait({ name, milliseconds });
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
  emitWait = () => undefined,
  limitMs = LIMIT_MS,
  now = () => performance.now(),
  schedule = scheduleFlush,
}: {
  readonly emit: (stall: LoopStall) => void;
  readonly emitWait?: (wait: StorageWait) => void;
  readonly limitMs?: number;
  readonly now?: () => number;
  readonly schedule?: ScheduleFlush;
}) {
  if (active) throw new LoopMonitorAlreadyEnabled();
  const installed = monitor(emit, emitWait, limitMs, now, schedule);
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

/** Report a long wait for the disk under its own name. The loop goes on
 * meanwhile, so it is no stall. */
export function observeWait<T>(
  name: string,
  work: () => Promise<T>,
): Promise<T> {
  return active ? active.wait(name, work) : work();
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
