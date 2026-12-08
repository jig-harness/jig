/** A pickup's dependency and its waiting result are stored in one transaction. */
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { Defect } from "../../shared/errors.ts";
import { stateRoot } from "../receipts.ts";
import { type LaunchRecord, type LaunchRow, recordOf } from "./launches.ts";
import { holdsItem, pickupItems } from "./launch-pickups.ts";
import type { NextOwner } from "./next-owner.ts";
import { inTransaction, stateDb } from "./state.ts";
import {
  dropClearedPickupHold,
  insertPickupHold,
  type PersonPickupHold,
} from "./person-pickup-holds.ts";
import { MOVED_PICKUP, UNREADABLE_PICKUP } from "./pickup-successor-schema.ts";
import { writeResult } from "./launch-result.ts";

/** Store a pickup's dependency and its result together, preserving an existing hold. */
export function recordConditionalResult(
  launch: Pick<LaunchRecord, "id" | "token">,
  item: string,
  hold: Omit<PersonPickupHold, "item" | "at">,
  next: NextOwner,
  root = stateRoot(),
): Outcome<boolean, "refused"> {
  const condition = hold.condition;
  if (condition === undefined)
    throw new Defect("a conditional result needs a pickup dependency");
  const db = stateDb(root);
  return inTransaction(db, () => {
    const own = pickupForConditionalResult(db, root, launch, item);
    if (!own.ok) return own;
    if (own.value === null) return ok(false);
    const { repo, createdAt } = own.value;
    dropClearedPickupHold(db, repo, item, createdAt);
    if (!insertPickupHold(db, repo, item, hold))
      return failed(
        "refused",
        `${item} already has a different pickup hold; its original hold stands`,
      );
    const wrote = writeResult(db, launch.id, {
      result: "waits",
      next,
      refusal: null,
      until: undefined,
      wait: { reason: "pickup-condition", condition },
      framed: undefined,
    });
    if (!wrote)
      throw new Defect(
        "the pickup result changed within its write transaction",
      );
    return ok(wrote);
  });
}

/** Whether `record` is still the single-item pickup of `item` that `launch` names, uncancelled and holding it. */
function stillOwns(
  record: LaunchRecord | null,
  launch: Pick<LaunchRecord, "id" | "token">,
  item: string,
): record is LaunchRecord {
  return (
    record !== null &&
    record.action === "pickup" &&
    record.cancelledAt === undefined &&
    record.token === launch.token &&
    record.item === item &&
    record.batchItems === undefined &&
    holdsItem(record, item)
  );
}

/** Indexed later pickups, including records that do not read (invalid JSON, not a launch record, or naming another id, an edited identity column included) and may have named the item. A row whose indexed creation time was edited earlier than the one its record names is read too, so an edited index cannot make a successor look older than the pickup it supersedes. A row whose indexed repository or action was edited is found by the ones its record names. */
export const PICKUP_SUCCESSORS = `
  SELECT * FROM launches
  WHERE repo = $repo AND action = 'pickup' AND item = $item
    AND created_at >= $at AND (created_at > $at OR rowid > $ordinal)
  UNION ALL
  SELECT launches.* FROM pickup_batch_members AS member
  CROSS JOIN launches ON launches.id = member.launch
  WHERE member.repo = $repo AND member.item = $item AND member.created_at >= $at
    AND (member.created_at > $at OR launches.rowid > $ordinal)
    AND launches.item IS NOT $item
  UNION ALL
  SELECT * FROM launches
  WHERE repo = $repo AND ${UNREADABLE_PICKUP}
    AND item IS NOT $item
    AND created_at >= $at AND (created_at > $at OR rowid > $ordinal)
  UNION ALL
  SELECT * FROM launches
  WHERE repo = $repo AND ${UNREADABLE_PICKUP}
    AND json_valid(record) AND json_extract(record, '$.createdAt') >= $at
    AND created_at < $at
  UNION ALL
  SELECT * FROM launches
  WHERE ${MOVED_PICKUP} AND json_extract(record, '$.repo') = $repo
    AND (created_at >= $at OR json_extract(record, '$.createdAt') >= $at)
`;

/** Why a later pickup of `item`, batch members included, supersedes `record`, or `null` when none does. */
function supersession(
  db: ReturnType<typeof stateDb>,
  root: string,
  record: LaunchRecord,
  own: { id: string; ordinal: number },
  item: string,
): string | null {
  const later = db.query(PICKUP_SUCCESSORS).iterate({
    $repo: record.repo,
    $at: record.createdAt,
    $ordinal: own.ordinal,
    $item: item,
  }) as IterableIterator<LaunchRow>;
  for (const row of later) {
    const successor = recordOf(row, root, new Map(), db);
    if (successor === null)
      return `could not verify whether pickup ${row.id} superseded ${own.id}`;
    if (
      successor.cancelledAt === undefined &&
      pickupItems(successor).includes(item) &&
      holdsItem(successor, item)
    )
      return `pickup ${successor.id} superseded ${own.id} for ${item}`;
  }
  return null;
}

/** Take ownership from the transaction's current records, including batch members. */
function pickupForConditionalResult(
  db: ReturnType<typeof stateDb>,
  root: string,
  launch: Pick<LaunchRecord, "id" | "token">,
  item: string,
): Outcome<LaunchRecord | null, "refused"> {
  const own = db
    .query("SELECT *, rowid AS ordinal FROM launches WHERE id = ?")
    .get(launch.id) as (LaunchRow & { ordinal: number }) | null;
  if (own === null)
    return failed(
      "refused",
      `pickup ${launch.id} no longer has a launch record`,
    );
  if (own.result !== null) return ok(null);
  const record = recordOf(own, root, new Map(), db);
  if (!stillOwns(record, launch, item))
    return failed("refused", `pickup ${launch.id} no longer holds ${item}`);
  const superseded = supersession(db, root, record, own, item);
  return superseded === null ? ok(record) : failed("refused", superseded);
}
