// The Work choices keep one classification for counts, search and pagination.
import type { WorkListFilter, WorkListReply } from "@jig/protocol/contract";
import { type SQL, sql } from "drizzle-orm/sql";
import {
  type ForgeLogins,
  forgeLoginFor,
  type WorkIdentities,
  workAccountsOf,
} from "../core/viewer/ports.ts";
import { HubStorageError, type Queries } from "./connection.ts";
import { controlInForce } from "./controls-in-force.ts";
import { decodePeer } from "./damaged-work.ts";
import { linkedWork } from "./linked-work.ts";
import { offersIn, pastDamage } from "./past-damage.ts";
import { askedDispatch, waitingDispatch } from "./offers.ts";
import { plainText } from "./plain-item.ts";
import { publicationLinks } from "./publication-links.ts";
import { repoPartition } from "./records.ts";
import { readableEdges } from "./source-links.ts";
import type { LinkedItems } from "./work-items.ts";
import type { SourceItemRef, SourceItemView } from "./source-model.ts";
import { sourceItemOf, workIdOf } from "./work-id.ts";
import type { WorkReadRows } from "./work-read-rows.ts";
import {
  type WorkRepository,
  within,
  workRepositoryContains,
} from "./work-repositories.ts";

export type WorkGroup = NonNullable<WorkListFilter["group"]>;
export type WorkGroupCounts = NonNullable<
  WorkListReply["payload"]["groupCounts"]
>;

/** A closing time that is none says nothing, so it closes no item: that one is
 * loaded, found damaged and shown as that rather than left out in silence. */
const isUnclosed = sql`(i.closed_ms IS NULL OR i.closed_ms NOT BETWEEN 0 AND ${sql.raw(String(Number.MAX_SAFE_INTEGER))})`;

export const isOpen = sql`(${isUnclosed} AND i.source_state IS NOT 'closed' AND i.source_state IS NOT 'merged'
  AND i.workflow IS NOT 'done' AND i.workflow IS NOT 'cancelled')`;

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
  readonly repositoryNameOf?: (
    item: Pick<SourceItemView, "partition" | "repositoryId">,
  ) => string | undefined;
  readonly outsideProgress?: boolean;
  readonly pickupLabels?: readonly string[];
}

export interface WorkGroupSelection extends WorkGroupScope {
  readonly selected: WorkGroup;
  /** Search needs counts after matching all the filters. */
  readonly searchAll: boolean;
}

type Ref = SourceItemRef & {
  readonly workId: string;
  readonly repo: string;
  readonly todoWorkflow: bigint | null;
  readonly outsideWorkflow: bigint | null;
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
  readonly outside: ReadonlyMap<string, SourceItemRef>;
  readonly representedByPull: ReadonlySet<string>;
  readonly counts: WorkGroupCounts;
  groupOf(workId: string): WorkGroup | undefined;
}

/** Older searches cover the full inventory. The outside-progress search reads only these four groups. */
export function groupCandidates(
  scope: WorkGroupSelection | undefined,
  groups: WorkGroups | undefined,
) {
  if (!scope || !groups) return undefined;
  if (!scope.searchAll) return groups[scope.selected];
  if (!scope.outsideProgress) return undefined;
  return new Map([
    ...groups.active,
    ...groups.pulls,
    ...groups.queue,
    ...groups.outside,
  ]);
}

type Recorded = {
  readonly id: string;
  readonly started: bigint;
  readonly handed: bigint;
};

export function workRecords(
  db: Queries,
  nowMs: number,
  labels: readonly string[],
) {
  return db.all<Recorded>(sql`SELECT id,MAX(started) AS started,MAX(handed) AS handed FROM (
      SELECT a.work_id AS id,1 AS started,0 AS handed FROM attempt AS a
      WHERE a.p='work' AND a.terminal IS NULL
      UNION ALL SELECT w.work_id,1,0 FROM work_order w WHERE w.p='work'
        AND (w.next_due IS NOT NULL OR json_extract(w.eligibility,'$.waitingStage') IS NOT NULL)
        AND EXISTS (SELECT 1 FROM attempt a WHERE a.p=w.p AND a.work_id=w.work_id)
      UNION ALL SELECT c.target,1,0 FROM control_request c WHERE c.p='work'
        AND ${controlInForce(nowMs)}
        AND EXISTS (SELECT 1 FROM attempt a WHERE a.p=c.p AND a.work_id=c.target)
      UNION ALL SELECT o.work_id,
        EXISTS (SELECT 1 FROM attempt a WHERE a.p=o.p AND a.work_id=o.work_id),1
      FROM ${offersIn(db)} o CROSS JOIN work_order w USING (p,work_id) WHERE o.p='work'
        AND o.status IN ('declined','pending','invalidated')
        AND ((o.status='pending' AND o.expires_ms>${nowMs}) OR ${waitingDispatch})
      UNION ALL SELECT w.work_id,1,1 FROM work_order w CROSS JOIN ${offersIn(db)} o USING (p,work_id)
        WHERE w.p='work' AND w.work_id IN (SELECT work_id FROM attempt WHERE p='work' AND terminal='asked')
        AND ${askedDispatch}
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
const todoWorkflow = sql`(i.workflow='queued' OR (i.workflow IS NULL
  AND lower(i.source_state) IN ('todo','to do')))`;
const outsideWorkflow = sql`(i.workflow IN ('in-progress','blocked','in-review','ops-pending')
  OR lower(replace(i.source_state,'-',' ')) IN ('in progress','blocked','in review','ops pending')
  OR EXISTS (SELECT 1 FROM item_facet f WHERE f.p=i.p AND f.item=i.item AND f.facet='issue-label'
    AND f.value_text IN ('state:in-progress','state:in-review','state:ops-pending')))`;

function sourceRefs(
  db: Queries,
  ids: readonly WorkRepository[],
  condition: SQL,
  from = sql`source_item AS i`,
) {
  return db
    .all<Omit<Ref, "workId">>(
      sql`
      SELECT i.p AS partition,i.item,i.repo,i.assignee,i.assignee_id,i.author,i.mergeable_state,
        ${todoWorkflow} AS todoWorkflow,
        ${outsideWorkflow} AS outsideWorkflow,
        (SELECT coalesce(json_group_array(value_text),'[]') FROM item_facet
          WHERE p=i.p AND item=i.item AND facet='assignee') AS people
      FROM ${from} WHERE ${within(ids)} AND ${isOpen} AND ${condition}`,
    )
    .map((row) => ({
      ...row,
      // Who owns it is asked of texts only. A damaged one names nobody.
      assignee: plainText(row.assignee),
      assignee_id: plainText(row.assignee_id),
      author: plainText(row.author),
    }))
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
  let relatedToViewer = false;
  for (const { relation, peer } of peers?.links ?? []) {
    yield;
    if (relation === "blocked-by" || peer.kind !== "issue") continue;
    addIssue(peer);
    relatedToViewer ||= openedForViewer(peer, false, ownership);
  }
  for (const { peer, hostId, repoId } of peers?.published ?? []) {
    yield;
    if (hostId !== undefined && name !== repoId) continue;
    addIssue(peer);
    if (hostId !== undefined && peer.kind === "issue") {
      relatedToViewer ||= openedForViewer(peer, unassigned, ownership);
    }
  }
  return { issues, relatedToViewer };
}

function* putPulls(
  pullRefs: readonly Ref[],
  linked: ReadonlyMap<string, LinkedItems>,
  repositories: readonly WorkRepository[],
  nameOf: (partition: string, repositoryId: string) => string | undefined,
  mine: boolean,
  ownership: ReturnType<typeof workOwnership>,
  pulls: Map<string, Ref>,
  representedByPull: Set<string>,
  linkedToPull: Set<string>,
) {
  for (const pull of pullRefs) {
    yield;
    const { workId, repo, author } = pull;
    const [, source = ""] = workId.split(":");
    const peers = linked.get(workId);
    const assignees = readPeople(pull.people);
    const { issues, relatedToViewer } = yield* pullIssues(
      peers,
      nameOf(pull.partition, repo),
      assignees.length === 0,
      ownership,
    );
    const selected =
      workRepositoryContains(repositories, pull.partition, repo) &&
      (!mine ||
        relatedToViewer ||
        ownership.isMine(repo, source, author, true) ||
        assignees.some((login) => ownership.isMine(repo, source, login, true)));
    for (const id of issues) linkedToPull.add(id);
    if (!selected) continue;
    pulls.set(workId, pull);
    for (const id of issues) representedByPull.add(id);
  }
}

function putIssue(
  ref: Ref,
  ownership: ReturnType<typeof workOwnership>,
  byId: ReadonlyMap<string, Recorded>,
  pullSets: {
    readonly represented: ReadonlySet<string>;
    readonly linked: ReadonlySet<string>;
  },
  active: Map<string, Ref>,
  queue: Map<string, Ref>,
  outside: Map<string, Ref> | undefined,
): void {
  const { workId, assignee, assignee_id } = ref;
  // A pull request the viewer sees stands for its issues. One the viewer
  // doesn't see leaves hub work and Queue in place and only ends the
  // tracker-only claim.
  if (pullSets.represented.has(workId)) return;
  const source = ref.partition.slice("tracker:".length);
  const people = readPeople(ref.people);
  const assigned =
    ownership.legacyMine.has(workId) ||
    ownership.assignedToMe(ref.repo, source, assignee, assignee_id, people);
  const ours = ownership.relatedToMe(
    workId,
    ref.repo,
    source,
    assignee,
    assignee_id,
    people,
  );
  const facts = byId.get(workId);
  if (facts?.started === 1n) {
    if (ours) active.set(workId, ref);
  } else if (
    (ours && facts?.handed === 1n) ||
    (assigned && ref.todoWorkflow === 1n && ref.outsideWorkflow !== 1n)
  ) {
    queue.set(workId, ref);
  } else if (
    assigned &&
    !facts &&
    ref.outsideWorkflow === 1n &&
    !pullSets.linked.has(workId)
  ) {
    outside?.set(workId, ref);
  }
}

function namedIssues(
  db: Queries,
  repositories: readonly WorkRepository[],
  scope: WorkGroupScope,
  forgeSources: ReadonlySet<string>,
  forgeLogins: ReadonlyMap<string, string>,
) {
  const forIdentity = (
    repos: readonly WorkRepository[],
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
      sql`${issue} AND (${todoWorkflow} OR ${scope.outsideProgress ? outsideWorkflow : sql`0`}) AND i.p=${`tracker:${source}`} AND ${identity}`,
    );
  };
  return [
    ...scope.identities.flatMap(({ source, id }) =>
      forIdentity(repositories, source, id),
    ),
    ...repositories.flatMap((binding) => {
      if (typeof binding !== "string" && !binding.trackerWork) return [];
      const repo = typeof binding === "string" ? binding : binding.repositoryId;
      const login = forgeLogins.get(repo);
      return login ? forIdentity([binding], "github.com", login) : [];
    }),
  ];
}

/** Those of these pull requests whose review was asked of the person by name.
 * They are the accounts that hello names, as the dashboard goes by those. */
function reviewsAsked(
  db: Queries,
  pulls: readonly Ref[],
  { identities, forgeLogins }: WorkGroupScope,
): ReadonlySet<string> {
  const accounts = new Set(
    workAccountsOf({ ...forgeLogins, workIdentities: identities }).map(
      ({ source, id }) => JSON.stringify([source, id.toLowerCase()]),
    ),
  );
  if (!pulls.length || !accounts.size) return new Set();
  const asked = db.all<SourceItemRef & { readonly login: string }>(sql`
    SELECT i.p AS partition,i.item,f.value_text AS login FROM ${workFromRefs(pulls)}
      CROSS JOIN item_facet AS f
        ON f.p=i.p AND f.item=i.item AND f.facet='requested-reviewer'
    WHERE coalesce(i.draft,0)=0`);
  return new Set(
    asked.flatMap(({ login, ...ref }) => {
      const workId = workIdOf(ref);
      const source = workId?.split(":")[1];
      // A team has the name of its organization before its own.
      return workId &&
        !login.includes("/") &&
        accounts.has(JSON.stringify([source, login.toLowerCase()]))
        ? [workId]
        : [];
    }),
  );
}

/** The list and the scoped feed share the same ownership and grouping rules.
 * The complement is only enumerated for a search. */
export function* readWorkGroups(
  db: Queries,
  readRows: WorkReadRows,
  nowMs: number,
  repositories: readonly WorkRepository[],
  linkedRepositories: readonly WorkRepository[],
  scope: WorkGroupScope,
): Generator<void, WorkGroups> {
  const nameOf = (partition: string, repositoryId: string) =>
    scope.repositoryNameOf
      ? scope.repositoryNameOf({ partition, repositoryId })
      : scope.repositoryNames.get(repositoryId);
  const forgeLogins = new Map(
    linkedRepositories.flatMap((binding): Array<[string, string]> => {
      const repo = typeof binding === "string" ? binding : binding.repositoryId;
      const partition =
        typeof binding === "string"
          ? repoPartition("github.com", repo)
          : binding.partition;
      if (
        typeof binding !== "string" &&
        !binding.trackerWork &&
        partition !== repoPartition("github.com", repo)
      )
        return [];
      const login = forgeLoginFor(
        scope.forgeLogins ?? {},
        nameOf(partition, repo) ?? "",
      );
      return login ? [[repo, login.toLowerCase()]] : [];
    }),
  );
  const mine =
    !scope.everyone && (scope.identities.length > 0 || forgeLogins.size > 0);
  const active = new Map<string, Ref>();
  const pulls = new Map<string, Ref>();
  const queue = new Map<string, Ref>();
  const outside = new Map<string, Ref>();
  const representedByPull = new Set<string>();
  const linkedToPull = new Set<string>();
  const groupOf = (workId: string): WorkGroup | undefined =>
    pulls.has(workId)
      ? "pulls"
      : active.has(workId)
        ? "active"
        : queue.has(workId)
          ? "queue"
          : !scope.outsideProgress || outside.has(workId)
            ? "outside"
            : undefined;
  const result = (mergePulls: readonly string[] = []) => ({
    mergePulls,
    active,
    pulls,
    queue,
    outside,
    representedByPull,
    groupOf,
    counts: {
      active: active.size,
      pulls: pulls.size,
      queue: queue.size,
      ...(scope.outsideProgress ? { outsideProgress: outside.size } : {}),
    },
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
  const legacy = scope.identities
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
    );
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
  const managed = yield* publicationLinks(
    readRows,
    pullIds,
    pastDamage(db) !== undefined,
  );
  const linked = yield* linkedWork(
    readRows,
    pullRefs,
    managed,
    linkedRepositories,
    false,
    (row) => decodePeer(db, row),
    (edges) => readableEdges(db, edges),
  );
  yield* putPulls(
    pullRefs,
    linked,
    repositories,
    nameOf,
    mine,
    ownership,
    pulls,
    representedByPull,
    linkedToPull,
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
  const named = namedIssues(db, repositories, scope, forgeSources, forgeLogins);
  for (const ref of [
    ...recorded,
    ...named,
    ...legacy.filter(({ partition, repo }) =>
      workRepositoryContains(repositories, partition, repo),
    ),
  ]) {
    yield;
    putIssue(
      ref,
      ownership,
      byId,
      { represented: representedByPull, linked: linkedToPull },
      active,
      queue,
      scope.outsideProgress ? outside : undefined,
    );
  }
  const readable = pullRefs.filter(({ partition, repo }) =>
    workRepositoryContains(repositories, partition, repo),
  );
  const isConflict = ({ mergeable_state }: Ref) => mergeable_state === "dirty";
  // A conflict takes a pull request out of Merge, but a review that was asked
  // of the person still waits for them.
  const asked = reviewsAsked(db, readable.filter(isConflict), scope);
  return result(
    readable
      .filter((ref) => !isConflict(ref) || asked.has(ref.workId))
      .map(({ workId }) => workId),
  );
}
