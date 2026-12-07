import {
  failed,
  type Failure,
  ok,
  type Outcome,
} from "../../shared/outcome.ts";
import { releaseInFlightRead, takeInFlightRead } from "./operations.ts";
import type { HubPorts } from "./ports.ts";
import type { StorageFailureCode } from "./storage.ts";
import { runUnit, type UnitContext } from "./unit.ts";

type LeaseAnswer<T> =
  | { readonly taken: false; readonly until: number }
  | { readonly taken: true; readonly value: T };

/** Coordinates a target's reads across the request listener and job worker. */
export async function withWorldReadLease<T, Code extends string>(
  ports: Pick<HubPorts, "clock" | "storage">,
  context: UnitContext,
  partition: string,
  target: string,
  read: (bounded: UnitContext) => Promise<Outcome<T, Code>>,
  deferRelease?: (failure: Failure<StorageFailureCode>) => void,
): Promise<Outcome<LeaseAnswer<T>, Code | StorageFailureCode>> {
  const holder = crypto.randomUUID();
  const lease = await ports.storage.run(context, partition, takeInFlightRead, {
    target,
    holder,
    now: ports.clock.now(),
  });
  if (!lease.ok) return lease;
  if (!lease.value.taken) return ok({ taken: false, until: lease.value.until });
  const deadlineAt = Math.min(context.deadlineAt, lease.value.until);
  const localStop = new AbortController();
  const timer = setTimeout(
    () => localStop.abort(),
    Math.max(0, deadlineAt - ports.clock.now()),
  );
  try {
    const answer = await read({
      ...context,
      deadlineAt,
      signal: AbortSignal.any([context.signal, localStop.signal]),
    });
    const released = await ports.storage.run(
      context,
      partition,
      releaseInFlightRead,
      { target, holder },
    );
    if (!answer.ok)
      return released.ok
        ? answer
        : failed(
            answer.failure.code,
            `${answer.failure.reason}; also failed to release the read lease: ${released.failure.reason}`,
            { primary: answer.failure.cause, release: released.failure },
          );
    if (!released.ok) {
      // Keep the release failure identifiable to callers which must not
      // treat a stranded lease as ordinary contention.
      if (!deferRelease)
        return failed(
          released.failure.code,
          `the read completed but failed to release its read lease: ${released.failure.reason}`,
          { release: released.failure },
        );
      // The completed read is usable. The lease expires at its deadline.
      deferRelease(released.failure);
    }
    return ok({ taken: true, value: answer.value });
  } finally {
    clearTimeout(timer);
  }
}

/** Bound the read separately so its caller can still release the lease and checkpoint. */
export function readWithin<T, Code extends string>(
  ports: Pick<HubPorts, "clock" | "observability">,
  context: UnitContext,
  timeoutMs: number,
  read: (bounded: UnitContext) => Promise<Outcome<T, Code>>,
) {
  const remaining = Math.min(
    timeoutMs,
    context.deadlineAt - ports.clock.now() - 1,
  );
  if (remaining <= 0)
    return Promise.resolve(
      failed("deadline-passed", "the read has no time left"),
    );
  return runUnit(
    ports,
    { name: context.unit, timeoutMs: remaining, stop: context.signal },
    read,
  );
}
