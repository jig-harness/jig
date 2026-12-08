/**
 * A dispatched pickup's claim, recorded where it is made. `tracker.ts claim`
 * records an indeterminate intent before writing to the tracker, then
 * records whether it landed. In a pass the dispatcher
 * started, `JIG_LAUNCH` names the pickup's launch record, and the claimed item
 * joins that record's persisted claim set. The tick then knows the claim is its
 * pickup's however soon the pass ends after it, and whether or not a tick read
 * the item in progress while the pass ran: a served person's item in progress
 * counts as a pickup's only with that evidence (`plan-pickups.ts`).
 *
 * The same transaction writes the claim's allocation charge
 * (`allocation-store.ts`), keyed by claim id so a replay counts once, with
 * the lane the repository's newest ranking gave the item and the lane
 * weights the host's weights file holds now. The charge is written under a
 * savepoint: a charge that fails to write is rolled back alone and reported
 * beside the noted claim, which still commits.
 *
 * Outside a dispatched pickup it notes nothing: a person's own claim, a
 * drive's pass, a follow-up. The record and the acknowledgement have separate
 * writers, so a tick writing a stale record cannot erase a claim.
 */
import type { Database } from "bun:sqlite";
import { realpathSync } from "node:fs";
import { launchOf } from "../../shared/launched-session.ts";
import { attempt, failed, ok, type Outcome } from "../../shared/outcome.ts";
import {
  readLaneWeights,
  weightsFilePath,
} from "../../shared/priorities/weights.ts";
import { processTable } from "../../shared/process-table.ts";
import { currentMs } from "../../shared/time.ts";
import { stateRoot } from "../receipts.ts";
import { claimId, writeCharge } from "./allocation-store.ts";
import { holdsItem } from "./launch-pickups.ts";
import {
  matchesLaunchIdentity,
  type LaunchIdentityRow,
} from "./launch-identity.ts";
import {
  holds,
  inspectRow,
  isLaunchRecord,
  isRecordId,
  type LaunchRecord,
} from "./launches.ts";
import { inTransaction, stateDb } from "./state.ts";

/** Why nothing is noted outside a dispatched pass; a caller says nothing about it. */
export const NOT_DISPATCHED = "this process is no dispatched pickup";

/** Whether the claim was noted, on which record; or why this process has no pickup record to note it on. */
export type ClaimNote =
  | { noted: true; record: string; chargeFailed?: string }
  | { noted: false; why: string };

type PickupClaimRow = LaunchIdentityRow & { record: string };
type ClaimAttemptOutcome = "indeterminate" | "claimed" | "refused";

export interface PickupClaimAttempt {
  launch: string;
  item: string;
  previous: ClaimAttemptOutcome | null;
}

/**
 * Validate the launch, workspace and intended identity, and commit its intent
 * before any tracker writes. A launch that cannot record its intent cannot claim.
 */
export async function beginPickupClaim(
  key: string,
  workspace: string,
  person: string | undefined,
  env: Record<string, string | undefined> = process.env,
  root = stateRoot(),
): Promise<
  Outcome<PickupClaimAttempt | null, "state-unwritable" | "launch-refused">
> {
  const id = launchOf(env);
  if (id === null) return ok(null);
  if (!isRecordId(id))
    return failed(
      "launch-refused",
      "JIG_LAUNCH does not name a pickup launch record",
    );

  try {
    const db = stateDb(root);
    const own = activePickup(db, id, key, workspace, person);
    if (typeof own === "string") return failed("launch-refused", own);
    const overlaps = overlappingPickups(db, own, key);
    const conflict = await competingPickup(overlaps, key, root);
    if (conflict !== null) return failed("launch-refused", conflict);

    return inTransaction(db, () => {
      const current = activePickup(db, id, key, workspace, person);
      if (typeof current === "string") return failed("launch-refused", current);
      if (
        JSON.stringify(overlappingPickups(db, current, key)) !==
        JSON.stringify(overlaps)
      )
        return failed(
          "launch-refused",
          `the launch records holding ${key} changed while they were checked`,
        );
      const noted = notedPickupClaim(key, env, root);
      const prior = db
        .query(
          "SELECT outcome FROM pickup_claim_attempts WHERE launch = ? AND item = ?",
        )
        .get(id, key) as { outcome: ClaimAttemptOutcome } | null;
      db.query(
        "INSERT OR IGNORE INTO pickup_claim_attempts (launch, item, outcome) VALUES (?, ?, 'indeterminate')",
      ).run(id, key);
      return ok({
        launch: id,
        item: key,
        previous: noted === null ? (prior?.outcome ?? null) : "claimed",
      });
    });
  } catch (error) {
    return failed(
      "state-unwritable",
      `recording the intent to claim ${key}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function activePickup(
  db: Database,
  id: string,
  key: string,
  workspace: string,
  person: string | undefined,
): LaunchRecord | string {
  const row = db
    .query(
      "SELECT id, repo, action, pr, item, created_at, record, exit, result FROM launches WHERE id = ?",
    )
    .get(id) as
    | (PickupClaimRow & { exit: string | null; result: string | null })
    | null;
  if (row === null) return `launch record ${id} is not on this host`;
  const record = pickupRecord(row);
  if (record === null) return `launch record ${id} does not read`;
  const why = refusal(record, key);
  if (why !== null) return why;
  if (
    row.exit !== null ||
    row.result !== null ||
    record.cancelledAt !== undefined
  )
    return `launch record ${id} has ended or recorded its result`;
  if (
    record.workspace === null ||
    realpathSync(record.workspace.path) !== realpathSync(workspace)
  )
    return `launch record ${id} does not hold this checkout`;
  const served =
    record.batchItems?.find((item) => item.key === key)?.person ??
    record.servedPerson;
  return served?.toLowerCase() === person?.toLowerCase()
    ? record
    : `launch record ${id} does not hold ${key} for this identity`;
}

/** Keep the row used for each judgment so the transaction can reject concurrent changes. */
function overlappingPickups(db: Database, record: LaunchRecord, key: string) {
  return db
    .query(
      `SELECT id, repo, action, pr, item, created_at, record, "claim", exit FROM launches
       WHERE repo = $repo AND action = 'pickup' AND item = $key AND id != $id
       UNION
       SELECT l.id, l.repo, l.action, l.pr, l.item, l.created_at, l.record, l."claim", l.exit
       FROM pickup_batch_members AS member
       CROSS JOIN launches AS l ON l.id = member.launch
       WHERE member.repo = $repo AND member.item = $key AND l.id != $id
       ORDER BY id`,
    )
    .all({ $id: record.id, $repo: record.repo, $key: key }) as Array<{
    id: string;
  }>;
}

/** Whether an overlapping pickup still holds its stage or cannot be read. */
async function competingPickup(
  overlaps: ReturnType<typeof overlappingPickups>,
  key: string,
  root: string,
): Promise<string | null> {
  if (overlaps.length === 0) return null;
  const snapshot = await processTable(5);
  for (const { id } of overlaps) {
    const other = await inspectRow(id, root, 5, undefined, snapshot);
    if (other === null) continue;
    if (other.record === null)
      return `launch record ${id} may hold ${key} but cannot be read`;
    if (holds(other.state) && refusal(other.record, key) === null)
      return `launch record ${id} also holds ${key} and has not ended`;
  }
  return null;
}

function pickupRecord(row: PickupClaimRow): LaunchRecord | null {
  const record: unknown = JSON.parse(row.record);
  return isLaunchRecord(record) && matchesLaunchIdentity(row, record)
    ? record
    : null;
}

/** Mark a definite refusal. Errors after a tracker write leave the intent indeterminate. */
export function refusePickupClaim(
  pending: PickupClaimAttempt,
  root = stateRoot(),
): Outcome<unknown, "state-unwritable"> {
  return attempt(
    "state-unwritable",
    `recording the refused claim of ${pending.item}`,
    () =>
      stateDb(root)
        .query(
          "UPDATE pickup_claim_attempts SET outcome = 'refused' WHERE launch = ? AND item = ? AND outcome = 'indeterminate'",
        )
        .run(pending.launch, pending.item),
  );
}

/** The active pickup that explicitly noted this item's claim in this launch. */
export function notedPickupClaim(
  key: string,
  env: Record<string, string | undefined> = process.env,
  root = stateRoot(),
): LaunchRecord | null {
  const id = launchOf(env);
  if (id === null || !isRecordId(id)) return null;
  const row = stateDb(root)
    .query(
      `SELECT launches.id, launches.repo, launches.action, launches.pr, launches.item, launches.created_at, launches.record FROM pickup_claims
       JOIN launches ON launches.id = pickup_claims.launch
       WHERE pickup_claims.launch = ? AND pickup_claims.item = ?`,
    )
    .get(id, key) as PickupClaimRow | null;
  if (row === null) return null;
  const record = pickupRecord(row);
  return record !== null && refusal(record, key) === null ? record : null;
}

/** Note `key`'s claim on the pickup record this process runs under. */
export function notePickupClaim(
  key: string,
  env: Record<string, string | undefined> = process.env,
  root = stateRoot(),
): Outcome<ClaimNote, "state-unwritable"> {
  const id = launchOf(env);
  if (id === null || !isRecordId(id))
    return ok({ noted: false, why: NOT_DISPATCHED });
  const written = attempt(
    "state-unwritable",
    `the claim of ${key} on launch record ${id}`,
    () => {
      const db = stateDb(root);
      return inTransaction(db, () => {
        const row = db
          .query(
            "SELECT id, repo, action, pr, item, created_at, record FROM launches WHERE id = ?",
          )
          .get(id) as PickupClaimRow | null;
        if (row === null) return `launch record ${id} is not on this host`;
        const record = pickupRecord(row);
        if (record === null) return `launch record ${id} does not read`;
        const why = refusal(record, key);
        if (why !== null) return why;
        db.query(
          "INSERT OR IGNORE INTO pickup_claims (launch, item) VALUES (?, ?)",
        ).run(id, key);
        db.query(
          "UPDATE pickup_claim_attempts SET outcome = 'claimed' WHERE launch = ? AND item = ?",
        ).run(id, key);
        return { charge: chargeUnderSavepoint(db, id, key, record.repo, env) };
      });
    },
  );
  if (!written.ok) return failed("state-unwritable", written.failure.reason);
  const value = written.value;
  if (typeof value === "string") return ok({ noted: false, why: value });
  return ok({
    noted: true,
    record: id,
    ...(value.charge === null ? {} : { chargeFailed: value.charge }),
  });
}

/**
 * Write the claim's charge under a savepoint of the claim's transaction; why
 * it failed, rolled back alone, or `null` when it was written (or replayed).
 */
function chargeUnderSavepoint(
  db: Database,
  launch: string,
  key: string,
  repo: string,
  env: Record<string, string | undefined>,
): string | null {
  db.run("SAVEPOINT allocation_charge");
  const charged = attempt(
    "state-unwritable",
    `the allocation charge of ${key}`,
    () =>
      writeCharge(
        db,
        { claimId: claimId(launch, key), repo, item: key, atMs: currentMs() },
        readLaneWeights(weightsFilePath(env)),
      ),
  );
  if (!charged.ok) db.run("ROLLBACK TO allocation_charge");
  db.run("RELEASE allocation_charge");
  return charged.ok ? null : charged.failure.reason;
}

/** Why `record` takes no claim of `key`; `null` when it does. */
function refusal(record: LaunchRecord, key: string): string | null {
  if (record.action !== "pickup")
    return `launch record ${record.id} is a ${record.action}'s, not a pickup's`;
  if (!holdsItem(record, key))
    return `launch record ${record.id} no longer holds its item`;
  const members = record.batchItems?.map((i) => i.key) ?? [record.item];
  return members.includes(key)
    ? null
    : `launch record ${record.id} picks up ${members.join(", ")}, not ${key}`;
}
