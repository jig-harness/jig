import { DEFAULT_HOLD_LABELS } from "@jig/protocol/hold-labels";
import { sql } from "drizzle-orm/sql";
import { followupWaitDeadlinesAfter } from "./followup-waits.ts";
import { first, type Queries, storedInteger } from "./connection.ts";
import { controlInForce } from "./controls-in-force.ts";
import { waitingDispatch } from "./offers.ts";
import type { SourceItemRef } from "./source-model.ts";
import { managedPullRoster } from "./followup.ts";
import { managedPullsOf, openedPullEffect } from "./publication.ts";
import { settlementOf } from "./pull-settlement.ts";
import { readinessDeadlinesAfter } from "./readiness-attempt.ts";
import { repairWaitDeadlinesAfter } from "./round-waits.ts";
import { parseStoredJson } from "./records.ts";
import {
  repoHoldLabels,
  sourceIneligibleDeadlinesAfter,
} from "./repo-hold-labels.ts";
import { workFromRefs } from "./work-groups.ts";
import { type WorkRepository, within } from "./work-repositories.ts";
import { sourceItemOf, workIdOf } from "./work-id.ts";

/** These are proofs of rest. Everything else, including a new stored value,
 * stays visible. Ended historical attempts and offers do not keep a row. */
function unfinishedRecords(nowMs: number) {
  return sql`
    SELECT work_id AS target FROM work_order AS o WHERE p='work' AND (
      EXISTS (SELECT 1 FROM json_each(o.eligibility)
        WHERE key NOT IN ('pickupPosition','offerId')
          AND NOT (key IN ('baseRefusal','dispatchBaseRefusal') AND value IS ''))
      OR coalesce((SELECT a.terminal NOT IN
        ('completed','published','released:completed','released:superseded','released:stopped')
        FROM attempt AS a WHERE a.p=o.p AND a.work_id=o.work_id
        ORDER BY a.attempt_no DESC LIMIT 1),0)
      OR (o.remaining=0 AND o.work_id LIKE 'issue:%' AND NOT EXISTS
        (SELECT 1 FROM attempt AS a WHERE a.p=o.p AND a.work_id=o.work_id
          AND a.terminal IN ('completed','published','released:completed')))
    )
    UNION SELECT work_id FROM attempt WHERE p='work' AND terminal IS NULL
    UNION SELECT work_id FROM offer WHERE p='work' AND status NOT IN
      ('claimed','invalidated','declined') AND (status<>'pending' OR expires_ms>${nowMs})
    UNION SELECT o.work_id FROM offer AS o JOIN work_order AS w
      ON w.p=o.p AND w.work_id=o.work_id WHERE o.p='work' AND ${waitingDispatch}
    UNION SELECT work_id FROM effect WHERE p='work' AND status NOT IN
      ('abandoned','settled','confirmed-applied','confirmed-absent','operator-resolved')
      AND (status<>'reserved' OR expires_ms>${nowMs})
    UNION SELECT pull_id FROM merge_wish WHERE p='work'
      AND json_extract(body,'$.wish.stage') IS NOT 'merged'
      AND json_extract(body,'$.wish.stage') IS NOT 'ended'
      AND NOT (json_extract(body,'$.wish.stage') IS 'needs-person'
        AND json_extract(body,'$.send.acknowledged') IS NOT NULL)
    UNION SELECT target FROM control_request WHERE p='work' AND (
      ${controlInForce(nowMs)}
      OR disposition NOT IN ('applied','superseded','rejected','expired')
      OR (action NOT IN ('hold','stop','release','retry') AND disposition IS NULL)
    )
  `;
}

function recordSubjects(
  db: Queries,
  repositoryIds: readonly WorkRepository[],
  nowMs: number,
) {
  const subjects = db.all<{ target: string }>(sql`
    WITH targets AS (${unfinishedRecords(nowMs)})
    SELECT target FROM targets
    UNION SELECT o.work_id FROM targets AS t
      CROSS JOIN work_order AS o ON o.p='work' AND o.target=t.target
  `);
  const refs = subjects.flatMap(({ target }) => {
    const ref = sourceItemOf(target) ?? sourceRef(target);
    return ref ? [ref] : [];
  });
  return db.all<SourceItemRef>(sql`
    SELECT i.p AS partition,i.item FROM ${workFromRefs(refs)}
    WHERE ${within(repositoryIds)}
  `);
}

function sourceRef(target: string): SourceItemRef | undefined {
  // Controls may name the serialized source target rather than its work ID.
  if (!target.startsWith("[")) return undefined;
  const parts = parseStoredJson(target);
  if (!Array.isArray(parts) || parts.length !== 2) return undefined;
  const [partition, item] = parts;
  return typeof partition === "string" && typeof item === "string"
    ? { partition, item }
    : undefined;
}

function labelSubjects(db: Queries, repositoryIds: readonly WorkRepository[]) {
  const uniqueIds = [
    ...new Set(
      repositoryIds.map((binding) =>
        typeof binding === "string" ? binding : binding.repositoryId,
      ),
    ),
  ];
  const byRepo = JSON.stringify(
    uniqueIds.map((id) => [id, repoHoldLabels(db, id) ?? DEFAULT_HOLD_LABELS]),
  );
  return db.all<SourceItemRef>(sql`
    SELECT i.p AS partition,i.item FROM json_each(${byRepo}) AS r
      CROSS JOIN json_each(r.value,'$[1]') AS label
      CROSS JOIN item_facet AS f ON f.facet='issue-label' AND f.value_text=label.value
      CROSS JOIN source_item AS i ON i.p=f.p AND i.item=f.item AND i.repo=json_extract(r.value,'$[0]')
      WHERE ${within(repositoryIds)}
    UNION SELECT i.p,i.item FROM json_each(${byRepo}) AS r
      CROSS JOIN partition_head AS h ON h.p>='repo:' AND h.p<'repo;'
        AND json_extract(substr(h.p,6),'$[1]')=json_extract(r.value,'$[0]')
      CROSS JOIN json_each(r.value,'$[1]') AS label
      CROSS JOIN item_facet AS f ON f.p=h.p AND f.facet='pull-label' AND f.value_text=label.value
      CROSS JOIN source_item AS i ON i.p=f.p AND i.item=f.item AND i.repo=json_extract(r.value,'$[0]')
      WHERE ${within(repositoryIds)}
  `);
}

/** The open issues whose newest pull request of an attempt was merged. A person
 * decides on the rest, so they stay after the follow-up is done. */
function restSubjects(db: Queries, repositoryIds: readonly WorkRepository[]) {
  const open = db
    .all<SourceItemRef>(sql`
      SELECT DISTINCT i.p AS partition,i.item FROM effect AS e
        JOIN work_order AS o ON o.p=e.p AND o.work_id=e.work_id
        JOIN source_item AS i ON i.p=json_extract(o.target,'$[0]')
          AND i.item=json_extract(o.target,'$[1]')
      WHERE ${openedPullEffect} AND e.work_id LIKE 'issue:%'
        AND i.source_kind='issue' AND i.closed_ms IS NULL
        AND i.source_state IS NOT 'closed'
        AND (i.workflow IS NULL OR i.workflow NOT IN ('done','cancelled'))
        AND ${within(repositoryIds)}`)
    .flatMap((ref) => workIdOf(ref) ?? []);
  return [...managedPullsOf(db, open)].flatMap(([issue, pulls]) => {
    const pull = sourceItemOf(pulls.at(-1)?.pullId ?? "");
    return pull && settlementOf(db, pull)?.outcome === "merged" ? [issue] : [];
  });
}

/** The roster omits a subject only in the absence of unfinished work. Read
 * the sparse authority records first, then resolve only authorized subjects. */
export function dashboardUnfinishedWork(
  db: Queries,
  repositoryIds: readonly WorkRepository[],
  nowMs: number,
  previousManagedPulls?: ReturnType<typeof managedPullRoster>,
) {
  const managedPulls =
    previousManagedPulls ?? managedPullRoster(db, repositoryIds, nowMs);
  const members = new Set([
    ...managedPulls.members,
    ...recordSubjects(db, repositoryIds, nowMs).flatMap(
      (ref) => workIdOf(ref) ?? [],
    ),
    ...labelSubjects(db, repositoryIds).flatMap((ref) => workIdOf(ref) ?? []),
    ...restSubjects(db, repositoryIds),
  ]);
  return { members, managedPulls };
}

/** At these boundaries, the same committed position can have another roster.
 * Use strictly later deadlines so the first read at a deadline sees its end. */
export function dashboardDeadline(db: Queries, nowMs: number): number {
  const holdUntil = sql`CAST(json_extract(arguments,'$.args.holdUntilAtMs') AS INTEGER)`;
  const wishUntil = sql`CAST(json_extract(body,'$.wish.endsAtMs') AS INTEGER)`;
  const row = first<{ at: bigint | null }>(
    db,
    sql`
    SELECT min(at) AS at FROM (
      SELECT min(expires_ms) AS at FROM attempt WHERE p='work' AND terminal IS NULL AND expires_ms>${nowMs}
      UNION ALL SELECT min(expires_ms) FROM effect WHERE p='work' AND status='reserved' AND expires_ms>${nowMs}
      UNION ALL SELECT min(expires_ms) FROM offer WHERE p='work' AND status='pending' AND expires_ms>${nowMs}
      UNION ALL SELECT min(readiness_expires) FROM source_item WHERE p>='repo:' AND p<'repo;' AND readiness_expires>${nowMs}
      UNION ALL SELECT min(${holdUntil}) FROM control_request WHERE p='work' AND action='hold'
        AND disposition IS NULL AND ${holdUntil}>${nowMs}
      UNION ALL SELECT min(at) FROM (${sourceIneligibleDeadlinesAfter(nowMs)})
      UNION ALL SELECT min(at) FROM (${followupWaitDeadlinesAfter(nowMs)})
      UNION ALL SELECT min(at) FROM (${readinessDeadlinesAfter(nowMs)})
      UNION ALL SELECT min(at) FROM (${repairWaitDeadlinesAfter(nowMs)})
      UNION ALL SELECT min(${wishUntil}) FROM merge_wish WHERE p='work'
        AND json_extract(body,'$.wish.stage') IN ('waiting','checking','sending') AND ${wishUntil}>${nowMs}
    )
  `,
  );
  return row?.at == null
    ? Number.POSITIVE_INFINITY
    : storedInteger(row.at, "dashboard deadline");
}
