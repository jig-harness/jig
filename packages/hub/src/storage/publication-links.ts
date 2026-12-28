import { sql } from "drizzle-orm/sql";
import { jsonIn } from "./connection.ts";
import {
  type AgentRun,
  agentRunFields,
  agentRunFrom,
  openingsFor,
  opensPullInRepo,
  publicationBranch,
} from "./publication.ts";
import { parseStoredJson } from "./records.ts";
import type { SourceItemRef } from "./source-model.ts";
import { sourceItemOf, workIdOf } from "./work-id.ts";
import type { WorkReadRows } from "./work-read-rows.ts";

type Link = {
  readonly peer: SourceItemRef;
  readonly pullId: string;
  readonly repoId: string;
  readonly hostId?: string;
  readonly agentRun?: AgentRun;
};

interface LinkRow {
  readonly requested_id: string;
  /** NULL for a damaged takeover. */
  readonly work_id: string | null;
  readonly pull_id: string | null;
  readonly number: string | null;
  readonly repo: string | null;
  readonly host_id: string | null;
  readonly branch_target: string | null;
  readonly taken_p: string | null;
  readonly taken_item: string | null;
  readonly started: bigint | null;
  readonly ended: bigint | null;
  readonly model: string | null;
}

function pullIdOf(row: LinkRow): string | undefined {
  if (row.pull_id !== null) return row.pull_id;
  if (row.taken_p !== null && row.taken_item !== null)
    return workIdOf({ partition: row.taken_p, item: row.taken_item });
  if (!row.number || !/^[1-9]\d{0,14}$/.test(row.number)) return undefined;
  const [, source, scope] = (row.work_id ?? "").split(":");
  const branch = row.branch_target
    ? (parseStoredJson(row.branch_target) as readonly unknown[])
    : undefined;
  const forge = typeof branch?.[0] === "string" ? branch[0] : source;
  const repository = typeof branch?.[1] === "string" ? branch[1] : scope;
  return `pull:${forge}:${repository}:${row.number}`;
}

/** Managed edges in the same order as the single-item read. Match incoming
 * publication against the requested pull's forge and repository as well as
 * its number. The same number may exist in several repositories. */
export type PublicationLinks = ReadonlyMap<string, readonly Link[]>;

/** The takeovers of the requested issues are sought by binding in each
 * repository. Without statistics SQLite may instead build a temporary index
 * over all records, reading every one of them, so the index is named. In a list, a damaged
 * launch gives no times, and a damaged opening or takeover no link: the row of
 * its own item says that it is damaged. */
export function* publicationLinks(
  readRows: WorkReadRows,
  workIds: readonly string[],
  lists: boolean,
): Generator<void, PublicationLinks> {
  const { number, effect } = openingsFor(lists);
  const body = jsonIn(lists, sql`e.body`);
  const launchEvidence = jsonIn(lists, sql`evidence`);
  const requested = workIds.map((id) => [id, ...id.split(":")]);
  const rows = readRows<LinkRow>(sql`WITH requested AS MATERIALIZED (
      SELECT json_extract(value,'$[0]') AS id,json_extract(value,'$[1]') AS kind,
        json_extract(value,'$[2]') AS forge,json_extract(value,'$[3]') AS repo,
        json_extract(value,'$[4]') AS number FROM json_each(${JSON.stringify(requested)})
    ), requested_pulls AS MATERIALIZED (
      SELECT *, 'repo:' || json_array(forge,repo) AS partition_key,
        json_array('pull',CAST(number AS INTEGER)) AS item_key
      FROM requested WHERE kind='pull'
    ), taken_rows AS (
      SELECT r.id AS requested_id,e.p,e.entity,e.family,e.revision,e.body
      FROM requested_pulls AS r CROSS JOIN event_record AS e
        ON e.p=r.partition_key AND e.family='pull-takeover' AND e.entity=r.item_key
      UNION ALL
      SELECT r.id,e.p,e.entity,e.family,e.revision,e.body
      FROM requested AS r CROSS JOIN partition_head AS h
        CROSS JOIN event_record AS e INDEXED BY by_binding
          ON e.p=h.p AND e.family='pull-takeover' AND e.binding=r.id
      WHERE r.kind='issue' AND h.p>='repo:' AND h.p<'repo;'
    ), taken AS (
      SELECT e.requested_id,e.p,e.entity,json_extract(${body},'$.issue') AS issue,
        json_extract(${body},'$.repo') AS repo
      FROM taken_rows AS e
      WHERE e.revision=(SELECT MAX(n.revision) FROM event_record AS n
        WHERE n.p=e.p AND n.family=e.family AND n.entity=e.entity)
    ), proven AS MATERIALIZED (
      SELECT e.rowid AS effect_row,e.work_id,e.p,e.attempt_no,${number} AS number
      FROM effect AS e WHERE ${effect}
    ), matching AS (
      SELECT e.work_id AS id,'issue' AS kind,e.effect_row
      FROM proven AS e WHERE e.work_id IN (SELECT id FROM requested WHERE kind='issue')
      UNION ALL
      SELECT pull.id,pull.kind,e.effect_row
      FROM proven AS e JOIN requested_pulls AS pull ON pull.number=e.number
      WHERE ${opensPullInRepo(sql`pull.forge`, sql`pull.repo`)}
    ), opened AS (
      SELECT r.id AS requested_id,e.work_id,e.attempt_no,
        CASE WHEN r.kind='pull' THEN r.id END AS pull_id,${number} AS number,
        json_extract(e.target_body,'$.repo') AS repo,a.host_id,
        CASE WHEN r.kind<>'pull' THEN ${publicationBranch} END AS branch_target,
        (SELECT rowid FROM effect WHERE p=e.p AND work_id=e.work_id AND attempt_no=e.attempt_no
          AND effect_kind='launch' ${lists ? sql`AND json_valid(target_body)` : sql``}
          AND json_extract(${launchEvidence},'$.startedAtMs') IS NOT NULL
          ORDER BY json_extract(evidence,'$.startedAtMs') DESC,consumed_ms DESC,reservation DESC LIMIT 1) AS launch
      FROM matching AS r JOIN effect AS e ON e.rowid=r.effect_row JOIN attempt AS a
        ON a.p=e.p AND a.work_id=e.work_id AND a.attempt_no=e.attempt_no
    )
    SELECT requested_id,opened.work_id AS work_id,pull_id,number,repo,host_id,branch_target,
      NULL AS taken_p,NULL AS taken_item,NULL AS taken_number,${agentRunFields},0 AS taken_order,opened.attempt_no AS attempt_no
    FROM opened LEFT JOIN effect ON effect.rowid=opened.launch
    UNION ALL
    SELECT t.requested_id,t.issue,NULL,NULL,t.repo,NULL,NULL,t.p,t.entity,
      CAST(json_extract(t.entity,'$[1]') AS INTEGER),NULL,NULL,NULL,1,0
    FROM taken AS t
    ORDER BY taken_order,taken_p,taken_number,taken_item,work_id,attempt_no`);
  const byWork = new Map<string, Link[]>();
  for (const row of rows) {
    yield;
    const pullId = pullIdOf(row);
    if (!pullId || !row.repo || row.work_id === null || !sourceItemOf(pullId))
      continue;
    const peer = sourceItemOf(
      pullId === row.requested_id ? row.work_id : pullId,
    );
    if (!peer) continue;
    const linked = byWork.get(row.requested_id) ?? [];
    const agentRun = agentRunFrom(row);
    linked.push({
      peer,
      pullId,
      repoId: row.repo,
      ...(row.host_id === null ? {} : { hostId: row.host_id }),
      ...(agentRun ? { agentRun } : {}),
    });
    byWork.set(row.requested_id, linked);
  }
  return byWork;
}
