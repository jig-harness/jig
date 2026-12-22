/** The kept CI-hold record of a stop that is written from outside its driver. */
import { parseMs } from "../../../../../../plugin/shared/time.ts";
import { lastStopEvent } from "./state/events.ts";
import { readStateSnapshot } from "./state/snapshot.ts";
import {
  holdFallbackHead,
  holdTransitionId,
  isStopCiHold,
  type StopCiHold,
  stopCiHoldOf,
} from "./state/stop-ci-hold-record.ts";

/**
 * What the recovered stop of the driver started at `started` says of a CI hold
 * that is still active: the record that driver's own stop made, else, for a
 * stop a person asked for (its driver leaves the settlement to `--stop`), that
 * the hold was kept. `null` when there is nothing to say. Local reads only.
 */
export function recoveredStopCiHold(
  stateDir: string,
  pr: string,
  started: string,
  byPerson: boolean,
): StopCiHold | null {
  const stored = readStateSnapshot(stateDir, pr);
  if (!stored.ok) return null;
  const hold = stored.state.ciHold;
  if (hold === null || hold.phase === "released") return null;
  const stop = lastStopEvent(stored.state.events ?? []);
  // An earlier run's stop says nothing of this driver's.
  if (
    stop !== undefined &&
    parseMs(stop.at) >= parseMs(started) &&
    isStopCiHold(stop.ciHold)
  )
    return stop.ciHold;
  if (!byPerson) return null;
  return (
    stopCiHoldOf({
      reason: "a person stopped the drive before it could release the CI hold",
      head: holdFallbackHead(hold, stored.state),
      transition: holdTransitionId(hold),
    }) ?? null
  );
}
