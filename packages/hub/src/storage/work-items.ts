// Scope: source items as work: each with its order, newest attempt, live offer
// and the holds and stops in force. A read names the repositories it may see
// first; an item outside them is found no more than one that does not exist.
import { matchedHoldLabel } from "@jig/protocol/hold-labels";
import { sql } from "drizzle-orm/sql";
import { first, type Queries, readQuery, storedInteger } from "./connection.ts";
import { type SkippedRunner, hostWord } from "./host.ts";
import { roundState, type RoundView } from "./drive-rounds.ts";
import { type FollowupState, followupState } from "./followup.ts";
import { linkedWork } from "./linked-work.ts";
import {
  type PublicationLinks,
  publicationLinks,
} from "./publication-links.ts";
import { completeWorkRead, type WorkReadRows } from "./work-read-rows.ts";
import {
  type AgentRun,
  agentRunOf,
  matchesOpeningBase,
  managedPulls,
  openedPullEffect,
  openedPullNumber,
  startedRepairRounds,
} from "./publication.ts";
import { pullJudgment } from "./pull-readiness.ts";
import { type Settlement, settlementOf } from "./pull-settlement.ts";
import { everTaken } from "./pull-takeover.ts";
import { type RepoHoldLabels, repoHoldLabels } from "./repo-hold-labels.ts";
import { keptEvents } from "./source-history.ts";
import { type DeclineReason, lastDecline } from "./offer-declines.ts";
import { sourceItemOperations } from "./source-items.ts";
import { standingUntil } from "./standing-merge.ts";
import { itemLinks } from "./source-links.ts";
import { type FailedRead, failedReadOf } from "./source-reads.ts";
import type {
  SourceItemRef,
  SourceItemView,
  SourceLink,
} from "./source-model.ts";
import { type WorkHold, workHolds } from "./controls-in-force.ts";
import { blockingControls } from "./work.ts";
import {
  newestAttempt,
  refusalMessage,
  type WorkAttempt,
} from "./work-attempt.ts";
import {
  isOpen,
  readWorkGroups,
  refsIn,
  within,
  workFromRefs,
  type WorkGroup,
  type WorkGroupCounts,
  type WorkGroupScope,
  type WorkGroups,
} from "./work-groups.ts";
import { sourceItemOf, workIdOf } from "./work-id.ts";

export type { WorkAttempt } from "./work-attempt.ts";

export interface WorkItem {
  readonly workId: string;
  readonly item: SourceItemView;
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
    readonly pickupPosition?: number;
    readonly evidenceRevision: number;
    readonly remaining: number;
    readonly nextDueAtMs?: number;
  };
  readonly attempt?: WorkAttempt;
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
  readonly baseChanged?: true;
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
  readonly autoMergeUntilMs?: number;
  /** The newest pull request that an attempt opened, once it has ended: this
   * item itself, or the one this issue led to. */
  readonly settled?: SettledPull;
  /** Only for a pull request that the Hub's own work opened. */
  readonly repair?: RoundView;
  /** Started repair rounds, measured only for a pull request opened here, and
   * the repositories that the hosts named. */
  readonly repairRounds?: {
    readonly count: number;
    readonly repoIds: readonly string[];
  };
}

export interface SettledPull {
  readonly prNumber: number;
  readonly settlement: Settlement;
  /** Only after a merge. */
  readonly followup?: FollowupState["kind"];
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

export interface WorkCandidate {
  readonly workId: string;
  readonly updatedAtMs: number;
  readonly priority: number | null;
  readonly prNumber: number | null;
  readonly closedAtMs: number | null;
}

interface WorkListRead {
  readonly linkedRepositories: readonly string[];
  readonly rejectOverflow?: boolean;
  readonly groups?: WorkGroupScope & {
    readonly selected: WorkGroup;
    /** Search needs counts after matching all the filters. */
    readonly searchAll: boolean;
  };
  readonly updatedTimes?: boolean;
  /** A query restricted to terminal workflow states cannot match source-open rows. */
  readonly endedOnly?: boolean;
  /** Select the page from fields whose viewer projection is already known. */
  readonly select?: (candidates: readonly WorkCandidate[]) => {
    readonly page: readonly WorkCandidate[];
    readonly remaining: number;
  };
}

/** Facts available before loading an item's history, links and work state. */
interface SearchableItem {
  readonly repositoryId: string;
  readonly title?: string;
  readonly issueKey?: string;
  readonly prNumber?: number;
  readonly epicId?: string;
}

interface CandidateFilter {
  readonly linkedIssueRepositories: readonly string[] | undefined;
  matches(item: SearchableItem, mayHaveLinkedIssues: boolean): boolean;
}

// Pulls may have an issue link from a dispatcher, without a source edge.
const mayLinkIssues = (repositories: readonly string[]) => {
  const visiblePeer = sql`peer.source_kind='issue' AND peer.repo IN
    (SELECT value FROM json_each(${JSON.stringify(repositories)}))`;
  return sql`(i.source_kind='pull' OR EXISTS (
    SELECT 1 FROM item_edge e JOIN source_item peer ON peer.p=e.peer_p AND peer.item=e.peer
      WHERE e.p=i.p AND e.item=i.item AND e.relation<>'blocked-by' AND ${visiblePeer}
    UNION ALL
    SELECT 1 FROM item_edge e JOIN source_item peer ON peer.p=e.p AND peer.item=e.item
      WHERE e.peer_p=i.p AND e.peer=i.item AND e.relation<>'blocked-by' AND ${visiblePeer}
  ))`;
};

/** When the source last changed the item, or when the Hub last heard of it if
 * the source gave no time. */
const changedMs = sql`(SELECT MAX(COALESCE(NULLIF(json_extract(e.body,'$.sourceUpdatedAtMs'),0),e.occurred_ms))
  FROM event_record AS e WHERE e.p=i.p AND e.entity=i.item
    AND e.family IN ('trusted-confirmation','connector-hint'))`;

function candidateGroup(
  scope: WorkListRead["groups"],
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

function candidateWindow(
  running: readonly SourceItemRef[],
  closedSinceMs: number | undefined,
  selection: WorkListRead | undefined,
  groups: WorkGroups | undefined,
) {
  const scope = selection?.groups;
  const groupRefs = candidateGroup(scope, groups);
  const open = selection?.endedOnly
    ? sql`0`
    : groupRefs
      ? sql`${isOpen} AND ${refsIn(groupRefs.values())}`
      : isOpen;
  const includeEnded = !scope || scope.selected === "active";
  const source =
    groupRefs && closedSinceMs === undefined
      ? workFromRefs(
          new Map([
            ...groupRefs,
            ...(includeEnded ? running : []).map(
              (ref) => [workIdOf(ref) ?? "", ref] as const,
            ),
          ]).values(),
        )
      : sql`source_item AS i`;
  const ended = includeEnded
    ? sql`NOT ${isOpen} AND (i.closed_ms>=${closedSinceMs ?? null} OR ${refsIn(running)})`
    : sql`0`;
  return { source, allowed: sql`((${open}) OR (${ended}))` };
}

export function workItemOperations(
  db: Queries,
  now: () => number,
  readRows: WorkReadRows = (query) => db.all(query),
) {
  const { sourceItem } = sourceItemOperations(db);

  function openOffer(workId: string, nowMs: number) {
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
    const row = first<{
      target: string;
      evidence_rev: bigint;
      remaining: bigint;
      next_due: bigint | null;
      base_refusal: string | null;
      waiting_stage: string | null;
      pickup_position: bigint | null;
    }>(
      db,
      sql`SELECT target,evidence_rev,remaining,next_due,
        coalesce(json_extract(eligibility,'$.baseRefusal'),json_extract(eligibility,'$.dispatchBaseRefusal')) AS base_refusal,
        json_extract(eligibility,'$.waitingStage') AS waiting_stage,
        json_extract(eligibility,'$.pickupPosition') AS pickup_position FROM work_order WHERE p='work' AND work_id=${workId}`,
    );
    if (!row) return undefined;
    return {
      target: row.target,
      order: {
        ...(row.base_refusal ? { baseRefusal: row.base_refusal } : {}),
        ...(row.waiting_stage ? { waitingStage: row.waiting_stage } : {}),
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

  function settledPull(
    ref: SourceItemRef,
    nowMs: number,
    managed?: { readonly pullId: string },
  ): SettledPull | undefined {
    const pullId = (managed ?? managedPulls(db, ref).at(-1))?.pullId;
    const pull = pullId === undefined ? undefined : sourceItemOf(pullId);
    const settlement = pull && settlementOf(db, pull);
    if (!pullId || !settlement || settlement.outcome === "reopened")
      return undefined;
    const followup = followupState(db, pullId, nowMs)?.kind;
    return {
      prNumber: Number(pullId.split(":").at(-1)),
      settlement,
      ...(followup ? { followup } : {}),
    };
  }

  /** What only a pull request has: a base that moved, and a switch in force. */
  function pullState(
    workId: string,
    ref: SourceItemRef,
    { approval }: SourceItemView,
    nowMs: number,
    managed?: readonly { readonly hostId?: string; readonly repoId: string }[],
  ): Pick<WorkItem, "autoMergeUntilMs" | "baseChanged" | "repairRounds"> {
    const autoMergeUntilMs = standingUntil(db, workId, nowMs);
    const baseChanged =
      approval && !matchesOpeningBase(db, ref, approval.baseRef);
    const repoIds = managed
      ? managed.flatMap(({ hostId, repoId }) =>
          hostId === undefined ? [] : [repoId],
        )
      : managedPulls(db, ref).flatMap(({ attempt, repoId }) =>
          attempt === undefined ? [] : [repoId],
        );
    return {
      ...(autoMergeUntilMs === undefined ? {} : { autoMergeUntilMs }),
      ...(baseChanged ? { baseChanged: true } : {}),
      ...(repoIds.length
        ? {
            repairRounds: {
              count: startedRepairRounds(db, workId).count,
              repoIds,
            },
          }
        : {}),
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
    const opened = includePublications
      ? db.all<{ work_id: string; number: string | null }>(
          sql`SELECT e.work_id,${openedPullNumber} AS number FROM effect AS e WHERE ${openedPullEffect}`,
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

  const repairOf = (
    repair: NonNullable<ReturnType<typeof roundState>>,
  ): NonNullable<WorkItem["repair"]> => ({
    rounds: repair.rounds,
    decision: repair.decision,
    ...(repair.reviewExpiresAtMs === undefined
      ? {}
      : { reviewExpiresAtMs: repair.reviewExpiresAtMs }),
    ...(repair.reviewPermissionSkipped
      ? { reviewPermissionSkipped: true }
      : {}),
    ...(repair.newest ? { newest: repair.newest } : {}),
  });

  /** Active Hub-written refusal hold for this work, including legacy `{}` rows. */
  function refusalHoldField(
    workId: string,
    records: RecordedWork | undefined,
  ): Pick<WorkItem, "refusalHold"> {
    if (records && !records.controlled(workId)) return {};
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

  function load(
    workId: string,
    ref: SourceItemRef,
    sourceChangedMs: number,
    sourceOpen: boolean,
    records?: RecordedWork,
    managed?: PublicationLinks,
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
    const repair = roundState(db, workId, nowMs);
    return {
      workId,
      item,
      open: sourceOpen || running,
      changedAtMs: Math.max(sourceChangedMs, newest?.grantedAtMs ?? 0),
      ...(judgment ? { pullJudgment: judgment } : {}),
      ...(sourceOpen && item.kind === "pull" ? failedReadOf(db, item) : {}),
      ...publicationFields(workId, item, nowMs, published, managed),
      ...(repair ? { repair: repairOf(repair) } : {}),
      ...(ordered ? { order: ordered.order } : {}),
      ...(newest ? { attempt: newest.attempt } : {}),
      ...(has("offered") || ordered
        ? placement(workId, nowMs, ordered !== undefined, running)
        : {}),
      ...controlsOf(workId, target, nowMs, records, published),
      ...refusalHoldField(workId, records),
      ...issueHold(item, sourceOpen, records),
    };
  }

  function publicationFields(
    workId: string,
    item: SourceItemView,
    nowMs: number,
    published: boolean,
    managed: PublicationLinks | undefined,
  ) {
    const links = managed ? (managed.get(workId) ?? []) : undefined;
    const opened = links?.at(-1);
    const settled = (links ? opened !== undefined : published)
      ? settledPull(item, nowMs, opened)
      : undefined;
    return {
      ...(item.kind === "pull"
        ? pullState(workId, item, item, nowMs, links)
        : {}),
      ...(settled ? { settled } : {}),
    };
  }

  /** The work ID and last change of every item that is open at its source or
   * has an open attempt, and of those that closed since then, newest first. */
  function candidates(
    repositoryIds: readonly string[],
    closedSinceMs: number | undefined,
    search: CandidateFilter | undefined,
    selection: WorkListRead | undefined,
    groups: WorkGroups | undefined,
  ) {
    if (!repositoryIds.length) return { matching: [], revision: 0 };
    const started = new Map(
      db
        .all<{ work_id: string; granted_ms: bigint; open: bigint }>(
          sql`SELECT work_id,MAX(granted_ms) AS granted_ms,MAX(terminal IS NULL) AS open
            FROM attempt WHERE p='work' GROUP BY work_id`,
        )
        .map((row) => [row.work_id, row]),
    );
    const running = [...started.values()]
      .filter(({ open }) => open === 1n)
      .flatMap(({ work_id }) => sourceItemOf(work_id) ?? []);
    const { source, allowed } = candidateWindow(
      running,
      closedSinceMs,
      selection,
      groups,
    );
    let revision = 0;
    const matching = db
      .all<{
        p: string;
        item: string;
        evidence_rev: bigint;
        changed: bigint | null;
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
        sql`SELECT i.p,i.item,i.evidence_rev,${search ? sql`NULL` : changedMs} AS changed,
          ${isOpen} AS open, i.repo,i.title,i.issue_key,i.pr_number,i.epic_id,i.priority,i.closed_ms,i.readiness_expires,
          ${search?.linkedIssueRepositories ? mayLinkIssues(search.linkedIssueRepositories) : sql`0`} AS may_link FROM ${source}
          WHERE ${within(repositoryIds)} AND ${allowed}`,
      )
      .flatMap(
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
          const sourceChangedMs = storedInteger(
            (search ? sourceChange(ref) : changed) ?? 0,
            "item change",
          );
          const grantedMs = started.get(workId)?.granted_ms ?? 0;
          const changedAtMs = Math.max(sourceChangedMs, Number(grantedMs));
          const sourceOpen = open === 1n;
          return [
            {
              ref,
              workId,
              sourceChangedMs,
              changedAtMs,
              sourceOpen,
              priority: priority === null ? null : Number(priority),
              prNumber: pr_number === null ? null : Number(pr_number),
              closedAtMs: closed_ms === null ? null : Number(closed_ms),
              readinessExpires: readiness_expires,
            },
          ];
        },
      )
      .sort(
        (a, b) =>
          b.changedAtMs - a.changedAtMs || (a.workId < b.workId ? -1 : 1),
      );
    return { matching, revision };
  }

  function sourceChange({ partition, item }: SourceItemRef) {
    return first<{ changed: bigint | null }>(
      db,
      sql`SELECT ${changedMs} AS changed FROM source_item AS i
        WHERE i.p=${partition} AND i.item=${item}`,
    )?.changed;
  }

  type Candidate = ReturnType<typeof candidates>["matching"][number];
  /** Latest attempt number supplies the projected time. The newest page in
   * storage instead starts from the maximum grant time of any attempt. */
  function selection(
    matching: readonly Candidate[],
    select: NonNullable<WorkListRead["select"]>,
    updatedTimes: boolean | undefined,
  ) {
    const nowMs = now();
    const grants = updatedTimes
      ? new Map(
          db
            .all<{ work_id: string; granted_ms: bigint }>(sql`
          SELECT work_id,granted_ms FROM attempt AS a WHERE a.p='work'
          AND attempt_no=(SELECT MAX(attempt_no) FROM attempt
            WHERE p=a.p AND work_id=a.work_id)`)
            .map(({ work_id, granted_ms }) => [work_id, Number(granted_ms)]),
        )
      : undefined;
    const newestRead = ({ ref, readinessExpires }: Candidate) => {
      if (readinessExpires === null || readinessExpires <= nowMs) return 0;
      const item = sourceItem(ref.partition, ref.item);
      return item ? (pullJudgment(db, item, nowMs)?.checkedAtMs ?? 0) : 0;
    };
    const byId = new Map(
      matching.map((candidate) => [candidate.workId, candidate]),
    );
    const { page, remaining } = select(
      matching.map((candidate) => ({
        ...candidate,
        updatedAtMs: grants
          ? Math.max(
              candidate.sourceChangedMs,
              grants.get(candidate.workId) ?? 0,
              newestRead(candidate),
            )
          : candidate.changedAtMs,
      })),
    );
    return {
      items: page.flatMap(({ workId }) => byId.get(workId) ?? []),
      remaining,
    };
  }

  function* prepareWorkItems(
    repositoryIds: readonly string[],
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
    const { matching, revision } = candidates(
      repositoryIds,
      closedSinceMs,
      search,
      options,
      groups,
    );
    const overflow = options?.rejectOverflow && matching.length > limit;
    const selected =
      options?.select && !overflow
        ? selection(matching, options.select, options.updatedTimes)
        : undefined;
    const shown = overflow ? [] : (selected?.items ?? matching.slice(0, limit));
    const workIds = shown.map(({ workId }) => workId);
    return {
      count: shown.length,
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
          ? publicationLinks(readRows, workIds)
          : undefined,
      links: (managed: PublicationLinks | undefined) =>
        managed && options
          ? linkedWork(
              readRows,
              shown.map(({ ref, workId }) => ({ ...ref, workId })),
              managed,
              options.linkedRepositories,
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
          .map(({ workId, ref, sourceChangedMs, sourceOpen }) => {
            const work = load(
              workId,
              ref,
              sourceChangedMs,
              sourceOpen,
              records,
              managed,
            );
            const group =
              sourceOpen && groups ? groups.groupOf(workId) : undefined;
            return work && group ? { ...work, group } : work;
          })
          .filter((item) => item !== undefined);
      },
    };
  }

  return {
    prepareWorkItems,
    dashboardGroups(
      repositories: readonly string[],
      linkedRepositories: readonly string[],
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
    /** One item as work, while it belongs to one of these repositories. */
    workItem(
      workId: string,
      repositoryIds: readonly string[],
    ): WorkItem | undefined {
      const ref = sourceItemOf(workId);
      if (!ref) return undefined;
      return readQuery(() => {
        const found = first<{ changed: bigint | null; open: bigint }>(
          db,
          sql`SELECT ${changedMs} AS changed,${isOpen} AS open FROM source_item AS i
            WHERE i.p=${ref.partition} AND i.item=${ref.item} AND ${within(repositoryIds)}`,
        );
        return (
          found &&
          load(
            workId,
            ref,
            storedInteger(found.changed ?? 0, "item change"),
            found.open === 1n,
          )
        );
      });
    },

    openWorkItems(
      repositoryIds: readonly string[],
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
          items: found.items(0, found.count, managed, found.records()),
        };
      });
    },

    /** The links of an item to peers in these repositories. */
    linkedItems(
      { partition, item }: SourceItemRef,
      repositoryIds: readonly string[],
    ): LinkedItems {
      return readQuery(() => {
        const links: LinkedItem[] = [];
        let unseenBlocker = false;
        for (const link of itemLinks(db, partition, item)) {
          const peer = sourceItem(link.peer.partition, link.peer.item);
          if (peer?.repositoryId && repositoryIds.includes(peer.repositoryId))
            links.push({ ...link, peer });
          else if (
            link.relation === "blocked-by" &&
            link.direction !== "incoming"
          )
            unseenBlocker = true;
        }
        const ref = { partition, item };
        const id = workIdOf(ref);
        const published = managedPulls(db, ref).flatMap(
          ({ workId, attempt, pullId, hostId, repoId }): PublishedLink[] => {
            const agentRun =
              attempt === undefined
                ? undefined
                : agentRunOf(db, workId, attempt);
            const other = sourceItemOf(id === pullId ? workId : pullId);
            const peer = other && sourceItem(other.partition, other.item);
            return peer?.repositoryId &&
              repositoryIds.includes(peer.repositoryId)
              ? [
                  {
                    peer,
                    repoId,
                    ...(hostId === undefined ? {} : { hostId }),
                    ...(agentRun ? { agentRun } : {}),
                  },
                ]
              : [];
          },
        );
        return { links, unseenBlocker, published };
      });
    },

    /** The approval events kept for a pull request, oldest first. They are not
     * `whole` once one that its current report names has been trimmed. */
    approvalEvents({ partition, item }: SourceItemRef) {
      return readQuery(() => {
        const kept = keptEvents(
          db,
          { partition, target: item },
          "forge-history",
        );
        const reported = db.all<{ event_id: string }>(
          sql`SELECT json_extract(e.value,'$.eventId') AS event_id
            FROM (SELECT details FROM observation WHERE p=${partition} AND source='forge'
              AND event_id=${`trusted:${item}`} ORDER BY revision DESC LIMIT 1) AS o,
            json_each(o.details,'$.observation.approvalEvidence.events') AS e`,
        );
        return {
          events: [...kept.values()]
            .filter((event) => !("eventKind" in event))
            .sort((a, b) => a.occurredAtMs - b.occurredAtMs),
          whole: reported.every(({ event_id }) => kept.has(event_id)),
        };
      });
    },
  };
}
