// Scope: a person's retry or dispatch right after a pull request closed. The
// close is stored in one write and shown from then on; two more carry it over
// to the work partition, and until then the request would be refused.
import { drainSourceInvalidations } from "../intake/drain.ts";
import type { StartOfWork } from "../storage/closed-pulls.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";

export type ClosedPullHub = Pick<
  RecoveredHubStorage,
  "closedPullStep" | "applySourceInvalidation" | "confirmSourceInvalidation"
>;

/** The longest that a request waits for it. The dashboard waits five seconds
 * for the answer to a retry. */
export const CARRY_OVER_MS = 3_000;

/** What a person is told when the wait was not enough. It names no pull
 * request, since the reader may not see the one that is waited for. */
export const CARRY_OVER_LATE =
  "the Hub is still recording the last change to this work; try again in a moment";

/** Carry the closed pull requests of this work over, side by side with
 * whatever else does so, since each step may be made twice. `none`: nothing
 * was left to carry, so the decision stands. `late`: the wait ended first. The
 * writes then go on by themselves. */
export async function carryClosedPulls(
  hub: ClosedPullHub,
  workId: string,
  start: StartOfWork,
  signal: AbortSignal,
): Promise<"none" | "carried" | "late"> {
  let step = hub.closedPullStep(workId, start);
  if (!step) return "none";
  let { atMs } = step;
  const bound = AbortSignal.any([signal, AbortSignal.timeout(CARRY_OVER_MS)]);
  const ended = Promise.withResolvers<"late">();
  const late = () => ended.resolve("late");
  if (bound.aborted) late();
  bound.addEventListener("abort", late, { once: true });
  const carried = drainSourceInvalidations(
    {
      nextSourceInvalidation() {
        step = hub.closedPullStep(workId, start);
        atMs = step?.atMs ?? atMs;
        return step?.position;
      },
      applySourceInvalidation: hub.applySourceInvalidation,
      confirmSourceInvalidation: hub.confirmSourceInvalidation,
    },
    step.position.partition,
    { nowMs: () => atMs, signal: bound },
    // A failed step is left to the next drain, and the next decision says what
    // is wrong with the storage.
  ).then(
    () => "carried" as const,
    () => "carried" as const,
  );
  try {
    return await Promise.race([carried, ended.promise]);
  } finally {
    bound.removeEventListener("abort", late);
  }
}
