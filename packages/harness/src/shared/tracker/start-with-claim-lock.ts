/**
 * The harness's claim lock around a pickup's write phase: competing Jig
 * claims on this host share one file lock in the home directory. The pure
 * claim sequence (`start-for-line.ts`) receives the lock as its `serialize`
 * step, so a caller with another lock (the Hub's lease, a dispatcher) can
 * supply its own.
 */

import { claimLockKey, withClaimLock } from "../pickup/claim-lock.ts";
import {
  startForLine,
  type StartOptions,
  type StartResult,
  type StartTracker,
} from "./start-for-line.ts";
import type { Tracker } from "../../../../../plugin/shared/tracker/port.ts";

/** Keep the write phase from overlapping a pickup claim on this host. */
export function startWithClaimLock(
  tracker: StartTracker & Pick<Tracker, "adapter" | "team">,
  key: string,
  identity: string,
  options: Omit<StartOptions, "serialize">,
): Promise<StartResult> {
  const lock = claimLockKey(tracker, key);
  return startForLine(tracker, key, identity, {
    ...options,
    serialize: async (write) => {
      const result = await withClaimLock(lock, key, write);
      return result.outcome === "retry"
        ? {
            issue: key,
            to: identity,
            outcome: "refused",
            state: null,
            moved: false,
            assigned: false,
            reason: result.reason,
          }
        : result;
    },
  });
}
