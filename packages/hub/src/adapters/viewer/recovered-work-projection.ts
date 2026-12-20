// Scope: `work.show` and `work.list` over the recovered storage. The viewer's
// repositories are settled before anything is read, so a hidden item gives the
// answer of an absent one and is in no page and no count.
import {
  refuse,
  succeed,
  type ViewerAccess,
  type ViewerProjection,
} from "../../core/viewer/ports.ts";
import type {
  RecoveredHubStorage,
  SourceItemView,
  WorkItem,
} from "../../storage/index.ts";

type WorkReads = Pick<ViewerProjection, "work.list" | "work.show">;
type Reply<N extends keyof WorkReads> = Extract<
  Awaited<ReturnType<WorkReads[N]>>,
  { ok: true }
>["value"];
type Row = Reply<"work.show">["row"];
type ApprovalHistory = Reply<"work.show">["approvalHistory"];

/** A repository bound to this Hub, by its stable ID and its name. */
export interface BoundRepository {
  readonly repositoryId: string;
  /** `owner/name` in lower case, as grants name it. */
  readonly repoId: string;
}

export interface RecoveredWorkProjectionOptions {
  readonly storage: Pick<
    RecoveredHubStorage,
    "workItem" | "openWorkItems" | "approvalEvents"
  >;
  readonly repositories: readonly BoundRepository[];
  readonly now: () => number;
}

const PAGE = 50;
const MAX_EVENTS = 64;
const MAX_REASON = 256;
/** How an attempt ended is shown only while it is a short code. */
const SHORT_CODE = /^[a-z][a-z0-9:-]{0,63}$/;

const time = (atMs: number) =>
  Temporal.Instant.fromEpochMilliseconds(atMs).toString();

const sourceEnd = ({ kind, state, closedAtMs, workflow }: SourceItemView) => {
  if (kind === "pull")
    return state === "merged" || state === "closed" ? state : undefined;
  return state === "closed" ||
    closedAtMs !== null ||
    workflow === "done" ||
    workflow === "cancelled"
    ? "closed"
    : undefined;
};

function stateOf(work: WorkItem, nowMs: number): Row["state"] {
  const { item, attempt, controls, order } = work;
  const open = attempt?.terminal === null;
  const ended = open ? undefined : sourceEnd(item);
  if (ended) return ended;
  if (controls.includes("stop")) return "stopped";
  if (open) return attempt.leaseExpiresAtMs > nowMs ? "running" : "checking";
  if (controls.includes("hold")) return "waiting";
  if (work.offeredUntilMs !== undefined) return "queued";
  return order?.remaining === 0 ? "blocked" : "waiting";
}

function attemptText({ attempt }: WorkItem, nowMs: number): string[] {
  if (!attempt) return [];
  const { number, terminal, leaseExpiresAtMs } = attempt;
  if (terminal !== null)
    return [
      SHORT_CODE.test(terminal)
        ? `Attempt ${number} ended: ${terminal}.`
        : `Attempt ${number} ended.`,
    ];
  const lease = time(leaseExpiresAtMs);
  return [
    leaseExpiresAtMs > nowMs
      ? `Attempt ${number} is running; its lease ends at ${lease}.`
      : `Attempt ${number} has no result, and its lease ended at ${lease}.`,
  ];
}

/** Why the work is where it is, for a person. */
function reasonOf(work: WorkItem, nowMs: number): string[] {
  const { attempt, controls, offeredUntilMs, order, item } = work;
  const idle = attempt?.terminal !== null;
  return [
    ...(controls.includes("stop")
      ? ["Stopped until a person releases it."]
      : []),
    ...(controls.includes("hold") ? ["On hold."] : []),
    ...attemptText(work, nowMs),
    ...(offeredUntilMs === undefined
      ? []
      : [`Offered to a host until ${time(offeredUntilMs)}.`]),
    ...(idle && order?.remaining === 0 ? ["No attempts remain."] : []),
    ...(attempt || offeredUntilMs !== undefined || sourceEnd(item)
      ? []
      : ["No offer to a host is open."]),
  ];
}

/** The facts the source stated. A field it never reported is left out, so a
 * reader can tell it from one the source reported as empty. */
function facts(item: SourceItemView): Partial<Row> {
  const { presence } = item;
  const known = <T>(name: string, value: T | null, field = name) =>
    value === null ? {} : { [field]: value };
  const nullable = <T>(name: string, value: T | null) =>
    value !== null || presence[name] === "null" ? { [name]: value } : {};
  const list = (name: string, values: readonly string[]) =>
    presence[name] === "absent" || presence[name] === undefined
      ? {}
      : { [name]: values };
  return {
    ...known("title", item.title),
    ...known("prNumber", item.prNumber),
    ...known("issueKey", item.issueKey),
    ...known("workflowState", item.workflow),
    ...nullable("priority", item.priority),
    ...nullable("epicId", item.epicId),
    ...nullable("parentIssueId", item.parentId),
    ...nullable("closedAtMs", item.closedAtMs),
    ...nullable("assignee", item.assignee),
    ...known("author", item.author),
    ...known("isDraft", item.isDraft),
    ...known("commentCount", item.commentCount),
    ...known("unresolvedThreadCount", item.unresolvedThreadCount),
    ...known("mergeableState", item.mergeableState),
    ...known("ciStatus", item.ciStatus),
    ...known("additions", item.additions),
    ...known("deletions", item.deletions),
    ...known("changedFiles", item.changedFiles),
    ...(item.kind === "issue"
      ? list("issueLabels", item.labels)
      : {
          ...list("pullLabels", item.labels),
          ...list("requestedReviewers", item.requestedReviewers),
        }),
  };
}

function rowOf(
  work: WorkItem,
  repoId: string,
  access: ViewerAccess,
  nowMs: number,
  reason = reasonOf(work, nowMs),
): Row {
  const { item, order, attempt, controls } = work;
  const blockerKinds = [
    ...(controls.includes("stop") ? ["stopped" as const] : []),
    ...(controls.includes("hold") ? ["hold" as const] : []),
  ];
  const text = reason.join(" ").slice(0, MAX_REASON);
  return {
    workId: work.workId,
    repoId,
    ...facts(item),
    state: stateOf(work, nowMs),
    // A request to the Hub about this work names the revision it was judged at.
    evidenceRevision: order?.evidenceRevision ?? item.evidenceRevision,
    updatedAtMs: work.changedAtMs,
    ...(text ? { reason: text } : {}),
    ...(item.verification === "stale-unverified" ? { checking: true } : {}),
    ...(blockerKinds.length ? { blockerKinds } : {}),
    ...(attempt && access.visibleHostIds.includes(attempt.hostId)
      ? { hostId: attempt.hostId }
      : {}),
  };
}

export function createRecoveredWorkProjection({
  storage,
  repositories,
  now,
}: RecoveredWorkProjectionOptions) {
  const names = new Map(
    repositories.map(({ repositoryId, repoId }) => [repositoryId, repoId]),
  );

  /** The stable IDs of the bound repositories the viewer may see. */
  const visible = (access: ViewerAccess, among?: readonly string[]) =>
    repositories
      .filter(
        ({ repoId }) =>
          access.repositories.includes(repoId) &&
          (among?.includes(repoId) ?? true),
      )
      .map(({ repositoryId }) => repositoryId);

  const nameOf = ({ repositoryId }: SourceItemView) =>
    names.get(repositoryId ?? "");

  function approvalHistory(item: SourceItemView): ApprovalHistory {
    const { approval } = item;
    if (!approval) return undefined;
    const events = storage.approvalEvents(item);
    return {
      baseRef: approval.baseRef,
      forgeDecision: approval.decision,
      coverage:
        events.length > MAX_EVENTS && item.historyCoverage === "complete"
          ? "partial"
          : item.historyCoverage,
      events: events.slice(-MAX_EVENTS),
    } as ApprovalHistory;
  }

  const reads: WorkReads = {
    "work.show"({ workId }, { access }) {
      const work = storage.workItem(workId, visible(access));
      const repoId = work && nameOf(work.item);
      if (!repoId)
        return refuse("not-found", "No such work is visible to the viewer.");
      const nowMs = now();
      const { item, attempt } = work;
      const history = approvalHistory(item);
      return succeed({
        row: rowOf(work, repoId, access, nowMs, [
          ...reasonOf(work, nowMs),
          // The contract has no field for the coverage of an issue's history.
          ...(history ? [] : [`History coverage: ${item.historyCoverage}.`]),
        ]),
        ...(history ? { approvalHistory: history } : {}),
        activeAttempt: attempt?.terminal === null ? attempt.number : null,
      });
    },

    /** One page of the newest open work. There is no next page yet, and a
     * filter or order this list does not have is refused, never ignored. */
    "work.list"({ limit = PAGE, pageCursor, sort, filter }, { access }) {
      if (pageCursor !== undefined)
        return refuse("cursor-invalid", "This list has one page.");
      const { repoIds, ...others } = filter ?? {};
      if (sort || Object.keys(others).length)
        return refuse("invalid-request", "This list has no such filter.");
      const found = storage.openWorkItems(visible(access, repoIds), limit);
      const nowMs = now();
      return succeed({
        items: found.items.flatMap((work) => {
          const repoId = nameOf(work.item);
          return repoId ? [rowOf(work, repoId, access, nowMs)] : [];
        }),
        page: {
          limit,
          nextCursor: null,
          hasMore: found.total > limit,
          watermarkRevision: found.revision,
          totalEstimate: found.total,
        },
      });
    },
  };

  return {
    ...reads,
    /** The repository some work belongs to, or undefined when none is bound. */
    repositoryOf(workId: string): string | undefined {
      const work = storage.workItem(workId, [...names.keys()]);
      return work && nameOf(work.item);
    },
  };
}
