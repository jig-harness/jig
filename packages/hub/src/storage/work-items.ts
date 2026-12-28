// Scope: source items as work: each with its order, newest attempt, live offer
// and the holds and stops in force. A read names the repositories it may see
// first; an item outside them is found no more than one that does not exist.
import { pickupPositions, runningWork } from "./work-places.ts";
import { itemFacts, sourceKey, lacks } from "./item-facts.ts";
import { matchedHoldLabel } from "@jig/protocol/hold-labels";
import { sql } from "drizzle-orm/sql";
import {
  isWeightedLane,
  type WeightedLane,
} from "../core/eligibility/index.ts";
import {
  first,
  HubStorageError,
  isForLists,
  type Queries,
  readQuery,
  storedInteger,
} from "./connection.ts";
import {
  type DamagedWork,
  damagedWork,
  listedReads,
  readable,
} from "./damaged-work.ts";
import { type AskedRetryView, askedRetryField } from "./asked-retries.ts";
import { type SkippedRunner, hostWord } from "./host.ts";
import { type RoundView, roundView } from "./drive-rounds.ts";
import type { RepairServing } from "./host-load.ts";
import { linkedItemsOf, linkedWork } from "./linked-work.ts";
import {
  type PublicationLinks,
  publicationLinks,
} from "./publication-links.ts";
import { completeWorkRead, type WorkReadRows } from "./work-read-rows.ts";
import {
  type AgentRun,
  type SharedPullOpenings,
  openedPullsIn as readOpenedPullsIn,
  openingsFor,
  hasUnreadWrite,
} from "./publication.ts";
import { pullJudgment } from "./pull-readiness.ts";
import { everTaken } from "./pull-takeover.ts";
import { type RepoHoldLabels, repoHoldLabels } from "./repo-hold-labels.ts";
import { approvalEventsOf } from "./approval-events.ts";
import { type DeclineReason, lastDecline } from "./offer-declines.ts";
import { sourceItemOperations } from "./source-items.ts";
import {
  changeField,
  changeReader,
  type ChangeTime,
  isUnreadChange,
  lastHeard,
  sourceChangedAt,
} from "./source-change.ts";
import { prepareItems } from "./prepare-items.ts";
import { type FailedRead, failedReadOf } from "./source-reads.ts";
import type {
  SourceItemRef,
  SourceItemView,
  SourceLink,
} from "./source-model.ts";
import { type WorkHold, workHolds } from "./controls-in-force.ts";
import { blockingControls } from "./work.ts";
import {
  latestGrantTimes,
  newestAttempt,
  refusalMessage,
  type WorkAttempt,
} from "./work-attempt.ts";
import {
  isOpen,
  readWorkGroups,
  type WorkGroup,
  type WorkGroupCounts,
  type WorkGroupScope,
  type WorkGroups,
} from "./work-groups.ts";
import {
  type CandidateFilter,
  candidateWindow,
  mayLinkIssues,
  type WorkListRead,
} from "./work-candidates.ts";
import { sourceItemOf, workIdOf } from "./work-id.ts";
import {
  trackerKeysOf,
  type WorkRepository,
  within,
  workRepositoryContains,
} from "./work-repositories.ts";
import {
  publicationFields,
  type PullState,
  type SettledPull,
} from "./work-publication.ts";

export type { WorkAttempt } from "./work-attempt.ts";
export type { SettledPull } from "./work-publication.ts";
export type { WorkCandidate } from "./work-candidates.ts";

export interface WorkItem extends PullState {
  readonly workId: string;
  readonly item: SourceItemView;
  /** A record of it is damaged, so nothing may be decided on it. */
  readonly unreadable?: true;
  /** Open at its source, or with an open attempt. */
  readonly open: boolean;
  readonly group?: WorkGroup;
  /** The newest of the item's own change and its newest attempt's start. */
  readonly changedAtMs: number;
  /** Absent until the item is first considered for an offer. */
  readonly order?: {
    readonly baseRefusal?: string;
    /** The stage no serving host had room for when it was last considered. */
    readonly waitingStage?: string;
    /** The weighted priority lane whose pause holds the pickup now. */
    readonly pausedLane?: WeightedLane;
    readonly pickupPosition?: number;
    readonly evidenceRevision: number;
    readonly remaining: number;
    readonly nextDueAtMs?: number;
  };
  readonly attempt?: WorkAttempt;
  /** A retry that a person asked for and no attempt has used yet. */
  readonly askedRetry?: AskedRetryView;
  /** When the offer that a host may still claim ends. */
  readonly offeredUntilMs?: number;
  readonly lastDecline?: DeclineReason;
  /** The host of that offer, and the runners it passes over now. */
  readonly offeredTo?: {
    readonly hostId: string;
    readonly skipped: readonly SkippedRunner[];
    /** Why none of its runners takes the work. */
    readonly unplaced?: string;
  };
  readonly pullJudgment?: NonNullable<ReturnType<typeof pullJudgment>>;
  /** Only for an open pull request whose last read failed. */
  readonly failedRead?: FailedRead;
  readonly controls: readonly ("hold" | "stop")[];
  /** Active Hub-written refusal hold (`actor='hub'`, `request_id LIKE 'refused:%'`),
   * still in force until a person releases it. */
  readonly refusalHold?: {
    readonly requestId: string;
    readonly attempt?: number;
    readonly reason: string;
  };
  /** Those of them that a release of this work can lift. Absent while nothing
   * blocks the work, and empty when only a related control does. */
  readonly holds?: readonly WorkHold[];
  /** The hold label currently present on an open issue, if any. */
  readonly holdLabel?: string;
  /** True when the repository's `.config/jig.yaml` hold policy was observed invalid. */
  readonly holdPolicyInvalid?: true;
  readonly settled?: SettledPull;
  /** Only for a pull request that the Hub's own work opened. */
  readonly repair?: RoundView;
}

/** A link of an item, to a peer the read may see. */
export type LinkedItem = Omit<SourceLink, "peer"> & {
  readonly peer: SourceItemView;
};

/** A peer that the Hub knows of only because an attempt opened the pull
 * request, or because an owner handed that over. Whoever may not see the
 * attempt's host may not learn it. */
export interface PublishedLink {
  readonly peer: SourceItemView;
  /** Absent for a pull request that was handed over. */
  readonly hostId?: string;
  /** The pull request's repository as the host named it. */
  readonly repoId: string;
  /** The run that led to the pull request. */
  readonly agentRun?: AgentRun;
}

export interface LinkedItems {
  readonly links: readonly LinkedItem[];
  /** Whether a blocker is left out, because the read may not see it. */
  readonly unseenBlocker: boolean;
  readonly published: readonly PublishedLink[];
}

export interface WorkItems {
  readonly items: readonly WorkItem[];
  readonly links?: ReadonlyMap<string, LinkedItems>;
  readonly remaining?: number;
  readonly groupCounts?: WorkGroupCounts;
  /** Items the read may see over every page. */
  readonly total: number;
  /** The highest evidence revision among those items, or 0 for none. It moves
   * only with what the read may see. */
  readonly revision: number;
}

/** What a Hub reads of its work. A damaged record ends each of these reads, as
 * no command, offer or total may take it for none. Only the operations taken
 * from `shown`, which the lists ask, may pass over it, and only when the caller
 * gives a connection of the lists (`forLists`). */
export function workItemOperations(
  db: Queries,
  now: () => number,
  readRows?: WorkReadRows,
  served?: RepairServing,
  lists: { readonly db?: Queries; readonly damaged?: DamagedWork } = {},
) {
  const strict = workReads(db, now, readRows, served);
  const shown = workReads(lists.db ?? db, now, readRows, served, lists.damaged);
  return {
    openedPullsIn: strict.openedPullsIn,
    runningWork: strict.runningWork,
    workItem: strict.workItem,
    isWorkIn: strict.isWorkIn,
    linkedItems: strict.linkedItems,
    approvalEvents: strict.approvalEvents,
    prepareWorkItems: shown.prepareWorkItems,
    prepareItems: shown.prepareItems,
    dashboardGroups: shown.dashboardGroups,
    listedItem: shown.listedItem,
    openWorkItems: shown.openWorkItems,
    listedLinks: shown.linkedItems,
  };
}

function workReads(
  db: Queries,
  now: () => number,
  readRows: WorkReadRows = (query) => db.all(query),
  served?: RepairServing,
  damaged: DamagedWork = damagedWork(),
) {
  const { sourceItem } = sourceItemOperations(db);

  const listed = listedReads(db, damaged);

  function openOffer(workId: string, nowMs: number) {
    if (lacks(db, workId, "pendingOffer")) return undefined;
    const row = first<{ expires_ms: bigint; host_id: string }>(
      db,
      sql`SELECT expires_ms,host_id FROM offer WHERE p='work' AND work_id=${workId}
        AND status='pending' AND expires_ms>${nowMs} ORDER BY expires_ms DESC LIMIT 1`,
    );
    return (
      row && {
        offeredUntilMs: storedInteger(row.expires_ms, "offer.expires_ms"),
        offeredTo: {
          hostId: row.host_id,
          ...hostWord(db, row.host_id, workId, nowMs),
        },
      }
    );
  }

  function placement(
    workId: string,
    nowMs: number,
    hasOrder: boolean,
    running: boolean,
  ) {
    const offer = openOffer(workId, nowMs);
    if (offer) return offer;
    if (!hasOrder || running) return {};
    const decline = lastDecline(db, workId, nowMs);
    return decline ? { lastDecline: decline } : {};
  }

  function orderOf(workId: string) {
    if (lacks(db, workId, "order")) return undefined;
    const row = first<{
      target: string;
      evidence_rev: bigint;
      remaining: bigint;
      next_due: bigint | null;
      base_refusal: string | null;
      waiting_stage: string | null;
      paused_lane: string | null;
      pickup_position: bigint | null;
    }>(
      db,
      sql`SELECT target,evidence_rev,remaining,next_due,
        coalesce(json_extract(eligibility,'$.baseRefusal'),json_extract(eligibility,'$.dispatchBaseRefusal')) AS base_refusal,
        json_extract(eligibility,'$.waitingStage') AS waiting_stage,
        (SELECT json_extract(r.value,'$.lane') FROM json_each(eligibility,'$.waiting.reasons') AS r
          WHERE json_extract(r.value,'$.code')='lane-paused' LIMIT 1) AS paused_lane,
        json_extract(eligibility,'$.pickupPosition') AS pickup_position FROM work_order WHERE p='work' AND work_id=${workId}`,
    );
    if (!row) return undefined;
    const pausedLane = row.paused_lane;
    return {
      target: row.target,
      order: {
        ...(row.base_refusal ? { baseRefusal: row.base_refusal } : {}),
        ...(row.waiting_stage ? { waitingStage: row.waiting_stage } : {}),
        ...(pausedLane && isWeightedLane(pausedLane) ? { pausedLane } : {}),
        ...(row.pickup_position === null
          ? {}
          : {
              pickupPosition: storedInteger(
                row.pickup_position,
                "pickup position",
              ),
            }),
        evidenceRevision: storedInteger(
          row.evidence_rev,
          "work_order.evidence_rev",
          1,
        ),
        remaining: storedInteger(row.remaining, "work_order.remaining"),
        ...(row.next_due === null
          ? {}
          : {
              nextDueAtMs: storedInteger(row.next_due, "work_order.next_due"),
            }),
      },
    };
  }

  function issueHold(
    item: SourceItemView,
    sourceOpen: boolean,
    records: RecordedWork | undefined,
  ) {
    if (item.kind !== "issue" || !sourceOpen) return {};
    const holds = records
      ? records.holdLabels(item.repositoryId)
      : repoHoldLabels(db, item.repositoryId);
    if (holds === null) return { holdPolicyInvalid: true as const };
    const holdLabel = matchedHoldLabel(item.labels, holds);
    return holdLabel ? { holdLabel } : {};
  }

  /** Which of these items the Hub has records of, read once for a whole list.
   * Most items of a tracker have none, and asking for each would cost seconds. */
  function recordedWork(
    workIds: readonly string[],
    includePublications: boolean,
  ) {
    const among = (ids: readonly string[]) =>
      sql`(SELECT value FROM json_each(${JSON.stringify(ids)}))`;
    const ids = (table: "attempt" | "offer") =>
      new Set(
        db
          .all<{ id: string }>(
            sql`SELECT DISTINCT work_id AS id FROM ${sql.raw(table)}
              WHERE p='work' AND work_id IN ${among(workIds)}`,
          )
          .map(({ id }) => id),
      );
    // One pass over what the lookup of a single pull request reads as well.
    const { number, effect } = openingsFor(isForLists(db));
    const opened = includePublications
      ? db.all<{ work_id: string; number: string | null }>(
          sql`SELECT e.work_id,${number} AS number FROM effect AS e WHERE ${effect}`,
        )
      : [];
    const openers = new Set(opened.map(({ work_id }) => work_id));
    const numbers = new Set(opened.map(({ number }) => number));
    const taken = includePublications ? everTaken(db) : undefined;
    const attempted = ids("attempt");
    const offered = ids("offer");
    const orders = db.all<{ id: string; target: string }>(
      sql`SELECT work_id AS id,target FROM work_order
        WHERE p='work' AND work_id IN ${among(workIds)}`,
    );
    const ordered = new Set(orders.map(({ id }) => id));
    const targets = [...workIds, ...orders.map(({ target }) => target)];
    const controlled = new Set(
      db
        .all<{ target: string }>(
          sql`SELECT DISTINCT target FROM control_request
            WHERE p='work' AND target IN ${among(targets)}`,
        )
        .map(({ target }) => target),
    );
    // One read of the hold labels for each repository of the list.
    const holdLabels = new Map<string, RepoHoldLabels>();
    return {
      holdLabels(repositoryId: string | null): RepoHoldLabels {
        if (!repositoryId) return repoHoldLabels(db, repositoryId);
        if (!holdLabels.has(repositoryId))
          holdLabels.set(repositoryId, repoHoldLabels(db, repositoryId));
        return holdLabels.get(repositoryId) ?? null;
      },
      attempted: (id: string) => attempted.has(id),
      ordered: (id: string) => ordered.has(id),
      offered: (id: string) => offered.has(id),
      controlled: (id: string) => controlled.has(id),
      /** Whether an attempt opened a pull request for it, or opened it, or one
       * was taken over. */
      published: (id: string) =>
        openers.has(id) ||
        taken?.has(id) === true ||
        (id.startsWith("pull:") &&
          numbers.has(id.slice(id.lastIndexOf(":") + 1))),
    };
  }

  type RecordedWork = ReturnType<typeof recordedWork>;

  /** A pull request also has the controls of the work that opened it. */
  function controlsOf(
    workId: string,
    target: string,
    nowMs: number,
    records: RecordedWork | undefined,
    published: boolean,
  ) {
    const isIdle =
      records &&
      !published &&
      !records.controlled(workId) &&
      !records.controlled(target);
    const controls = isIdle ? [] : blockingControls(db, workId, target, nowMs);
    return {
      controls,
      ...(controls.length ? { holds: workHolds(db, workId, nowMs) } : {}),
    };
  }

  /** Active Hub-written refusal hold for this work, including legacy `{}` rows. */
  function refusalHoldField(
    workId: string,
    records: RecordedWork | undefined,
  ): Pick<WorkItem, "refusalHold"> {
    if (
      (records && !records.controlled(workId)) ||
      lacks(db, workId, "refusalHold")
    )
      return {};
    const row = first<{
      request_id: string;
      attempt_no: bigint | null;
      refusal: string | null;
    }>(
      db,
      sql`SELECT request_id,
          json_extract(arguments,'$.attempt') AS attempt_no,
          json_extract(arguments,'$.refusal') AS refusal
        FROM control_request
        WHERE p='work' AND target=${workId} AND action='hold' AND actor='hub'
          AND request_id LIKE 'refused:%' AND disposition IS NULL
        ORDER BY rowid DESC LIMIT 1`,
    );
    if (!row) return {};
    const attempt =
      row.attempt_no !== null
        ? storedInteger(row.attempt_no, "refusal hold attempt", 1)
        : undefined;
    return {
      refusalHold: {
        requestId: row.request_id,
        ...(attempt !== undefined ? { attempt } : {}),
        reason: refusalMessage(row.refusal),
      },
    };
  }

  /** Whether an item of these repositories is open, and when it changed. */
  function findItem(
    { partition, item }: SourceItemRef,
    repositoryIds: readonly WorkRepository[],
  ) {
    const known = itemFacts(db)?.items.get(sourceKey(partition, item));
    if (known?.isListed)
      return workRepositoryContains(
        repositoryIds,
        partition,
        known.row.repo as string | null,
      )
        ? { open: known.open, changed: () => known.changed }
        : undefined;
    const found = first<{ open: bigint }>(
      db,
      sql`SELECT ${isOpen} AS open FROM source_item AS i
        WHERE i.p=${partition} AND i.item=${item} AND ${within(repositoryIds)}`,
    );
    return (
      found && {
        ...found,
        changed: () => sourceChangedAt(db, partition, item),
      }
    );
  }

  function load(
    workId: string,
    ref: SourceItemRef,
    sourceChangedMs: number,
    sourceOpen: boolean,
    repositoryIds: readonly WorkRepository[],
    records?: RecordedWork,
    managed?: PublicationLinks,
    sharedOpenings?: SharedPullOpenings,
  ): WorkItem | undefined {
    const item = sourceItem(ref.partition, ref.item);
    if (!item) return undefined;
    const nowMs = now();
    const has = (kind: Exclude<keyof RecordedWork, "holdLabels">) =>
      !records || records[kind](workId);
    const ordered = has("ordered") ? orderOf(workId) : undefined;
    const target = ordered?.target ?? workId;
    const newest = has("attempted")
      ? newestAttempt(db, workId, nowMs)
      : undefined;
    const running = newest?.attempt.terminal === null;
    const judgment = pullJudgment(db, item, nowMs);
    const published = managed?.has(workId) ?? has("published");
    const repair = roundView(
      db,
      workId,
      nowMs,
      { openings: sharedOpenings?.rounds, served },
      newest,
    );
    return {
      workId,
      item,
      open: sourceOpen || running,
      changedAtMs: Math.max(sourceChangedMs, newest?.grantedAtMs ?? 0),
      ...(judgment ? { pullJudgment: judgment } : {}),
      ...(sourceOpen && item.kind === "pull" ? failedReadOf(db, item) : {}),
      ...publicationFields(
        db,
        workId,
        item,
        nowMs,
        published,
        managed,
        sharedOpenings,
        judgment,
        {
          grantedAtMs: newest?.grantedAtMs,
          remaining: ordered?.order.remaining,
        },
        trackerKeysOf(item, repositoryIds),
      ),
      ...(repair ? { repair } : {}),
      ...(ordered ? { order: ordered.order } : {}),
      ...(newest ? { attempt: newest.attempt } : {}),
      ...askedRetryField(db, workId, sourceOpen, nowMs, ordered, newest),
      ...(has("offered") || ordered
        ? placement(workId, nowMs, ordered !== undefined, running)
        : {}),
      ...controlsOf(workId, target, nowMs, records, published),
      ...refusalHoldField(workId, records),
      ...issueHold(item, sourceOpen, records),
    };
  }

  /** `load` for a list. Its statements over many items pass over a damaged
   * write of this one, so it is told of here. */
  function shownItem(...args: Parameters<typeof load>) {
    if (isForLists(db) && hasUnreadWrite(db, args[0]))
      throw new HubStorageError("invalid-database", "invalid stored write");
    return load(...args);
  }

  const unreadChange = () =>
    new HubStorageError("invalid-database", "invalid stored item change");

  /** The work ID and last change of every item that is open at its source or
   * has an open attempt, and of those that closed since then, newest first. */
  function* candidates(
    repositoryIds: readonly WorkRepository[],
    closedSinceMs: number | undefined,
    search: CandidateFilter | undefined,
    selection: WorkListRead | undefined,
    groups: WorkGroups | undefined,
  ) {
    if (!repositoryIds.length) return { matching: [], revision: 0 };
    // A read by key lists every item it names and its caller orders them, so
    // the grouped attempt times are not needed to choose or order a page. The
    // caller reads the few times a page shows from its rows instead.
    const byRefs = selection?.refs !== undefined;
    const started = byRefs
      ? new Map<string, { work_id: string; granted_ms: bigint; open: bigint }>()
      : new Map(
          db
            .all<{ work_id: string; granted_ms: bigint; open: bigint }>(
              sql`SELECT work_id,MAX(granted_ms) AS granted_ms,MAX(terminal IS NULL) AS open
                FROM attempt WHERE p='work' GROUP BY work_id`,
            )
            .map((row) => [row.work_id, row]),
        );
    const running = byRefs
      ? []
      : [...started.values()]
          .filter(({ open }) => open === 1n)
          .flatMap(({ work_id }) => sourceItemOf(work_id) ?? []);
    const { source, allowed } = candidateWindow(
      running,
      closedSinceMs,
      selection,
      groups,
    );
    let revision = 0;
    const rows = db.all<{
      p: string;
      item: string;
      evidence_rev: bigint;
      changed: ChangeTime;
      open: bigint;
      repo: string;
      title: string | null;
      issue_key: string | null;
      pr_number: bigint | null;
      epic_id: string | null;
      may_link: bigint;
      priority: bigint | null;
      closed_ms: bigint | null;
      readiness_expires: bigint | null;
    }>(
      sql`SELECT i.p,i.item,i.evidence_rev,${changeField(db, search)},
          ${isOpen} AS open, i.repo,i.title,i.issue_key,i.pr_number,i.epic_id,i.priority,i.closed_ms,i.readiness_expires,
          ${search?.linkedIssueRepositories ? mayLinkIssues(search.linkedIssueRepositories) : sql`0`} AS may_link FROM ${source}
          WHERE ${within(repositoryIds)} AND ${allowed}`,
    );
    const listed = rows.flatMap(
      ({
        p,
        item,
        evidence_rev,
        changed,
        open,
        repo,
        title,
        issue_key,
        pr_number,
        epic_id,
        may_link,
        priority,
        closed_ms,
        readiness_expires,
      }) => {
        const ref = { partition: p, item };
        const workId = workIdOf(ref);
        if (
          workId === undefined ||
          (open === 1n && groups?.representedByPull.has(workId))
        )
          return [];
        revision = Math.max(
          revision,
          storedInteger(evidence_rev, "source_item.evidence_rev", 1),
        );
        if (
          search &&
          !search.matches(
            {
              partition: p,
              repositoryId: repo,
              ...(title === null ? {} : { title }),
              ...(issue_key === null ? {} : { issueKey: issue_key }),
              ...(epic_id === null ? {} : { epicId: epic_id }),
              ...(pr_number === null ? {} : { prNumber: Number(pr_number) }),
            },
            may_link === 1n,
          )
        )
          return [];
        return [
          {
            p,
            item,
            ref,
            workId,
            changed,
            sourceOpen: open === 1n,
            priority: priority === null ? null : Number(priority),
            prNumber: pr_number === null ? null : Number(pr_number),
            closedAtMs: closed_ms === null ? null : Number(closed_ms),
            readinessExpires: readiness_expires,
          },
        ];
      },
    );
    const changeOf = yield* changeReader(db, search, listed);
    const matching = [];
    for (const { p, item, changed, ...found } of listed) {
      const at = changeOf ? changeOf(p, item) : changed;
      const isUnread = isForLists(db) && isUnreadChange(at);
      const sourceChangedMs = storedInteger(
        (isUnread ? yield* lastHeard(db, { p, item }) : at) ?? 0,
        "item change",
      );
      const grantedMs = started.get(found.workId)?.granted_ms ?? 0;
      const changedAtMs = Math.max(sourceChangedMs, Number(grantedMs));
      matching.push({ ...found, isUnread, sourceChangedMs, changedAtMs });
    }
    matching.sort(
      (a, b) => b.changedAtMs - a.changedAtMs || (a.workId < b.workId ? -1 : 1),
    );
    return { matching, revision };
  }

  type Found =
    ReturnType<typeof candidates> extends Generator<void, infer T> ? T : never;
  type Candidate = Found["matching"][number];
  /** Latest attempt number supplies the projected time. The newest page in
   * storage instead starts from the maximum grant time of any attempt. */
  function selection(
    matching: readonly Candidate[],
    select: NonNullable<WorkListRead["select"]>,
    options: WorkListRead,
  ) {
    const nowMs = now();
    const positions = options.pickupPositions ? pickupPositions(db) : undefined;
    const grants = options.updatedTimes
      ? latestGrantTimes(
          db,
          matching.map(({ workId }) => workId),
        )
      : undefined;
    const newestRead = ({ ref, readinessExpires }: Candidate) => {
      if (readinessExpires === null || readinessExpires <= nowMs) return 0;
      return readable(
        db,
        () => {
          const item = sourceItem(ref.partition, ref.item);
          return item ? (pullJudgment(db, item, nowMs)?.checkedAtMs ?? 0) : 0;
        },
        () => 0,
      );
    };
    const byId = new Map(
      matching.map((candidate) => [candidate.workId, candidate]),
    );
    const { page, remaining } = select(
      matching.map((candidate, index) => ({
        ...candidate,
        ...(positions
          ? { pickupPosition: positions.get(candidate.workId) ?? null }
          : {}),
        updatedAtMs: grants
          ? Math.max(
              candidate.sourceChangedMs,
              grants[index] ?? 0,
              newestRead(candidate),
            )
          : candidate.changedAtMs,
      })),
    );
    return {
      // A damaged item keeps the time that chose its place on the page.
      items: page.flatMap(({ workId, updatedAtMs }) => {
        const found = byId.get(workId);
        return found ? [{ ...found, changedAtMs: updatedAtMs }] : [];
      }),
      remaining,
    };
  }

  function* prepareWorkItems(
    repositoryIds: readonly WorkRepository[],
    limit: number,
    closedSinceMs?: number,
    search?: CandidateFilter,
    options?: WorkListRead,
  ) {
    const scope = options?.groups;
    const groups =
      scope &&
      (yield* readWorkGroups(
        db,
        readRows,
        now(),
        repositoryIds,
        options.linkedRepositories,
        scope,
      ));
    const { matching, revision } = yield* candidates(
      repositoryIds,
      closedSinceMs,
      search,
      options,
      groups,
    );
    const overflow = options?.rejectOverflow && matching.length > limit;
    const selected =
      options?.select && !overflow
        ? selection(matching, options.select, options)
        : undefined;
    const shown = overflow ? [] : (selected?.items ?? matching.slice(0, limit));
    const workIds = shown.map(({ workId }) => workId);
    return {
      workIds,
      fields: {
        total: matching.length,
        revision,
        ...(groups && !options?.groups?.searchAll
          ? { groupCounts: groups.counts }
          : {}),
        ...(selected ? { remaining: selected.remaining } : {}),
      },
      records: () =>
        shown.length ? recordedWork(workIds, !options) : undefined,
      publications: () =>
        shown.length && options
          ? publicationLinks(readRows, workIds, isForLists(db))
          : undefined,
      links: (managed: PublicationLinks | undefined) =>
        managed && options
          ? linkedWork(
              readRows,
              shown.map(({ ref, workId }) => ({ ...ref, workId })),
              managed,
              options.linkedRepositories,
              isForLists(db),
            )
          : undefined,
      items(
        start: number,
        end: number,
        managed: PublicationLinks | undefined,
        records: ReturnType<typeof recordedWork> | undefined,
      ) {
        return shown
          .slice(start, end)
          .map((candidate) => {
            const { workId, ref, sourceChangedMs, sourceOpen } = candidate;
            const work = listed("list", candidate, () => {
              if (candidate.isUnread) throw unreadChange();
              return shownItem(
                workId,
                ref,
                sourceChangedMs,
                sourceOpen,
                repositoryIds,
                records,
                managed,
              );
            });
            const group =
              sourceOpen && groups ? groups.groupOf(workId) : undefined;
            return work && group ? { ...work, group } : work;
          })
          .filter((item) => item !== undefined);
      },
    };
  }

  /** One item while it belongs to one of these repositories. */
  function single(
    workId: string,
    repositoryIds: readonly WorkRepository[],
    read: (
      found: { readonly open: bigint; readonly changed: () => ChangeTime },
      ref: SourceItemRef,
    ) => WorkItem | undefined,
  ): WorkItem | undefined {
    const ref = sourceItemOf(workId);
    if (!ref) return undefined;
    return readQuery(() => {
      const found = findItem(ref, repositoryIds);
      return found && read(found, ref);
    });
  }

  /** When a listed item changed, or its place and what is damaged. */
  function shownChange(ref: SourceItemRef, changed: () => ChangeTime) {
    const changeMs = (at: ChangeTime) => storedInteger(at ?? 0, "item change");
    return readable<{ atMs: number; damage?: unknown }>(
      db,
      () => ({ atMs: changeMs(changed()) }),
      (damage) => ({
        atMs: changeMs(
          completeWorkRead(lastHeard(db, { p: ref.partition, item: ref.item })),
        ),
        damage,
      }),
    );
  }

  return {
    prepareWorkItems,
    /** Read what `workItem` and `linkedItems` ask for these items at once. */
    prepareItems: (workIds: readonly string[]) => prepareItems(db, workIds),
    /** Group one repository's opening effects by pull ID so a reader of many
     * pull requests in that repository shares one lookup. */
    openedPullsIn(forge: string, repository: string) {
      return readQuery(() => readOpenedPullsIn(db, forge, repository));
    },
    dashboardGroups(
      repositories: readonly WorkRepository[],
      linkedRepositories: readonly WorkRepository[],
      scope: WorkGroupScope,
    ) {
      return readWorkGroups(
        db,
        readRows,
        now(),
        repositories,
        linkedRepositories,
        scope,
      );
    },
    /** The work IDs with an open attempt, for a reader to keep its own of. */
    runningWork: () => readQuery(() => runningWork(db, now())),
    /** One item as work, in one of these repositories. Damage is an error. */
    workItem(
      workId: string,
      repositoryIds: readonly WorkRepository[],
      sharedOpenings?: SharedPullOpenings,
    ): WorkItem | undefined {
      return single(workId, repositoryIds, ({ open, changed }, ref) =>
        load(
          workId,
          ref,
          storedInteger(changed() ?? 0, "item change"),
          open === 1n,
          repositoryIds,
          undefined,
          undefined,
          sharedOpenings,
        ),
      );
    },

    /** Whether an item belongs to one of these repositories. Its plain columns
     * tell, so a count of such items is right beside any damage. */
    isWorkIn(workId: string, repositoryIds: readonly WorkRepository[]) {
      const ref = sourceItemOf(workId);
      return ref
        ? readQuery(() => findItem(ref, repositoryIds) !== undefined)
        : false;
    },

    /** The same for one row among others: a damaged item is `unreadable`. */
    listedItem: (
      workId: string,
      repositoryIds: readonly WorkRepository[],
    ): WorkItem | undefined =>
      single(workId, repositoryIds, ({ open, changed }, ref) => {
        const { atMs: changedAtMs, damage } = shownChange(ref, changed);
        const sourceOpen = open === 1n;
        return listed("item", { workId, ref, changedAtMs, sourceOpen }, () => {
          if (damage) throw damage;
          return shownItem(workId, ref, changedAtMs, sourceOpen, repositoryIds);
        });
      }),

    openWorkItems(
      repositoryIds: readonly WorkRepository[],
      limit: number,
      closedSinceMs?: number,
      search?: CandidateFilter,
      options?: WorkListRead,
    ): WorkItems {
      return readQuery(() => {
        const found = completeWorkRead(
          prepareWorkItems(
            repositoryIds,
            limit,
            closedSinceMs,
            search,
            options,
          ),
        );
        const managed = completeWorkRead(found.publications());
        const links = completeWorkRead(found.links(managed));
        return {
          ...found.fields,
          ...(links ? { links } : {}),
          items: found.items(0, found.workIds.length, managed, found.records()),
        };
      });
    },

    /** The links of an item to peers in these repositories. */
    linkedItems: (
      item: SourceItemRef,
      repositoryIds: readonly WorkRepository[],
    ): LinkedItems => readQuery(() => linkedItemsOf(db, item, repositoryIds)),

    approvalEvents: (ref: SourceItemRef) =>
      readQuery(() => approvalEventsOf(db, ref)),
  };
}
