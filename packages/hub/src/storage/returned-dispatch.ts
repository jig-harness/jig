// Scope: the issue that a person dispatched and whose try came back. It is up
// for pickup again without the pickup label, until an attempt spends its try or
// somebody closes the issue.
import { issueSourceKind } from "@jig/protocol/source-kind";
import { type SQL, sql } from "drizzle-orm/sql";
import { first, type Queries, storedInteger } from "./connection.ts";
import { LAPSED } from "./lapse.ts";
import { ASKED } from "./question-record.ts";
import type { SourceItemRef, SourceItemView } from "./source-model.ts";
import {
  type ClaimedField,
  type ClaimedTrackerFields,
  closedSinceDispatch,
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
    AND json_type(o.payload,'$.automatic') IS NULL
    AND json_type(o.payload,'$.round') IS NULL
    AND json_type(o.payload,'$.followup') IS NULL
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

/** Whether every read since this write shows what it wrote. */
const unchangedSince = (
  db: Queries,
  { partition, item }: SourceItemRef,
  field: "state" | "assigneeId",
  { value, revision }: { readonly value: string; readonly revision: number },
) => {
  const path = sql.raw(`'$.observation.${field}'`);
  return !first(
    db,
    sql`SELECT 1 FROM observation WHERE p=${partition} AND source='tracker'
      AND binding=${item} AND revision>${revision}
      AND substr(event_id,1,10)<>'connector:'
      AND json_type(details,${path}) IS NOT NULL
      AND json_extract(details,${path}) IS NOT ${value} LIMIT 1`,
  );
};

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
  const claims = attempts.flatMap(({ attempt_no }) => {
    const attempt = storedInteger(attempt_no, "effect.attempt_no", 1);
    return appliedClaimFields(db, workId, attempt) ?? [];
  });
  const isJira = issueSourceKind(workId) === "jira";
  const isOwn = (
    field: "state" | "assigneeId",
    written: (one: ClaimedTrackerFields) => ClaimedField | undefined,
  ) => {
    const claim = claims.map(written).find((one) => one);
    return (
      claim !== undefined &&
      // Jira may date a write later than the read that shows it. Such a read
      // counts as older, as it does while the attempt runs.
      (!isJira || (item.families[field]?.revision ?? 0) >= claim.revision) &&
      item[field] === claim.value &&
      unchangedSince(db, item, field, claim)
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
