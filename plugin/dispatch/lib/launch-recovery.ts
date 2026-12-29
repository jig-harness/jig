/** Which launch records a death keeps and how a supervised one is read: the recovery of a follow-up whose result or exit the host could not write. */
import type { HostIdentity } from "../../shared/liveness.ts";
import type { ProcessRow } from "../../shared/process-table.ts";
import type {
  LaunchClaim,
  LaunchRecord,
  LaunchState,
  ReadRecord,
} from "./launches.ts";
import { processFacts, UNCONFIRMED_CLEANUP } from "./launch-supervision.ts";
import {
  diedWithoutResult,
  isRerun,
  retryableStartup,
} from "./session-startup.ts";
import {
  unwrittenExitWitness,
  type UnwrittenIndex,
} from "./unwritten-result.ts";
import { idsOf, latestBy } from "./launch-keep.ts";
import { type HostWitness, witnessDriveDeaths } from "./launch-drive-gone.ts";

/**
 * The latest follow-up of each pull request, kept while it is a first death
 * the next launch runs again: its record is what recognises that launch as
 * the recovery, so it stays until a later record of the pull request exists.
 */
export function latestDeaths(records: ReadRecord[]): Set<string> {
  const latest = latestBy(records, (r) =>
    r.record.action === "followup" && !retryableStartup(r)
      ? `${r.record.repo}#${String(r.record.pr)}`
      : null,
  );
  return idsOf(
    latest,
    (r) =>
      r.record.rerunDied !== 0 && diedWithoutResult(r) && !isRerun(r.record),
  );
}

/** Why a pickup whose supervised stage ended without a cleanup witness, with every recorded process gone, reads as died. */
export const PICKUP_GONE =
  "its wrapper, supervisor and stage process are all gone on this host, and it recorded no exit";

/**
 * Whether a pickup held for want of a cleanup witness has every recorded
 * process (its wrapper, supervisor and stage child) judged gone on this
 * host: nothing of it is left to hold its item or its account's slot, so
 * its claimed item takes the stalled-pickup path. One with a process alive,
 * or one that could not be judged, still holds.
 */
function pickupGone(
  state: Extract<LaunchState, { kind: "unknown" }>,
  record: LaunchRecord,
): boolean {
  return (
    record.action === "pickup" &&
    state.reason === UNCONFIRMED_CLEANUP &&
    state.liveProcess === undefined &&
    state.unjudged !== true &&
    state.wallUnrecorded !== true
  );
}

/**
 * A supervised launch whose wrapper ended with no exit written is held for
 * want of a cleanup witness; the wrapper's own evidence that it could not
 * write the exit, kept only after it confirmed the stage's processes ended,
 * is that witness, and the record is then a death a follow-up runs again.
 */
export function witnessedState(
  state: LaunchState,
  record: LaunchRecord,
  root: string,
  unwritten?: UnwrittenIndex,
): LaunchState {
  if (state.kind === "unknown" && pickupGone(state, record))
    return {
      kind: "died",
      reason: PICKUP_GONE,
      process: state.process,
    };
  if (
    state.kind === "unknown" &&
    state.reason === UNCONFIRMED_CLEANUP &&
    state.liveProcess === undefined &&
    unwrittenExitWitness(root, record.id, record.token, unwritten)
  )
    return {
      kind: "died",
      reason: "its exit could not be written after its cleanup was confirmed",
      process: state.process,
    };
  return state;
}

export const NO_PROCESS: LaunchClaim = {
  hostId: "",
  host: "",
  bootId: "",
  pid: 0,
  start: "",
  claimedAt: "",
};

/** The state of a launch that ended on its account's wall, which was never written: the account stays held until a person clears the record. */
export function wallUnrecordedState(
  claim: LaunchClaim | null | undefined,
  rows: ProcessRow[] | null,
  here: HostIdentity,
): LaunchState {
  return {
    kind: "unknown",
    reason: "it ended on its account's wall, which could not be recorded",
    wallUnrecorded: true,
    process: claim ?? NO_PROCESS,
    // Only a judged process table proves the stage's processes gone.
    ...(claim == null
      ? { unjudged: true as const }
      : processFacts(claim, rows, here)),
  };
}

/** One record's state as `readLaunches` reads it: the witnesses of `witnessedState`, then this host's evidence that a drive launch ended (`launch-drive-gone.ts`). */
export async function witnessed(
  state: LaunchState,
  record: LaunchRecord,
  root: string,
  witness: HostWitness,
): Promise<LaunchState> {
  const read = { record, state: witnessedState(state, record, root) };
  const [seen] = await witnessDriveDeaths([{ ...read, result: null }], witness);
  return seen?.state ?? read.state;
}
