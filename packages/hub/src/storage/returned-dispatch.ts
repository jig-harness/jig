// Scope: the issue that a person dispatched and whose try came back. It is up
// for pickup again without the pickup label, until an attempt spends its try or
// somebody closes the issue.
import { issueSourceKind } from "@jig/protocol/source-kind";
import { type SQL, sql } from "drizzle-orm/sql";
import { first, type Queries, storedInteger } from "./connection.ts";
import { LAPSED } from "./lapse.ts";
import { ASKED } from "./question-record.ts";
import { offerPayloadOf } from "./records.ts";
import type { SourceItemRef, SourceItemView } from "./source-model.ts";
import {
  type ClaimedField,
  type ClaimedTrackerFields,
  closedSinceDispatch,
  observed,
  trackerFacts,
} from "./source.ts";
import { appliedClaimFields, decodeOffer } from "./work.ts";

/** The ends that can give the try of an issue back. The stored budget says
 * whether one did. */
const RETURNING_ENDS = JSON.stringify([
  LAPSED,
  ...[
    "host-shutdown",
    "tracker-rate-limited",
    "source-ineligible",
    "runner-budget-exhausted",
    "runner-tool-unavailable",
  ].map((reason) => `released:${reason}`),
]);

/** Attempts of a dispatch, with every later one started by the Hub itself after
 * a try came back. A question of a later one gave its try back too, and its hold
 * keeps the issue until a person answers. The dispatch's own question is
 * `askedDispatch`. A try that a person granted needs a dispatch of its own, and
 * so does every try after it. */
const returned = (workId: SQL) => sql`FROM work_order AS b
  JOIN attempt AS d ON d.p=b.p AND d.work_id=b.work_id
  JOIN attempt_recovery AS r ON r.p=d.p AND r.work_id=d.work_id
    AND r.attempt_no=d.attempt_no
  JOIN offer AS o ON o.p=r.p AND o.offer_id=r.offer_id
  WHERE b.p='work' AND b.work_id=${workId} AND b.remaining>=1
    AND o.status='claimed'
    AND json_type(${offerPayloadOf(workId)},'$.automatic') IS NULL
    AND json_type(${offerPayloadOf(workId)},'$.round') IS NULL
    AND json_type(${offerPayloadOf(workId)},'$.followup') IS NULL
    AND NOT EXISTS (SELECT 1 FROM attempt AS a
      WHERE a.p=d.p AND a.work_id=d.work_id AND a.attempt_no>=d.attempt_no
        AND (a.terminal IS NULL OR a.terminal NOT IN
          (SELECT value FROM json_each(${RETURNING_ENDS})))
        AND (a.terminal IS NOT ${ASKED} OR a.attempt_no=d.attempt_no))
    AND NOT EXISTS (SELECT 1 FROM control_request AS c
      WHERE c.p=b.p AND c.target=b.work_id AND c.action='retry'
        AND json_extract(c.arguments,'$.attempt')>=d.attempt_no)`;

/** Whether a try of a dispatch came back, without a look at a later close. */
export const dispatchReturned = (workId: SQL) =>
  sql`EXISTS (SELECT 1 ${returned(workId)})`;

/** Work that is no source item has a target of another form. */
const targetPart = (index: 0 | 1) =>
  sql.raw(
    `CASE WHEN json_valid(w.target) THEN json_extract(w.target,'$[${index}]') END`,
  );

/** The issues of one source whose dispatched try came back. */
export const returnedIssues = (
  partition: string,
) => sql`SELECT i.p,i.item FROM work_order AS w
  CROSS JOIN source_item AS i ON i.p=${targetPart(0)}
    AND i.item=${targetPart(1)}
  WHERE w.p='work' AND w.remaining>=1 AND i.p=${partition}
    AND EXISTS (SELECT 1 ${returned(sql`w.work_id`)})`;

/** The first attempt of the dispatch whose try came back. Closing the issue
 * ended the dispatch, also when somebody reopened it. */
export function returnedDispatch(
  db: Queries,
  workId: string,
): number | undefined {
  const row = first<{ attempt_no: bigint; payload: string }>(
    db,
    sql`SELECT d.attempt_no,o.payload ${returned(sql`${workId}`)}
      ORDER BY d.attempt_no DESC LIMIT 1`,
  );
  return row &&
    !decodeOffer(row.payload).inputs.some((input) =>
      closedSinceDispatch(db, input),
    )
    ? storedInteger(row.attempt_no, "attempt.attempt_no", 1)
    : undefined;
}

/** Whether every read after this revision, and up to `until`, shows one of these
 * values. */
const showsOnly = (
  db: Queries,
  { partition, item }: SourceItemRef,
  field: "state" | "assigneeId",
  values: readonly unknown[],
  after: number,
  until = Number.MAX_SAFE_INTEGER,
) => {
  const path = sql.raw(`'$.observation.${field}'`);
  return !first(
    db,
    sql`SELECT 1 FROM observation WHERE p=${partition} AND source='tracker'
      AND binding=${item} AND revision>${after} AND revision<=${until}
      AND substr(event_id,1,10)<>'connector:'
      AND json_type(details,${path}) IS NOT NULL
      AND ${sql.join(
        values.map((one) => sql`json_extract(details,${path}) IS NOT ${one}`),
        sql` AND `,
      )} LIMIT 1`,
  );
};

interface AttemptClaim {
  readonly attempt: number;
  readonly fields: ClaimedTrackerFields;
}

/** Whether Jira's times leave this field to the attempt that wrote it. Jira may
 * date the write later than the read that shows it, and such a read counts as
 * older, as it does while the attempt runs. Jira may also date a person's later
 * change before the write. So every read between the admission and the write may
 * show only what the issue had at the admission, or what the attempt wrote. */
function ownInJiraTime(
  db: Queries,
  workId: string,
  item: SourceItemView,
  field: "state" | "assigneeId",
  { value, revision }: ClaimedField,
  { attempt, fields }: AttemptClaim,
): boolean {
  if ((item.families[field]?.revision ?? 0) < revision) return false;
  const offer = first<{ payload: string }>(
    db,
    sql`SELECT o.payload FROM attempt_recovery AS r
    JOIN offer AS o ON o.p=r.p AND o.offer_id=r.offer_id
    WHERE r.p='work' AND r.work_id=${workId} AND r.attempt_no=${attempt}`,
  );
  const { partition, item: target } = item;
  const read =
    offer &&
    decodeOffer(offer.payload).inputs.find(
      (one) => one.partition === partition && one.target === target,
    );
  const admitted = read && trackerFacts(db, partition, target, read.watermark);
  if (!admitted) return false;
  const before = observed(admitted.facts)?.[field] ?? null;
  // The status that the claim wrote stands between the two moves.
  const claimed =
    (field === "state" ? fields.stateMoved : undefined) ??
    ({ value, revision } satisfies ClaimedField);
  const own = [value, claimed.value];
  return (
    showsOnly(
      db,
      item,
      field,
      [before, ...own],
      admitted.revision,
      claimed.revision,
    ) && showsOnly(db, item, field, own, claimed.revision, revision)
  );
}

/** Whether the issue looks taken only because an attempt of this dispatch
 * claimed it and its host could not take the claim back. Nobody else holds it,
 * and the next claim finds its own values there. */
export function ownClaimStands(
  db: Queries,
  workId: string,
  item: SourceItemView,
): boolean {
  const since = returnedDispatch(db, workId);
  if (since === undefined) return false;
  const attempts = db.all<{ attempt_no: bigint }>(
    sql`SELECT DISTINCT attempt_no FROM effect WHERE p='work' AND work_id=${workId}
      AND attempt_no>=${since} AND effect_kind='tracker.write' ORDER BY attempt_no DESC`,
  );
  const claims = attempts.flatMap(({ attempt_no }): AttemptClaim[] => {
    const attempt = storedInteger(attempt_no, "effect.attempt_no", 1);
    const fields = appliedClaimFields(db, workId, attempt);
    return fields ? [{ attempt, fields }] : [];
  });
  const isJira = issueSourceKind(workId) === "jira";
  const isOwn = (
    field: "state" | "assigneeId",
    written: (one: ClaimedTrackerFields) => ClaimedField | undefined,
  ) => {
    const by = claims.find(({ fields }) => written(fields));
    const claim = by && written(by.fields);
    return (
      by !== undefined &&
      claim !== undefined &&
      (!isJira || ownInJiraTime(db, workId, item, field, claim, by)) &&
      item[field] === claim.value &&
      showsOnly(db, item, field, [claim.value], claim.revision)
    );
  };
  const { workflow, assignee, assigneeId, presence } = item;
  const inQueue = workflow === "queued" || workflow === "backlogged";
  const isFree =
    assignee === null && assigneeId === null && presence.assignee === "null";
  return (
    (inQueue ||
      (workflow === "in-progress" &&
        isOwn("state", (one) => one.movedAgain ?? one.stateMoved))) &&
    (isFree || isOwn("assigneeId", (one) => one.assignedTo))
  );
}
