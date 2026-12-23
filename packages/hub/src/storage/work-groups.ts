// The Work choices keep one classification for counts, search and pagination.
import type { WorkListFilter, WorkListReply } from "@jig/protocol/contract";
import { type SQL, sql } from "drizzle-orm/sql";
import {
  type ForgeLogins,
  forgeLoginFor,
  type WorkIdentities,
} from "../core/viewer/ports.ts";
import { HubStorageError, type Queries } from "./connection.ts";
import { controlInForce } from "./controls-in-force.ts";
import { linkedWork } from "./linked-work.ts";
import { publicationLinks } from "./publication-links.ts";
import type { LinkedItems } from "./work-items.ts";
import type { SourceItemRef, SourceItemView } from "./source-model.ts";
import { sourceItemOf, workIdOf } from "./work-id.ts";
import type { WorkReadRows } from "./work-read-rows.ts";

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
  readonly principalId: string;
  readonly identities: WorkIdentities;
  readonly forgeLogins?: ForgeLogins;
  readonly everyone: boolean;
  readonly repositoryNames: ReadonlyMap<string, string>;
  readonly pickupLabels?: readonly string[];
}

type Ref = SourceItemRef & {
  readonly workId: string;
  readonly repo: string;
  readonly workflow: string | null;
  readonly assignee: string | null;
  readonly assignee_id: string | null;
  readonly people: string;
  readonly author: string | null;
  readonly mergeable_state: string | null;
};

function readPeople(value: string): string[] {
  const people: unknown = JSON.parse(value);
  if (
    !Array.isArray(people) ||
    !people.every((id): id is string => typeof id === "string")
  )
    throw new HubStorageError("invalid-database", "Invalid work assignees");
  return people;
}

function withId(ref: Omit<Ref, "workId">): Ref[] {
  const workId = workIdOf(ref);
  return workId ? [{ ...ref, workId }] : [];
}

export interface WorkGroups {
  readonly active: ReadonlyMap<string, SourceItemRef>;
  readonly pulls: ReadonlyMap<string, SourceItemRef>;
  readonly mergePulls: readonly string[];
  readonly queue: ReadonlyMap<string, SourceItemRef>;
  readonly representedByPull: ReadonlySet<string>;
  readonly counts: WorkGroupCounts;
  groupOf(workId: string): WorkGroup;
}

type Recorded = {
  readonly id: string;
  readonly started: bigint;
  readonly handed: bigint;
};

function workRecords(db: Queries, nowMs: number, labels: readonly string[]) {
  return db.all<Recorded>(sql`SELECT id,MAX(started) AS started,MAX(handed) AS handed FROM (
      SELECT a.work_id AS id,1 AS started,0 AS handed FROM attempt AS a
      WHERE a.p='work' AND (a.terminal IS NULL OR EXISTS (
        SELECT 1 FROM work_order w WHERE w.p=a.p AND w.work_id=a.work_id
        AND (w.next_due IS NOT NULL OR json_extract(w.eligibility,'$.waitingStage')='pickup')
      ))
      UNION ALL SELECT c.target,1,0 FROM control_request c WHERE c.p='work'
        AND ${controlInForce(nowMs)}
        AND (c.request_id LIKE 'question:%' OR c.request_id LIKE 'refused:%'
          OR EXISTS (SELECT 1 FROM attempt a WHERE a.p=c.p AND a.work_id=c.target))
      UNION ALL SELECT work_id,0,1 FROM offer WHERE p='work' AND status='pending' AND expires_ms>${nowMs}
      UNION ALL SELECT work_id,0,1 FROM work_order WHERE p='work'
        AND (json_extract(eligibility,'$.waitingStage')='pickup'
          OR json_type(eligibility,'$.pickupPosition')='integer')
      UNION ALL SELECT 'issue:'||substr(p,9)||':'||coalesce(json_extract(item,'$[0]'),'')||':'||
        json_extract(item,'$[1]'),0,1 FROM item_facet
      WHERE p>='tracker:' AND p<'tracker;' AND facet='issue-label'
        AND value_text IN (SELECT value FROM json_each(${JSON.stringify(labels)}))
    ) GROUP BY id`);
}

function dispatchOwners(db: Queries) {
  const rows = db.all<{ id: string; caller: string }>(sql`
    SELECT o.work_id AS id,r.caller FROM replay AS r JOIN offer AS o
      ON o.p=r.p AND o.offer_id=json_extract(r.outcome,'$.receipt.requestId')
    WHERE r.p='work' AND r.operation='OP-VIEW-21' ORDER BY r.received_ms,r.op_id`);
  return new Map(rows.map(({ id, caller }) => [id, caller]));
}

const issue = sql`i.source_kind='issue'`;
const workStates = sql`i.workflow IN ('in-progress','blocked','queued')`;

function sourceRefs(
  db: Queries,
  ids: readonly string[],
  condition: SQL,
  from = sql`source_item AS i`,
) {
  return db
    .all<Omit<Ref, "workId">>(
      sql`
      SELECT i.p AS partition,i.item,i.repo,i.workflow,i.assignee,i.assignee_id,i.author,i.mergeable_state,
        (SELECT coalesce(json_group_array(value_text),'[]') FROM item_facet
          WHERE p=i.p AND item=i.item AND facet='assignee') AS people
      FROM ${from} WHERE ${within(ids)} AND ${isOpen} AND ${condition}`,
    )
    .flatMap(withId);
}

function workOwnership(
  scope: WorkGroupScope,
  mine: boolean,
  forgeSources: ReadonlySet<string>,
  owners: ReadonlyMap<string, string>,
  legacyMine: ReadonlySet<string>,
  forgeLogins: ReadonlyMap<string, string>,
) {
  function isMine(
    repo: string,
    source: string,
    id: string | null,
    forge: boolean,
  ) {
    if (id === null) return false;
    const account = forge ? id.toLowerCase() : id;
    if (forge && source === "github.com" && forgeLogins.get(repo) === account)
      return true;
    return scope.identities.some(
      (identity) =>
        identity.source === source &&
        (forge ? identity.id.toLowerCase() : identity.id) === account,
    );
  }
  function assignedToMe(
    repo: string,
    source: string,
    assignee: string | null,
    assigneeId: string | null,
    people: readonly string[],
  ) {
    return assigneeId !== null
      ? isMine(repo, source, assigneeId, false)
      : // A read naming several people leaves the single field as it was.
        (forgeSources.has(source) || people.length > 0) &&
          (people.length > 0 ? people : [assignee]).some((id) =>
            isMine(repo, source, id, true),
          );
  }
  const relatedToMe = (
    id: string,
    repo: string,
    source: string,
    assignee: string | null,
    assigneeId: string | null,
    people: readonly string[],
  ) => {
    const owner = owners.get(id);
    return (
      !mine ||
      legacyMine.has(id) ||
      assignedToMe(repo, source, assignee, assigneeId, people) ||
      owner === scope.principalId ||
      (owner === undefined &&
        assignee === null &&
        assigneeId === null &&
        people.length === 0)
    );
  };
  return {
    isMine,
    relatedToMe,
    assignedToMe,
    dispatchedByMe: (id: string) => owners.get(id) === scope.principalId,
    legacyMine,
  };
}

function openedForViewer(
  peer: SourceItemView,
  unassigned: boolean,
  ownership: ReturnType<typeof workOwnership>,
) {
  const id = workIdOf(peer);
  if (!id) return false;
  const tracker = peer.partition.slice("tracker:".length);
  const named =
    ownership.legacyMine.has(id) ||
    ownership.dispatchedByMe(id) ||
    ownership.assignedToMe(
      peer.repositoryId ?? "",
      tracker,
      peer.assignee,
      peer.assigneeId,
      peer.assignees,
    );
  return (
    named ||
    (unassigned &&
      ownership.relatedToMe(
        id,
        peer.repositoryId ?? "",
        tracker,
        peer.assignee,
        peer.assigneeId,
        peer.assignees,
      ))
  );
}

function* pullIssues(
  peers: LinkedItems | undefined,
  name: string | undefined,
  unassigned: boolean,
  ownership: ReturnType<typeof workOwnership>,
) {
  const issues = new Set<string>();
  const addIssue = (peer: SourceItemView) => {
    const id = peer.kind === "issue" && workIdOf(peer);
    if (id) issues.add(id);
  };
  for (const { relation, peer } of peers?.links ?? []) {
    yield;
    if (relation !== "blocked-by") addIssue(peer);
  }
  let raisedForMe = false;
  for (const { peer, hostId, repoId } of peers?.published ?? []) {
    yield;
    if (hostId !== undefined && name !== repoId) continue;
    addIssue(peer);
    if (hostId !== undefined && peer.kind === "issue") {
      raisedForMe ||= openedForViewer(peer, unassigned, ownership);
    }
  }
  return { issues, raisedForMe };
}

function* putPulls(
  pullRefs: readonly Ref[],
  linked: ReadonlyMap<string, LinkedItems>,
  repositories: readonly string[],
  names: WorkGroupScope["repositoryNames"],
  mine: boolean,
  ownership: ReturnType<typeof workOwnership>,
  pulls: Map<string, Ref>,
  representedByPull: Set<string>,
) {
  for (const pull of pullRefs) {
    yield;
    const { workId, repo, author } = pull;
    const [, source = ""] = workId.split(":");
    const peers = linked.get(workId);
    const assignees = readPeople(pull.people);
    const { issues, raisedForMe } = yield* pullIssues(
      peers,
      names.get(repo),
      assignees.length === 0,
      ownership,
    );
    const selected =
      repositories.includes(repo) &&
      (!mine ||
        raisedForMe ||
        ownership.isMine(repo, source, author, true) ||
        assignees.some((login) => ownership.isMine(repo, source, login, true)));
    if (!selected) continue;
    pulls.set(workId, pull);
    for (const id of issues) representedByPull.add(id);
  }
}

function putIssue(
  ref: Ref,
  mine: boolean,
  ownership: ReturnType<typeof workOwnership>,
  byId: ReadonlyMap<string, Recorded>,
  representedByPull: ReadonlySet<string>,
  active: Map<string, Ref>,
  queue: Map<string, Ref>,
): void {
  const { workId, workflow, assignee, assignee_id } = ref;
  if (representedByPull.has(workId)) return;
  const source = ref.partition.slice("tracker:".length);
  const people = readPeople(ref.people);
  const ownAssignee = mine
    ? ownership.legacyMine.has(workId) ||
      ownership.assignedToMe(ref.repo, source, assignee, assignee_id, people)
    : assignee !== null || assignee_id !== null || people.length !== 0;
  const ours = ownership.relatedToMe(
    workId,
    ref.repo,
    source,
    assignee,
    assignee_id,
    people,
  );
  const facts = byId.get(workId);
  if (
    (ours && facts?.started === 1n) ||
    (ownAssignee && (workflow === "in-progress" || workflow === "blocked"))
  ) {
    active.set(workId, ref);
  } else if (
    (ours && facts?.handed === 1n) ||
    (ownAssignee && workflow === "queued")
  ) {
    queue.set(workId, ref);
  }
}

function namedIssues(
  db: Queries,
  repositories: readonly string[],
  mine: boolean,
  scope: WorkGroupScope,
  forgeSources: ReadonlySet<string>,
  forgeLogins: ReadonlyMap<string, string>,
) {
  const forIdentity = (
    repos: readonly string[],
    source: string,
    id: string,
  ) => {
    const identity = forgeSources.has(source)
      ? sql`(EXISTS (
        SELECT 1 FROM item_facet f WHERE f.p=i.p AND f.item=i.item AND f.facet='assignee'
          AND lower(f.value_text)=${id.toLowerCase()}
      ) OR (lower(i.assignee)=${id.toLowerCase()} AND NOT EXISTS (
        SELECT 1 FROM item_facet f WHERE f.p=i.p AND f.item=i.item AND f.facet='assignee'
      ))) AND i.assignee_id IS NULL`
      : sql`i.assignee_id=${id}`;
    return sourceRefs(
      db,
      repos,
      sql`${issue} AND ${workStates} AND i.p=${`tracker:${source}`} AND ${identity}`,
    );
  };
  if (mine) {
    return [
      ...scope.identities.flatMap(({ source, id }) =>
        forIdentity(repositories, source, id),
      ),
      ...repositories.flatMap((repo) => {
        const login = forgeLogins.get(repo);
        return login ? forIdentity([repo], "github.com", login) : [];
      }),
    ];
  }
  return sourceRefs(
    db,
    repositories,
    sql`${issue} AND ${workStates} AND (i.assignee IS NOT NULL OR i.assignee_id IS NOT NULL OR EXISTS (
      SELECT 1 FROM item_facet f WHERE f.p=i.p AND f.item=i.item AND f.facet='assignee'
    ))`,
  );
}

/** The list and the scoped feed share the same ownership and grouping rules.
 * The complement is only enumerated for a search. */
export function* readWorkGroups(
  db: Queries,
  readRows: WorkReadRows,
  nowMs: number,
  repositories: readonly string[],
  linkedRepositories: readonly string[],
  scope: WorkGroupScope,
): Generator<void, WorkGroups> {
  const forgeLogins = new Map(
    linkedRepositories.flatMap((repo): Array<[string, string]> => {
      const login = forgeLoginFor(
        scope.forgeLogins ?? {},
        scope.repositoryNames.get(repo) ?? "",
      );
      return login ? [[repo, login.toLowerCase()]] : [];
    }),
  );
  const mine =
    !scope.everyone && (scope.identities.length > 0 || forgeLogins.size > 0);
  const active = new Map<string, Ref>();
  const pulls = new Map<string, Ref>();
  const queue = new Map<string, Ref>();
  const representedByPull = new Set<string>();
  const groupOf = (workId: string): WorkGroup =>
    pulls.has(workId)
      ? "pulls"
      : active.has(workId)
        ? "active"
        : queue.has(workId)
          ? "queue"
          : "outside";
  const result = (mergePulls: readonly string[] = []) => ({
    mergePulls,
    active,
    pulls,
    queue,
    representedByPull,
    groupOf,
    counts: { active: active.size, pulls: pulls.size, queue: queue.size },
  });
  if (!repositories.length) return result();

  const pullRefs = sourceRefs(
    db,
    linkedRepositories,
    sql`i.source_kind='pull'`,
  );
  const forgeSources = new Set([
    "github.com",
    ...pullRefs.map(({ workId }) => workId.split(":")[1] ?? ""),
  ]);
  const legacy = mine
    ? scope.identities
        .filter(({ source }) => !forgeSources.has(source))
        .flatMap(({ source, id }) =>
          sourceRefs(
            db,
            linkedRepositories,
            sql`${issue} AND i.assignee_id IS NULL AND i.assignee IS NOT NULL
        AND o.event_id='trusted:'||i.item
        AND o.revision=json_extract(i.family_revision,'$.assignee.revision')`,
            sql`observation AS o CROSS JOIN source_item AS i
        ON i.p=o.p AND i.item=o.binding AND o.p=${`tracker:${source}`} AND o.source='tracker'
        AND o.event_id LIKE 'trusted:%'
        AND (CASE WHEN json_valid(o.details) THEN json_extract(o.details,'$.observation.assigneeId') END)=${id}`,
          ),
        )
    : [];
  const legacyMine = new Set(legacy.map(({ workId }) => workId));
  const ownership = workOwnership(
    scope,
    mine,
    forgeSources,
    dispatchOwners(db),
    legacyMine,
    forgeLogins,
  );
  yield;
  const pullIds = pullRefs.map(({ workId }) => workId);
  const managed = yield* publicationLinks(readRows, pullIds);
  const linked = yield* linkedWork(
    readRows,
    pullRefs,
    managed,
    linkedRepositories,
    false,
  );
  yield* putPulls(
    pullRefs,
    linked,
    repositories,
    scope.repositoryNames,
    mine,
    ownership,
    pulls,
    representedByPull,
  );

  yield;
  const records = workRecords(db, nowMs, scope.pickupLabels ?? []);
  const byId = new Map(records.map((record) => [record.id, record]));
  const recorded = sourceRefs(
    db,
    repositories,
    issue,
    workFromRefs(records.flatMap(({ id }) => sourceItemOf(id) ?? [])),
  );
  const named = namedIssues(
    db,
    repositories,
    mine,
    scope,
    forgeSources,
    forgeLogins,
  );
  for (const ref of [
    ...recorded,
    ...named,
    ...legacy.filter(({ repo }) => repositories.includes(repo)),
  ]) {
    yield;
    putIssue(ref, mine, ownership, byId, representedByPull, active, queue);
  }
  return result(
    pullRefs
      .filter(
        ({ repo, mergeable_state }) =>
          repositories.includes(repo) && mergeable_state !== "dirty",
      )
      .map(({ workId }) => workId),
  );
}
