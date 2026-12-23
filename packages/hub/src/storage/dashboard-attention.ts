import { sql } from "drizzle-orm/sql";
import { first, type Queries, storedInteger } from "./connection.ts";
import { controlInForce } from "./controls-in-force.ts";
import { repoHoldLabels } from "./repo-hold-labels.ts";
import { isOpen, within, workFromRefs } from "./work-groups.ts";
import { sourceItemOf, workIdOf } from "./work-id.ts";

/** Candidates beyond the Inbox's cards. Follow the sparse control, attempt,
 * and label records before looking up source items in the viewer's grant. */
export function dashboardAttentionWorkIds(
  db: Queries,
  repositoryIds: readonly string[],
  nowMs: number,
) {
  const controls = db.all<{ target: string }>(sql`
    SELECT DISTINCT target FROM control_request
    WHERE p='work' AND ${controlInForce(nowMs)}
  `);
  const ids = db.all<{ work_id: string }>(sql`
    SELECT o.work_id FROM work_order AS o
    WHERE o.p='work' AND (
      json_extract(o.eligibility,'$.baseRefusal') IS NOT NULL
      OR json_extract(o.eligibility,'$.dispatchBaseRefusal') IS NOT NULL
      OR (o.next_due IS NULL AND (SELECT a.terminal FROM attempt AS a
        WHERE a.p=o.p AND a.work_id=o.work_id ORDER BY a.attempt_no DESC LIMIT 1)='failed')
    )
    UNION SELECT o.work_id FROM json_each(${JSON.stringify(controls.map(({ target }) => target))}) AS t
      CROSS JOIN work_order AS o ON o.p='work' AND o.target=t.value
  `);
  const refs = [
    ...ids.flatMap(({ work_id }) => sourceItemOf(work_id) ?? []),
    ...controls.flatMap(({ target }) => sourceItemOf(target) ?? []),
  ];
  const targetRefs = JSON.stringify(controls.map(({ target }) => target));
  const canWait = sql`(${isOpen} OR (i.source_kind='pull' AND i.source_state='merged'))`;
  const held = db.all<{ partition: string; item: string }>(sql`
    SELECT i.p AS partition,i.item FROM ${workFromRefs(refs)}
    WHERE ${within(repositoryIds)} AND ${canWait}
    UNION SELECT i.p,i.item FROM json_each(${targetRefs}) AS t
      CROSS JOIN source_item AS i
        ON i.p=json_extract(CASE WHEN json_valid(t.value) THEN t.value END,'$[0]')
        AND i.item=json_extract(CASE WHEN json_valid(t.value) THEN t.value END,'$[1]')
    WHERE ${within(repositoryIds)} AND ${canWait}
  `);
  const byRepo = JSON.stringify(
    repositoryIds.map((id) => [id, repoHoldLabels(db, id) ?? []]),
  );
  const labels = db.all<{ partition: string; item: string }>(sql`
    SELECT i.p AS partition,i.item FROM json_each(${byRepo}) AS r
      CROSS JOIN json_each(r.value,'$[1]') AS label
      CROSS JOIN item_facet AS f ON f.facet='issue-label' AND f.value_text=label.value
      CROSS JOIN source_item AS i ON i.p=f.p AND i.item=f.item AND i.repo=json_extract(r.value,'$[0]')
    WHERE ${isOpen}
    UNION SELECT i.p,i.item FROM json_each(${byRepo}) AS r
      CROSS JOIN source_item AS i ON i.repo=json_extract(r.value,'$[0]') AND i.source_kind='pull'
      CROSS JOIN item_facet AS f ON f.p=i.p AND f.item=i.item AND f.facet='pull-label'
      CROSS JOIN json_each(r.value,'$[1]') AS label ON label.value=f.value_text
    WHERE ${isOpen}
  `);
  return {
    records: held.flatMap((ref) => workIdOf(ref) ?? []),
    labelled: new Set(labels.flatMap((ref) => workIdOf(ref) ?? [])),
  };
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
      UNION ALL SELECT min(expires_ms) FROM offer WHERE p='work' AND status='pending' AND expires_ms>${nowMs}
      UNION ALL SELECT min(readiness_expires) FROM source_item WHERE p>='repo:' AND p<'repo;' AND readiness_expires>${nowMs}
      UNION ALL SELECT min(${holdUntil}) FROM control_request WHERE p='work' AND action='hold'
        AND disposition IS NULL AND ${holdUntil}>${nowMs}
      UNION ALL SELECT min(${wishUntil}) FROM merge_wish WHERE p='work'
        AND json_extract(body,'$.wish.stage') IN ('waiting','checking','sending') AND ${wishUntil}>${nowMs}
    )
  `,
  );
  return row?.at == null
    ? Number.POSITIVE_INFINITY
    : storedInteger(row.at, "dashboard deadline");
}
