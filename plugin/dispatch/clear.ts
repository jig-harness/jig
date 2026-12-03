/**
 * `jig dispatch clear <record>`: a person removes a launch record the tick
 * cannot settle on its own: an unknown one (claimed on another host or
 * before a reboot, or ended on its account's wall that could not be
 * recorded), a pending one whose launch cannot be retried (a stuck one,
 * `lib/stuck-launches.ts`), or one that
 * does not read (which keeps every `--apply` from launching). Each holds
 * its stage and its account's slot until it is cleared. A record whose
 * wrapper or registered stage process is alive is refused: stop the session first.
 *
 * It takes the tick lock, so no tick holding the record in memory writes
 * it back after it is removed.
 *
 * Only those records clear: an ended or died one, and a pending one whose
 * launch can still be retried, are the tick's to settle.
 *
 * Once the record is gone, and the tick lock released, this host's own
 * shared claim of it (a drive's launch claim, a follow-up's marker) is
 * settled on the forge (`lib/cleared-claims.ts`), so a reader of the pull
 * request no longer reads the launch as held. A claim it cannot settle is
 * named, with the exit below; this host's next `--apply` tick that reads the
 * pull request ends an open claim of the launch that reads and names this
 * host. A claim that does not read, or a follow-up marker naming no host
 * whose record is gone and whose outcome record does not name it, is a
 * person's to settle. A drive that never started stays as a cancelled record
 * until its claims are settled.
 *
 * Exit codes: 0 cleared; 2 usage, no such record, a record that may not be
 * cleared or that changed while it was read; 3 a tick holds the lock; 4
 * cleared, but a shared claim of it is not confirmed settled.
 */
import {
  inspectRow,
  isRecordId,
  type InspectedRow,
  removeRecordIf,
} from "./lib/launches.ts";
import { existingStateDb } from "./lib/state.ts";
import { retryable } from "./lib/stuck-launches.ts";
import { giveBackLaunch } from "./lib/provider-spend.ts";
import { stateRoot, takeTickLock } from "./receipts.ts";
import {
  type ClearedClaims,
  type ClearedForge,
  type ClearedLaunch,
  cancelCleared,
  clearedLaunch,
  keptUntilSettled,
  settleClearedClaims,
} from "./lib/cleared-claims.ts";

/** A tick holds the lock: try again once it is done. */
const LOCK_HELD = 3;
/** The record is cleared, but a shared claim of it is not confirmed settled. */
const CLAIM_UNSETTLED = 4;

/** Why a row may not be cleared; `null` when a person may clear it. */
function refusal(id: string, row: InspectedRow): string | null {
  const { state, record } = row;
  if (state.kind === "alive")
    return `${id} is running (process ${state.process.pid}); stop its session first`;
  if (state.kind === "unknown" && state.liveProcess !== undefined)
    return `${id} has a running supervised process (${state.liveProcess.pid}); stop its session first`;
  // The claim speaks whether or not the record reads.
  if (record === null) return null;
  if (state.kind === "unknown") return null;
  if (state.kind === "pending") {
    if (!retryable(record)) return null;
    return `${id} is pending and its launch can still be retried`;
  }
  return `${id} is ${state.kind}: the tick settles it and its outcome row, and it keeps its protections until it is pruned`;
}

export async function clearMain(
  id: string,
  root = stateRoot(),
  forge: ClearedForge = {},
): Promise<number> {
  if (!isRecordId(id)) {
    console.error(`jig dispatch clear: ${id} is not a launch record id`);
    return 2;
  }
  const removed = await removeUnderLock(id, root);
  if (typeof removed === "number") return removed;
  const { row, launch } = removed;
  const state = row.record === null ? "unreadable" : row.state.kind;
  const claims =
    launch === null ? null : await settleClearedClaims(launch, root, forge);
  const kept = keptUntilSettled(launch) && !dropSettled(id, row, claims, root);
  console.log(
    JSON.stringify({
      record: id,
      cleared: true,
      state,
      ...(claims === null ? {} : { claims }),
      ...(kept ? { kept: "cancelled" } : {}),
    }),
  );
  if (claims?.unobserved)
    console.error(
      `jig dispatch clear: PR #${claims.pr} lists no drive claim of this launch: none was posted, or the listing lags and this host's next --apply tick that reads it ends the claim`,
    );
  return reportUnsettled(claims, kept);
}

/** Remove a cancelled record once its claims are settled; whether it was. */
function dropSettled(
  id: string,
  row: InspectedRow,
  claims: ClearedClaims | null,
  root: string,
): boolean {
  if (claims === null || claims.unsettled.length > 0) return false;
  removeRecordIf(id, { claim: row.claim, exit: row.exit }, root);
  return true;
}

/** Remove the record under the tick lock; the row removed with the launch whose claims it settles, or the exit code that refused it. */
async function removeUnderLock(
  id: string,
  root: string,
): Promise<{ row: InspectedRow; launch: ClearedLaunch | null } | number> {
  const lock = takeTickLock(root);
  if ("heldBy" in lock) {
    console.error(
      `jig dispatch clear: a tick holds the lock (${lock.heldBy}); try again once it is done`,
    );
    return LOCK_HELD;
  }
  try {
    const row =
      existingStateDb(root) === null ? null : await inspectRow(id, root);
    if (row === null) {
      console.error(`jig dispatch clear: no launch record ${id}`);
      return 2;
    }
    const refused = refusal(id, row);
    if (refused !== null) {
      console.error(`jig dispatch clear: ${refused}`);
      return 2;
    }
    // Read before the removal: a record that does not read keeps its target in the row's columns.
    const launch = clearedLaunch(id, row, root);
    const gone = keptUntilSettled(launch)
      ? cancelCleared(id, row, root)
      : removeRecordIf(id, row, root);
    if (!gone) {
      console.error(
        `jig dispatch clear: ${id} changed while it was read (a wrapper claimed it or it ended); try again`,
      );
      return 2;
    }
    // A launch that never started gives its reservation back; one that may have run keeps it.
    if (row.record !== null && row.state.kind === "pending")
      giveBackLaunch(row.record);
    return { row, launch };
  } finally {
    lock.release();
  }
}

/** Name each claim not confirmed settled; the exit code. */
function reportUnsettled(claims: ClearedClaims | null, kept: boolean): number {
  if (claims === null || claims.unsettled.length === 0) return 0;
  for (const why of claims.unsettled)
    console.error(`jig dispatch clear: ${why}`);
  console.error(
    `jig dispatch clear: the record is cleared, but its claims on PR #${claims.pr} are not confirmed settled; this host's next --apply tick that reads it ends an open one that reads and names this host, and any other is a person's to settle`,
  );
  if (kept)
    console.error(
      "jig dispatch clear: the launch never started, so its record holds nothing and is kept as cancelled for that tick to write its end as never executed",
    );
  return CLAIM_UNSETTLED;
}
