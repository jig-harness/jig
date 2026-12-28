// Scope: confirmed provider charges. What a host reports is a claim; a charge
// is confirmed by a caller that verified whose account it is on and which work
// it paid for. A charge is counted on the day it was made and, once its work
// has merged, in the period of that merge.
import { sql } from "drizzle-orm/sql";
import {
  first,
  identifier,
  type Queries,
  refuse,
  safeInteger,
  storedInteger,
} from "../connection.ts";
import { canonicalJson, parseStoredJson } from "../records.ts";
import { pullItem } from "../source-facts.ts";
import { chargesAdded } from "./added.ts";
import {
  boundaryKey,
  boundaryReader,
  type WorkInput,
  workInputs,
} from "./boundary.ts";
import { chargeKey, readCharges, type StoredCharge } from "./charge-row.ts";
import { isPurged } from "./erased.ts";
import { trimmedEventsOf, trimmedFacts } from "./facts.ts";
import {
  digestOf,
  type Evidence,
  fields,
  newestSql,
  readEvidence,
} from "./model.ts";
import { evidenceChanged } from "./publish.ts";
import { isDisputed } from "./samples.ts";

/** Keep each upkeep decision bounded even when open charges accumulate. */
const TRANSFER_BATCH = 100;

/** A charge with its account and its work verified by the caller. */
export interface ConfirmedCharge {
  readonly provider: string;
  readonly accountId: string;
  readonly chargeId: string;
  readonly revision: number;
  readonly workId: string;
  readonly occurredAtMs: number;
  readonly amountMicros: number;
  /** An ISO 4217 code. Amounts in two currencies are never added. */
  readonly currency: string;
}

/** The evidence names that a trimmed charge leaves behind, one for each day
 * that it is counted on. */
export const CHARGE_SOURCES = { charge: "charge", merged: "charge-merged" };

export const chargeDigest = ({
  workId,
  occurredAtMs,
  amountMicros,
  currency,
}: Pick<
  StoredCharge,
  "workId" | "occurredAtMs" | "amountMicros" | "currency"
>) => digestOf([workId, occurredAtMs, amountMicros, currency]);

/** The charge rule of the delivery measurement design. A higher revision
 * replaces the charge, the same revision with other content leaves it
 * conflicted, and a lower one changes nothing. */
function fold(
  tx: Queries,
  binding: string,
  boundary: string,
  charge: ConfirmedCharge,
) {
  const { provider, accountId, chargeId, revision, workId } = charge;
  tx.run(sql`INSERT INTO charge
      (p,provider,account_id,charge_id,revision,binding,work_id,boundary,occurred_ms,amount_micro,currency)
    VALUES ('work',${provider},${accountId},${chargeId},${revision},${binding},${workId},
      ${boundary},${charge.occurredAtMs},${charge.amountMicros},${charge.currency})
    ON CONFLICT(p,provider,account_id,charge_id) DO UPDATE SET
      conflicted=CASE WHEN excluded.revision>charge.revision AND excluded.binding=charge.binding
          AND excluded.work_id=charge.work_id AND excluded.currency=charge.currency
        THEN 0 ELSE 1 END,
      revision=excluded.revision,amount_micro=excluded.amount_micro,occurred_ms=excluded.occurred_ms
    WHERE excluded.revision>charge.revision OR
      (excluded.revision=charge.revision AND charge.conflicted=0 AND
        (excluded.amount_micro<>charge.amount_micro OR excluded.occurred_ms<>charge.occurred_ms OR
         excluded.binding<>charge.binding OR excluded.work_id<>charge.work_id OR excluded.currency<>charge.currency))`);
}

/** A trimmed charge had this revision too and said something else. */
function conflict(
  tx: Queries,
  { provider, accountId, chargeId }: ConfirmedCharge,
) {
  tx.run(sql`UPDATE charge SET conflicted=1 WHERE p='work' AND provider=${provider}
    AND account_id=${accountId} AND charge_id=${chargeId} AND conflicted=0`);
}

const heldCharge = (tx: Queries, charge: ConfirmedCharge) =>
  readCharges(
    tx,
    sql`provider=${charge.provider} AND account_id=${charge.accountId} AND charge_id=${charge.chargeId}`,
  )[0];

const countedTimes = (charge: StoredCharge | undefined) =>
  [charge?.occurredAtMs, charge?.mergedAtMs].filter((at) => at != null);

/** What is left of this charge when its evidence has been trimmed. */
const trimmedCharge = (tx: Queries, charge: ConfirmedCharge) =>
  Object.values(CHARGE_SOURCES).flatMap((source) =>
    trimmedFacts(tx, {
      partition: "work",
      source,
      eventId: chargeKey(charge),
    }).slice(0, 1),
  );

export function checkCharge(charge: ConfirmedCharge) {
  const { provider, accountId, chargeId, workId } = charge;
  [provider, accountId, chargeId, workId].forEach(identifier);
  safeInteger(charge.revision, "charge revision", 1);
  safeInteger(charge.occurredAtMs, "charge time");
  safeInteger(charge.amountMicros, "charge amount");
}

/** Fold one confirmed charge, and say why if it cannot be counted. */
export function foldCharge(
  tx: Queries,
  charge: ConfirmedCharge,
  nowMs: number,
) {
  const work = first<{ target: string }>(
    tx,
    sql`SELECT target FROM work_order WHERE p='work' AND work_id=${charge.workId}`,
  );
  if (!work) return refuse("not-found");
  // Both moves together stay within one batch, and the second one always has
  // room for the confirmed charge.
  const early = transferMerged(tx, nowMs, charge.workId, TRANSFER_BATCH - 1);
  const before = heldCharge(tx, charge);
  const boundaries = boundaryReader(tx);
  // What a charge tells about is fixed by its first confirmation.
  const bound = boundaries.ofWork(before ?? charge);
  if (isPurged(tx, bound, charge.occurredAtMs))
    return refuse("evidence-purged");
  const trimmed = trimmedCharge(tx, charge);
  const [known] = trimmed;
  if (
    known &&
    (known.revision > charge.revision ||
      (known.revision === charge.revision &&
        known.digest === chargeDigest(charge)))
  )
    return undefined;
  fold(tx, work.target, boundaryKey(bound), charge);
  if (known?.revision === charge.revision) conflict(tx, charge);
  transferMerged(
    tx,
    nowMs,
    charge.workId,
    Math.max(1, TRANSFER_BATCH - 1 - early.moved),
    charge,
  );
  const after = heldCharge(tx, charge);
  if (canonicalJson(after ?? null) === canonicalJson(before ?? null))
    return undefined;
  if (after && !before && !known) {
    chargesAdded(tx, boundaries, "charge", [after], nowMs);
    return undefined;
  }
  evidenceChanged(
    tx,
    "work",
    ["charge", "merged"],
    [
      ...[...countedTimes(before), ...countedTimes(after)].map((atMs) => ({
        atMs,
        boundary: boundaryKey(bound),
      })),
      ...trimmed.map(({ countedAtMs: atMs, boundary }) => ({ atMs, boundary })),
    ],
    nowMs,
  );
  return undefined;
}

/** When a pull landed, also after the evidence of it was trimmed. */
function landedAt(
  tx: Queries,
  { partition, target }: WorkInput,
): number | undefined {
  const [landed] = readEvidence(
    tx,
    sql`o.p=${partition} AND o.source='forge-landed' AND o.binding=${target} AND ${newestSql}
      ORDER BY o.occurred_ms DESC,o.event_id LIMIT 1`,
  );
  if (landed)
    return isDisputed(landed) ? undefined : (landed.occurredAtMs ?? undefined);
  const [row] = tx.all<{ counted_ms: bigint; disputed: bigint }>(
    sql`SELECT counted_ms,disputed FROM trimmed_evidence AS t
      WHERE ${trimmedEventsOf(partition, "forge-landed", target)} AND NOT EXISTS (
        SELECT 1 FROM trimmed_evidence AS n WHERE n.p=t.p AND n.source=t.source
          AND n.event_id=t.event_id AND n.revision>t.revision)
      ORDER BY counted_ms DESC,event_id LIMIT 1`,
  );
  return !row || row.disputed === 1n
    ? undefined
    : storedInteger(row.counted_ms, "landed time");
}

/** Where the Hub keeps a pull that a scope event names. */
function namedPull(tx: Queries, pull: unknown): WorkInput | undefined {
  const { forgeId, repo, prNumber } = fields(pull) ?? {};
  if (typeof repo !== "string" || typeof prNumber !== "number")
    return undefined;
  const target = pullItem(prNumber);
  const row = first<{ p: string }>(
    tx,
    sql`SELECT h.p FROM partition_head AS h JOIN observation AS o
        ON o.p=h.p AND o.source='forge' AND o.event_id=${`trusted:${target}`}
      WHERE h.kind='repo' AND json_extract(o.details,'$.observation.sourceInstanceId')=${forgeId}
        AND lower(json_extract(o.details,'$.observation.repo'))=${repo.toLowerCase()} LIMIT 1`,
  );
  return row && { partition: row.p, target };
}

const newestScope = (tx: Queries, { partition, target }: WorkInput) =>
  readEvidence(
    tx,
    sql`o.p=${partition} AND o.source='tracker-history' AND o.binding=${target} AND ${newestSql}
      AND json_extract(o.details,'$.event.eventKind')='scope' ORDER BY o.occurred_ms DESC,o.event_id DESC LIMIT 1`,
  )[0];

/** The pulls that finish an issue: those its newest scope requires. One unknown
 * pull stands for all of them when no complete history named them. */
function requiredPulls(
  tx: Queries,
  input: WorkInput,
): readonly (WorkInput | undefined)[] {
  const scope: Evidence | undefined = newestScope(tx, input);
  const pulls =
    scope?.coverage === "complete"
      ? fields(scope.details.event)?.requiredPulls
      : undefined;
  return Array.isArray(pulls)
    ? pulls.map((pull) => namedPull(tx, pull))
    : [undefined];
}

const isPull = ({ partition, target }: WorkInput) => {
  const item = parseStoredJson(target);
  return (
    partition.startsWith("repo:") && Array.isArray(item) && item[0] === "pull"
  );
};

/** When the work behind a charge merged: the last of its pulls, once every one
 * of them is known to have landed. */
function mergedAt(tx: Queries, workId: string): number | undefined {
  const inputs = workInputs(tx, workId);
  const direct = inputs.filter(isPull);
  const pulls =
    direct.length > 0
      ? direct
      : inputs
          .filter(({ partition }) => partition.startsWith("tracker:"))
          .flatMap((input) => requiredPulls(tx, input));
  const times = pulls.map((pull) => pull && landedAt(tx, pull));
  return times.length > 0 && times.every((time) => time !== undefined)
    ? Math.max(...times)
    : undefined;
}

/** Move up to `limit` charges of merged work to the period of its merge, the
 * one charge named first. A charge that has moved stays where it is, whatever
 * is reported about the merge later. Says how many moved and whether more of
 * this work wait. */
function transferMerged(
  tx: Queries,
  nowMs: number,
  workId: string,
  limit = TRANSFER_BATCH,
  named?: ConfirmedCharge,
): { readonly moved: number; readonly more: boolean } {
  const at = mergedAt(tx, workId);
  if (at === undefined || limit <= 0) return { moved: 0, more: false };
  const pending = sql`work_id=${workId} AND merge_ms IS NULL`;
  const one = named
    ? readCharges(
        tx,
        sql`${pending} AND provider=${named.provider} AND account_id=${named.accountId}
          AND charge_id=${named.chargeId}`,
      )
    : [];
  const others = readCharges(
    tx,
    sql`${pending} ORDER BY rowid LIMIT ${limit + 1}`,
  )
    .filter(
      (charge) => !one.some((each) => chargeKey(each) === chargeKey(charge)),
    )
    .slice(0, limit - one.length);
  const moving = [...one, ...others];
  if (moving.length === 0) return { moved: 0, more: false };
  for (const { provider, accountId, chargeId } of moving)
    tx.run(sql`UPDATE charge SET merge_ms=${at} WHERE p='work' AND provider=${provider}
      AND account_id=${accountId} AND charge_id=${chargeId} AND merge_ms IS NULL`);
  const more = !!first(
    tx,
    sql`SELECT 1 FROM charge WHERE p='work' AND ${pending} LIMIT 1`,
  );
  const moved = moving.map((charge) => ({ ...charge, mergedAtMs: at }));
  chargesAdded(tx, boundaryReader(tx), "merged", moved, nowMs);
  return { moved: moving.length, more };
}

/** Continue past work that has not merged yet. One decision moves at most
 * one batch of charges, and work with more of them is taken up again next.
 * This cursor only orders checks. Charge transfers themselves are durable and
 * idempotent. */
export function chargeUpkeep() {
  let after: string | null = null;
  return (tx: Queries, partition: string, nowMs: number) => {
    if (partition !== "work") return false;
    const later =
      after === null ? sql`work_id IS NOT NULL` : sql`work_id>${after}`;
    const open = tx.all<{ work_id: string }>(sql`
      SELECT DISTINCT work_id FROM charge WHERE p='work' AND merge_ms IS NULL
        AND ${later} ORDER BY work_id LIMIT ${TRANSFER_BATCH}`);
    let left = TRANSFER_BATCH;
    let done = after;
    let more = open.length === TRANSFER_BATCH;
    for (const { work_id } of open) {
      const step = transferMerged(tx, nowMs, work_id, left);
      left -= step.moved;
      if (step.more) {
        more = true;
        break;
      }
      done = work_id;
      if (left === 0) {
        more = true;
        break;
      }
    }
    after = more ? done : null;
    return more;
  };
}
