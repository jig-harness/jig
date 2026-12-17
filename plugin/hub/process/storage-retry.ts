import type { Clock } from "../../shared/clock.ts";
import type { Outcome } from "../../shared/outcome.ts";
import type { StorageFailureCode, StoragePort } from "../core/storage.ts";
import type { UnitContext } from "../core/unit.ts";
import { BUSY_TIMEOUT_MS } from "./sqlite.ts";

const RETRY_MS = 25;

/** Retry a busy atomic storage call without blocking the listeners' thread. */
export function retryBusyStorage(
  storage: StoragePort,
  clock: Clock,
  maxWaitMs = BUSY_TIMEOUT_MS,
): StoragePort {
  async function retry<Result>(
    context: UnitContext,
    call: () => Promise<Outcome<Result, StorageFailureCode>>,
  ): Promise<Outcome<Result, StorageFailureCode>> {
    const until = Math.min(context.deadlineAt, clock.now() + maxWaitMs);
    let result = await call();
    while (
      !result.ok &&
      result.failure.code === "busy" &&
      !context.signal.aborted
    ) {
      const remaining = until - clock.now();
      if (remaining <= 0) break;
      await clock.sleep(Math.min(RETRY_MS, remaining), context.signal);
      if (context.signal.aborted || clock.now() >= until) break;
      result = await call();
    }
    return result;
  }

  return {
    ...storage,
    run: (context, partition, op, input) =>
      retry(context, () => storage.run(context, partition, op, input)),
    batch: (context, partition, steps) =>
      retry(context, () => storage.batch(context, partition, steps)),
  };
}
