/**
 * The shared claims of a launch record a person cleared (`jig dispatch
 * clear`): this host's own drive launch claim or follow-up marker that names
 * the record and has no end yet. Without them settled, a reader of the pull
 * request (`jig ask`, `jig send … rearm`, another host's tick) keeps reading
 * the launch as held until this host's next `--apply` tick ends the claim of
 * a record it no longer has (`settleOwnClaims`), and never when no tick reads
 * that pull request.
 *
 * A launch that never started (pending, every attempt answered as not
 * started) withdraws its claims, as a claim that loses its attempt does; any
 * other ends them as died, as the tick ends the claim of a record that is
 * gone. A claim another host made is never touched, and a record whose stage
 * makes no shared claim (a pickup's is the tracker's, a steward pass's none)
 * settles nothing.
 */
import { currentIso } from "../../shared/time.ts";
import {
  type LaunchEnd,
  open,
  readable,
  type ReadClaim,
  type SharedRecords,
  type SharedStage,
} from "../../shared/records/shared.ts";
import { forgeShared } from "../../shared/records/shared-forge.ts";
import { resolveLogin } from "../../skills/drive-pr/scripts/lib/state/ledger-forge.ts";
import { stateRoot } from "../receipts.ts";
import { isDrive, type LaunchRecord, type LaunchState } from "./launches.ts";
import { hostOf } from "./shared-launches.ts";

/** How long each forge call of the settle may take: a person waits on the command. */
const CLEAR_CALL_SEC = 10;

/** The end a cleared launch's claim says. */
export const CLEARED_REASON =
  "a person cleared its launch record (jig dispatch clear)";

/** What clearing a record did to its shared claims. */
export interface ClearedClaims {
  stage: SharedStage;
  pr: number;
  /** Claims whose end was written. */
  ended: number[];
  /** Claims withdrawn, a launch that never started. */
  released: number[];
  /** Why a claim was left without its end: this host's next tick that reads the pull request ends it. */
  unsettled: string[];
}

/** Where the settle reads and writes the shared records, and as which host. */
export interface ClearedForge {
  records?: SharedRecords;
  host?: string;
}

/** The stage whose shared claim a record makes; `null` for one that makes none. */
function stageOf(record: LaunchRecord): SharedStage | null {
  if (isDrive(record)) return "drive";
  return record.action === "followup" ? "followup" : null;
}

/** Whether the cleared launch never started: pending, with every attempt answered as not started. */
export function neverStarted(
  record: LaunchRecord,
  state: LaunchState["kind"],
): boolean {
  return (
    state === "pending" && record.attempts.every((a) => a.outcome === "failed")
  );
}

/** This host's own open claims naming the record, a hostless follow-up marker of an older release included. */
function ownOpen(
  claims: ReadClaim[],
  record: string,
  host: string,
  stage: SharedStage,
): ReadClaim[] {
  return claims.filter(
    (c) =>
      open(c) &&
      c.says.value.record === record &&
      (c.says.value.host === host ||
        (stage === "followup" && c.says.value.host === null)),
  );
}

/**
 * Settle this host's own open claims of a launch record just cleared;
 * `null` when the record's stage makes no shared claim. Never throws: a read
 * or write the forge refuses is named in `unsettled`.
 */
export async function settleClearedClaims(
  record: LaunchRecord,
  state: LaunchState["kind"],
  root = stateRoot(),
  forge: ClearedForge = {},
): Promise<ClearedClaims | null> {
  const stage = stageOf(record);
  if (stage === null || record.pr === null) return null;
  const pr = Number(record.pr);
  const records =
    forge.records ??
    forgeShared({
      login: await resolveLogin(CLEAR_CALL_SEC),
      timeoutSec: CLEAR_CALL_SEC,
    });
  const host = forge.host ?? hostOf(root);
  const target = { repo: record.repo, pr };
  const done: ClearedClaims = {
    stage,
    pr,
    ended: [],
    released: [],
    unsettled: [],
  };
  const read = await records.list(target, stage);
  if (!read.ok) {
    done.unsettled.push(
      `PR #${pr}: its ${stage} claims could not be read: ${read.failure.reason}`,
    );
    return done;
  }
  const mine = ownOpen(readable(read.value), record.id, host, stage);
  const unstarted = neverStarted(record, state);
  const ids = mine.map((c) => c.id);
  // The listing can lag a marker just posted: the record names its own.
  if (
    unstarted &&
    stage === "followup" &&
    record.marker !== null &&
    !ids.includes(record.marker) &&
    !readable(read.value).some((c) => c.id === record.marker)
  )
    ids.push(record.marker);
  if (unstarted) {
    for (const id of ids) await withdraw(records, target, id, done);
    return done;
  }
  const end: LaunchEnd = {
    state: "died",
    at: currentIso(),
    reason: CLEARED_REASON,
  };
  for (const c of mine) {
    const written = await records.end(
      target,
      stage,
      c.id,
      end,
      c.says.value.host === null ? host : undefined,
    );
    if (written.ok) done.ended.push(c.id);
    else
      done.unsettled.push(
        `PR #${pr}: the end of claim comment ${c.id} could not be written: ${written.failure.reason}`,
      );
  }
  return done;
}

/** Withdraw one claim; one already gone counts as withdrawn. */
async function withdraw(
  records: SharedRecords,
  target: { repo: string; pr: number },
  id: number,
  done: ClearedClaims,
): Promise<void> {
  const r = await records.release(target, id);
  if (r.ok || r.failure.code === "not-found") done.released.push(id);
  else
    done.unsettled.push(
      `PR #${target.pr}: claim comment ${id} could not be withdrawn: ${r.failure.reason}`,
    );
}
