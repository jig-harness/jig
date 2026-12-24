/**
 * What a running level-1 loop publishes beside its lease: the driver
 * generation a `stop` addresses, the mailbox it reads, and whether it was
 * admitted on the pull request's ledger. The lease says whether the loop is
 * alive; a row counts only for the lease generation it was written under.
 */
import { driveDb } from "./db.ts";
import { type Lease, leaseAlive, leaseRefsFor, readLease } from "./lease.ts";
import { canonicalPr } from "./store.ts";

/** A level-1 loop that holds its pull request now. */
export interface LiveLocalLoop {
  lease: Lease;
  /** The driver generation a `stop` names to end this loop alone. */
  generation: number;
  mailbox: string;
  /** Whether the loop wrote its ownership to the pull request's ledger. */
  admitted: boolean;
}

/** Publish the loop that just took `lease`, replacing an earlier loop's row. */
export function publishLocalLoop(
  stateDir: string,
  pr: string,
  lease: Lease,
  loop: { generation: number; mailbox: string },
): void {
  const drive = driveDb(stateDir);
  drive.db.run(
    `INSERT INTO local_loops
       (clone, pr, lease_generation, driver_generation, mailbox, admitted)
     VALUES (?, ?, ?, ?, ?, 0)
     ON CONFLICT (clone, pr) DO UPDATE SET
       lease_generation = excluded.lease_generation,
       driver_generation = excluded.driver_generation,
       mailbox = excluded.mailbox,
       admitted = 0`,
    [
      drive.clone,
      canonicalPr(pr),
      lease.generation,
      loop.generation,
      loop.mailbox,
    ],
  );
}

/** Record that the loop of driver `generation` was admitted on the ledger. */
export function admitLocalLoop(
  stateDir: string,
  pr: string,
  generation: number,
): void {
  const drive = driveDb(stateDir);
  drive.db.run(
    "UPDATE local_loops SET admitted = 1 WHERE clone = ? AND pr = ? AND driver_generation = ?",
    [drive.clone, canonicalPr(pr), generation],
  );
}

/** Read the matching lease without treating an expired heartbeat as a release. */
export function localLoop(stateDir: string, pr: string): LiveLocalLoop | null {
  const drive = driveDb(stateDir);
  const row = drive.db
    .query(
      "SELECT lease_generation, driver_generation, mailbox, admitted FROM local_loops WHERE clone = ? AND pr = ?",
    )
    .get(drive.clone, canonicalPr(pr)) as {
    lease_generation: number;
    driver_generation: number;
    mailbox: string;
    admitted: number;
  } | null;
  if (row === null) return null;
  const lease = leaseRefsFor(stateDir, pr)
    .map(readLease)
    .find(
      (l): l is Lease => l !== null && l.generation === row.lease_generation,
    );
  return lease === undefined
    ? null
    : {
        lease,
        generation: row.driver_generation,
        mailbox: row.mailbox,
        admitted: row.admitted === 1,
      };
}

/** The level-1 loop with a current lease, for launcher admission. */
export function liveLocalLoop(
  stateDir: string,
  pr: string,
): LiveLocalLoop | null {
  const loop = localLoop(stateDir, pr);
  return loop !== null && leaseAlive(loop.lease) ? loop : null;
}

/** Retire a finished loop once no ledger recovery is still owed. */
export function retireLocalLoop(
  stateDir: string,
  pr: string,
  generation: number,
): void {
  const { db, clone } = driveDb(stateDir);
  db.run(
    "DELETE FROM local_loops WHERE clone = ? AND pr = ? AND driver_generation = ? AND recovery IS NULL",
    [clone, canonicalPr(pr), generation],
  );
}
