// The Work choices keep one classification for counts, search and pagination.
import type { WorkListFilter, WorkListReply } from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import { type Queries, first } from "./connection.ts";
import { linkedWork } from "./linked-work.ts";
import { publicationLinks } from "./publication-links.ts";
import type { SourceItemRef } from "./source-model.ts";
import { sourceItemOf, workIdOf } from "./work-id.ts";
import { completeWorkRead, type WorkReadRows } from "./work-read-rows.ts";

export type WorkGroup = NonNullable<WorkListFilter["group"]>;
export type WorkGroupCounts = NonNullable<
  WorkListReply["payload"]["groupCounts"]
>;

export const isOpen = sql`(i.closed_ms IS NULL AND i.source_state IS NOT 'closed' AND i.source_state IS NOT 'merged'
  AND i.workflow IS NOT 'done' AND i.workflow IS NOT 'cancelled')`;

export const within = (repositoryIds: readonly string[]) =>
  sql`i.repo IN (SELECT value FROM json_each(${JSON.stringify(repositoryIds)}))`;

const refKeys = (refs: Iterable<SourceItemRef>) =>
  JSON.stringify([...refs].map(({ partition, item }) => [partition, item]));

export const refsIn = (refs: Iterable<SourceItemRef>) =>
  sql`(i.p,i.item) IN (
    SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]')
    FROM json_each(${refKeys(refs)})
  )`;

/** Look up the sparse groups by key, without visiting open issue records. */
export const workFromRefs = (refs: Iterable<SourceItemRef>) =>
  sql`json_each(${refKeys(refs)}) AS k CROSS JOIN source_item AS i
    ON i.p=json_extract(k.value,'$[0]') AND i.item=json_extract(k.value,'$[1]')`;

export interface WorkGroupScope {
  readonly visibleHostIds: readonly string[];
  readonly repositoryNames: ReadonlyMap<string, string>;
}

type Ref = SourceItemRef & { workId: string; repo: string };

function withId(ref: SourceItemRef & { repo: string }): Ref[] {
  const workId = workIdOf(ref);
  return workId ? [{ ...ref, workId }] : [];
}

/** Assemble the small set of work with signs of activity. The backlog is the
 * rest of the open issues in the requested repositories. */
export function readWorkGroups(
  db: Queries,
  readRows: WorkReadRows,
  nowMs: number,
  repositories: readonly string[],
  linkedRepositories: readonly string[],
  scope: WorkGroupScope,
) {
  function sourceRefs(
    ids: readonly string[],
    condition: ReturnType<typeof sql>,
    from = sql`source_item AS i`,
  ) {
    return db
      .all<
        Omit<Ref, "workId">
      >(sql`SELECT i.p AS partition,i.item,i.repo FROM ${from}
        WHERE ${within(ids)} AND ${isOpen} AND ${condition}`)
      .flatMap(withId);
  }
  const openPulls = sourceRefs(linkedRepositories, sql`i.source_kind='pull'`);
  const managed = completeWorkRead(
    publicationLinks(
      readRows,
      openPulls.map(({ workId }) => workId),
    ),
  );
  const linked = completeWorkRead(
    linkedWork(readRows, openPulls, managed, repositories),
  );
  const pulledIssues = new Map<string, SourceItemRef>();
  const pullRepos = new Map(
    openPulls.map(({ workId, repo }) => [workId, repo]),
  );
  for (const [id, { links, published }] of linked) {
    for (const { relation, peer } of links) {
      const workId =
        relation !== "blocked-by" && peer.kind === "issue" && workIdOf(peer);
      if (workId) pulledIssues.set(workId, peer);
    }
    const repositoryId = pullRepos.get(id);
    for (const { hostId, repoId, peer } of published) {
      if (
        hostId !== undefined &&
        (!scope.visibleHostIds.includes(hostId) ||
          scope.repositoryNames.get(repositoryId ?? "") !== repoId)
      )
        continue;
      const workId = peer.kind === "issue" && workIdOf(peer);
      if (workId) pulledIssues.set(workId, peer);
    }
  }

  const started = db
    .all<{ id: string }>(sql`
      SELECT work_id AS id FROM attempt WHERE p='work'
      UNION SELECT work_id FROM offer WHERE p='work' AND status='pending' AND expires_ms>${nowMs}
      UNION SELECT work_id FROM work_order WHERE p='work'
        AND json_extract(eligibility,'$.waitingStage') IS NOT NULL
      UNION SELECT target FROM control_request WHERE p='work' AND disposition IS NULL
        AND action IN ('hold','stop')
    `)
    .flatMap(({ id }) => sourceItemOf(id) ?? []);
  const issues = sql`i.source_kind='issue'`;
  const withPull = sourceRefs(
    repositories,
    issues,
    workFromRefs(pulledIssues.values()),
  );
  const pulls = new Map(
    [
      ...openPulls.filter(({ repo }) => repositories.includes(repo)),
      ...withPull,
    ].map((ref) => [ref.workId, ref]),
  );
  const recorded = sourceRefs(repositories, issues, workFromRefs(started));
  const inProgress = sourceRefs(
    repositories,
    sql`${issues} AND i.workflow IN ('in-progress','blocked')`,
  );
  const active = new Map(
    [...recorded, ...inProgress]
      .filter(({ workId }) => !pulls.has(workId))
      .map((ref) => [ref.workId, ref]),
  );
  // Pull rows and linked open issues both belong to Pull requests, but only
  // the issues subtract from the count of open issues.
  function counts(): WorkGroupCounts {
    const row = first<{ count: bigint }>(
      db,
      sql`SELECT count(*) AS count
      FROM source_item i WHERE ${within(repositories)} AND ${isOpen} AND i.source_kind='issue'`,
    );
    return {
      active: active.size,
      pulls: pulls.size,
      backlog: Number(row?.count ?? 0n) - active.size - withPull.length,
    };
  }
  function groupOf(workId: string): WorkGroup {
    if (pulls.has(workId)) return "pulls";
    return active.has(workId) ? "active" : "backlog";
  }
  return { counts, groupOf, active, pulls };
}
