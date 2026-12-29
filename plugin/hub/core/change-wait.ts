/**
 * The change wait port: how a held `changes` call waits for a bump without
 * a timer or a global of the core's own
 * ([design/control-plane.md § The change feed](../../../design/control-plane.md#the-change-feed)).
 *
 * Storage stays the source of truth. The port only says when a held call
 * should read its partitions' change logs again: when a bump committed in
 * one of them, when the platform's own re-check is due, or when the hold
 * ends. A wake may be spurious, and a held call re-reads storage after
 * every wake, so a lost signal costs at most the adapter's re-check
 * interval, never a change. The process adapter implements it with an
 * in-process notifier its worker thread also reaches
 * (`plugin/hub/process/changes.ts`); a platform that holds each partition
 * in one object wakes the calls that object holds.
 */
import type { Outcome } from "../../shared/outcome.ts";
import type {
  BatchResults,
  BatchStep,
  StorageFailureCode,
  StoragePort,
} from "./storage.ts";
import type { UnitContext } from "./unit.ts";

/** Why a wait ended: something may have moved, or the hold is over. */
export type WaitEnd = "moved" | "elapsed";

export interface ChangeWaitPort {
  /** Says bumps committed in `partitions`, waking the calls held on them. */
  moved(partitions: readonly string[]): void;
  /**
   * Waits until a bump in one of `partitions` is said to have committed
   * (`moved`, which the adapter may also answer for a re-check), until
   * `untilAt` (epoch milliseconds) passes or the unit's signal aborts
   * (`elapsed`). It never rejects.
   */
  wait(
    context: UnitContext,
    partitions: readonly string[],
    untilAt: number,
  ): Promise<WaitEnd>;
}

/**
 * How many bumps a change's result says it wrote: an operation that bumps
 * a target's version answers `bumped`, the number of bumps it appended.
 */
function bumpsOf(result: unknown): number {
  if (typeof result !== "object" || result === null) return 0;
  const bumped = (result as { bumped?: unknown }).bumped;
  return typeof bumped === "number" && Number.isSafeInteger(bumped)
    ? bumped
    : 0;
}

/**
 * `storage`, telling `changes` of every committed change whose result
 * says it bumped, so the calls held on that partition wake.
 */
export function signalingStorage(
  storage: StoragePort,
  changes: Pick<ChangeWaitPort, "moved">,
): StoragePort {
  return {
    run: async (context, partition, op, input) => {
      const result = await storage.run(context, partition, op, input);
      if (result.ok && op.kind === "change" && bumpsOf(result.value) > 0)
        changes.moved([partition]);
      return result;
    },
    batch: async <const Steps extends readonly BatchStep<unknown, unknown>[]>(
      context: UnitContext,
      partition: string,
      steps: Steps,
    ): Promise<Outcome<BatchResults<Steps>, StorageFailureCode>> => {
      const result = await storage.batch(context, partition, steps);
      if (
        result.ok &&
        (result.value as readonly unknown[]).some((one) => bumpsOf(one) > 0)
      )
        changes.moved([partition]);
      return result;
    },
    ...(storage.thrownClass === undefined
      ? {}
      : { thrownClass: storage.thrownClass }),
  };
}
