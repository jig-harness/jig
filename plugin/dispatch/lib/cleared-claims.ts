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
 * gone. A record that does not read is settled from its row's own columns
 * (repository, stage, pull request), as one that may have run. A claim
 * another host made is never touched, and a record whose stage makes no
 * shared claim (a pickup's is the tracker's, a steward pass's none) settles
 * nothing. A trusted claim that does not read may be this launch's, so it is
 * named as unsettled.
 *
 * A drive that never started is marked cancelled and kept (`cancelCleared`),
 * never removed here: a listing can lag behind a posted claim, so none proves
 * that no claim of the launch is left. A claim the tick finds beside the kept
 * record ends as never executed, which spends none of the drive's recovery
 * allowance. Once a listed claim was withdrawn and none is left unsettled,
 * the record owes no end (`settleWithdrawn`) and the tick prunes it after its
 * retention; until then the tick keeps it.
 */
import { inTransaction } from "../../shared/records/db.ts";
import { currentIso } from "../../shared/time.ts";
import {
  type LaunchEnd,
  open,
  readable,
  type ReadClaim,
  type SharedClaim,
  type SharedRecords,
  type SharedStage,
  unreadable,
} from "../../shared/records/shared.ts";
import {
  openConfiguredSharedRecords,
  resolveConfiguredSharedMedium,
} from "./shared-records-config.ts";
import { readLogin } from "../../skills/drive-pr/scripts/lib/state/ledger-forge.ts";
import { stateRoot } from "../receipts.ts";
import {
  type InspectedRow,
  type LaunchRecord,
  settleEnds,
  writeRecord,
} from "./launches.ts";
import { hostOf, ownRecordClaims, stageOf } from "./shared-launches.ts";
import { stateDb } from "./state.ts";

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
  /** Why a claim was left without its end, or may have been. */
  unsettled: string[];
  /** A drive's listing shows no claim of this launch: none was posted, or the listing lags behind one. */
  unobserved?: true;
}

/** Where the settle reads and writes the shared records, and as which host. */
export interface ClearedForge {
  records?: SharedRecords;
  host?: string;
  medium?: unknown;
}

/** What the settle needs of a cleared launch: its record, or its row's columns when the record does not read. */
export interface ClearedLaunch {
  id: string;
  repo: string;
  stage: SharedStage;
  pr: number;
  /** A follow-up's own marker, as its record names it. */
  marker: number | null;
  /** Whether it never started: pending, with every attempt answered as not started. */
  unstarted: boolean;
}

/** The launch whose claims a cleared row settles, read before its removal; `null` when its stage makes no shared claim. */
export function clearedLaunch(
  id: string,
  row: InspectedRow,
  root = stateRoot(),
): ClearedLaunch | null {
  const { record } = row;
  if (record !== null) return fromRecord(record, row.state.kind);
  const cols = stateDb(root)
    .query("SELECT repo, action, pr FROM launches WHERE id = ?")
    .get(id) as { repo: string; action: string; pr: number | null } | null;
  const stage =
    cols === null
      ? null
      : stageOf({ action: cols.action as LaunchRecord["action"] });
  if (cols === null || stage === null || cols.pr === null) return null;
  return {
    id,
    repo: cols.repo,
    stage,
    pr: cols.pr,
    marker: null,
    unstarted: false,
  };
}

/** Whether a cleared launch's record is kept, cancelled, as evidence that it never executed: a drive's that never started. */
export function keptCancelled(launch: ClearedLaunch | null): boolean {
  return launch !== null && launch.stage === "drive" && launch.unstarted;
}

/**
 * Mark a pending row's record cancelled, which gives back its stage and slot
 * and stops any wrapper claiming it, while the row still has the claim and
 * exit `seen` read; `false` when it no longer does.
 */
export function cancelCleared(
  id: string,
  seen: InspectedRow,
  root = stateRoot(),
): boolean {
  const { record } = seen;
  if (record === null) return false;
  const db = stateDb(root);
  return inTransaction(db, () => {
    const now = db
      .query("SELECT claim, exit FROM launches WHERE id = ?")
      .get(id) as { claim: string | null; exit: string | null } | null;
    if (now === null || now.claim !== seen.claim || now.exit !== seen.exit)
      return false;
    writeRecord({ ...record, cancelledAt: currentIso() }, root);
    return true;
  });
}

/** Let a kept record be pruned after its retention once a claim of it was withdrawn and none is left unsettled. */
export function settleWithdrawn(
  id: string,
  claims: ClearedClaims | null,
  root = stateRoot(),
): void {
  if (claims === null || claims.unsettled.length > 0) return;
  if (claims.released.length > 0) settleEnds([id], currentIso(), root);
}

function fromRecord(
  record: LaunchRecord,
  state: InspectedRow["state"]["kind"],
): ClearedLaunch | null {
  const stage = stageOf(record);
  if (stage === null || record.pr === null) return null;
  return {
    id: record.id,
    repo: record.repo,
    stage,
    pr: Number(record.pr),
    marker: record.action === "followup" ? record.marker : null,
    unstarted:
      state === "pending" &&
      record.attempts.every((a) => a.outcome === "failed"),
  };
}

/** One cleared launch's settle: where it writes, as which host, and what it did so far. */
interface Settle {
  records: SharedRecords;
  host: string;
  target: { repo: string; pr: number };
  done: ClearedClaims;
}

/**
 * Settle this host's own open claims of a launch just cleared. Never throws:
 * a read or write the forge refuses is named in `unsettled`.
 */
export async function settleClearedClaims(
  launch: ClearedLaunch,
  root = stateRoot(),
  forge: ClearedForge = {},
): Promise<ClearedClaims> {
  const { stage, pr } = launch;
  const done: ClearedClaims = {
    stage,
    pr,
    ended: [],
    released: [],
    unsettled: [],
  };
  const records = forge.records ?? (await forgeRecords(done, forge.medium));
  if (records === null) return done;
  const s: Settle = {
    records,
    host: forge.host ?? hostOf(root),
    target: { repo: launch.repo, pr },
    done,
  };
  const read = await records.list(s.target, stage);
  if (!read.ok) {
    done.unsettled.push(
      `PR #${pr}: its ${stage} claims could not be read: ${read.failure.reason}`,
    );
    return done;
  }
  await settleListed(s, launch, read.value);
  nameUnreadable(done, read.value);
  return done;
}

/** Withdraw or end this launch's claims as the listing shows them. */
async function settleListed(
  s: Settle,
  launch: ClearedLaunch,
  claims: SharedClaim[],
): Promise<void> {
  const own = ownRecordClaims(claims, launch.id, s.host, launch.stage);
  if (launch.stage === "drive" && own.length === 0) s.done.unobserved = true;
  const mine = own.filter(open);
  const marker = unlistedMarker(launch, readable(claims));
  if (launch.unstarted) {
    const ids = mine.map((c) => c.id);
    for (const id of marker === null ? ids : [...ids, marker])
      await withdraw(s, id);
    return;
  }
  for (const c of mine) await endClaim(s, c);
  // A marker listed but unreadable is named with the other unreadable claims.
  if (marker !== null && !unreadable(claims).some((c) => c.id === marker))
    s.done.unsettled.push(
      `PR #${launch.pr}: marker comment ${marker} is not in the listing yet, so its end was not written`,
    );
}

/** Name each trusted claim that does not read and was not withdrawn: it may be this launch's, still open. */
function nameUnreadable(done: ClearedClaims, claims: SharedClaim[]): void {
  for (const bad of unreadable(claims)) {
    if (done.released.includes(bad.id)) continue;
    done.unsettled.push(
      `PR #${done.pr}: a trusted ${done.stage} claim (comment ${bad.id} by ${bad.login}) does not read, so whether it is this launch's is not known; a person settles it`,
    );
  }
}

/** The shared records for the configured medium, as the login gh acts as; `null`, named in `unsettled`, when the login or medium does not resolve. */
async function forgeRecords(
  done: ClearedClaims,
  medium?: unknown,
): Promise<SharedRecords | null> {
  const chosen = resolveConfiguredSharedMedium(medium);
  if (!chosen.ok) {
    done.unsettled.push(
      `PR #${done.pr}: the shared records could not be opened: ${chosen.failure.reason}`,
    );
    return null;
  }
  const login = await readLogin(CLEAR_CALL_SEC);
  if (!login.ok) {
    done.unsettled.push(
      `PR #${done.pr}: the forge login could not be read, so its claims were not read: ${login.failure.reason}`,
    );
    return null;
  }
  const opened = openConfiguredSharedRecords(
    { login: login.value, timeoutSec: CLEAR_CALL_SEC },
    chosen.value,
  );
  if (!opened.ok) {
    done.unsettled.push(
      `PR #${done.pr}: the shared records could not be opened: ${opened.failure.reason}`,
    );
    return null;
  }
  return opened.value;
}

/** A follow-up's own marker the listing does not show (it can lag a marker just posted); `null` otherwise. */
function unlistedMarker(
  launch: ClearedLaunch,
  listed: ReadClaim[],
): number | null {
  const { marker } = launch;
  if (marker === null) return null;
  return listed.some((c) => c.id === marker) ? null : marker;
}

/** End one claim as died, a person having cleared its record. */
async function endClaim(s: Settle, c: ReadClaim): Promise<void> {
  const end: LaunchEnd = {
    state: "died",
    at: currentIso(),
    reason: CLEARED_REASON,
  };
  const written = await s.records.end(
    s.target,
    s.done.stage,
    c.id,
    end,
    c.says.value.host === null ? s.host : undefined,
  );
  if (written.ok) s.done.ended.push(c.id);
  else
    s.done.unsettled.push(
      `PR #${s.target.pr}: the end of claim comment ${c.id} could not be written: ${written.failure.reason}`,
    );
}

/** Withdraw one claim; one already gone counts as withdrawn. */
async function withdraw(s: Settle, id: number): Promise<void> {
  const r = await s.records.release(s.target, id);
  if (r.ok || r.failure.code === "not-found") s.done.released.push(id);
  else
    s.done.unsettled.push(
      `PR #${s.target.pr}: claim comment ${id} could not be withdrawn: ${r.failure.reason}`,
    );
}
