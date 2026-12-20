// Scope: one row of work as a viewer reads it, the same one in a list, a detail,
// a snapshot and the feed. It shows a fact only when its source stated it, and
// an attempt's host and the items it is linked to only to whoever may see them.
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import type { ViewerAccess } from "../../core/viewer/ports.ts";
import type {
  RecoveredHubStorage,
  SourceItemView,
  WorkItem,
} from "../../storage/index.ts";
import {
  approvalFacts,
  blockersOf,
  linkTo,
  mergeSentences,
  mergeTargetOf,
  readinessOf,
  sourceEnd,
} from "./merge-facts.ts";
import { linkFacts } from "./work-links.ts";

type Row = ViewerRowUpdate;

/** A repository bound to this Hub, by its stable ID and its name. */
export interface BoundRepository {
  readonly repositoryId: string;
  /** `owner/name` in lower case, as grants name it. */
  readonly repoId: string;
}

const MAX_REASON = 256;
/** How an attempt ended is shown only while it is a short code. */
const SHORT_CODE = /^[a-z][a-z0-9:-]{0,63}$/;

const time = (atMs: number) =>
  Temporal.Instant.fromEpochMilliseconds(atMs).toString();

function stateOf(work: WorkItem, nowMs: number): Row["state"] {
  const { item, attempt, controls, order } = work;
  const open = attempt?.terminal === null;
  const ended = open ? undefined : sourceEnd(item);
  if (ended) return ended;
  if (controls.includes("stop")) return "stopped";
  if (open) return attempt.leaseExpiresAtMs > nowMs ? "running" : "checking";
  const readiness = readinessOf(work, nowMs);
  if (readiness) return readiness === "ready" ? "ready-to-merge" : readiness;
  if (controls.includes("hold")) return "waiting";
  if (work.offeredUntilMs !== undefined) return "queued";
  return order?.remaining === 0 ? "blocked" : "waiting";
}

/** Where the newest attempt stands. When its lease ends and how it ended are
 * details of the host that ran it, for a viewer who may see that host. */
function attemptText(
  { attempt }: WorkItem,
  nowMs: number,
  hostVisible: boolean,
): string[] {
  if (!attempt) return [];
  const { number, terminal, leaseExpiresAtMs } = attempt;
  if (terminal !== null)
    return [
      hostVisible && SHORT_CODE.test(terminal)
        ? `Attempt ${number} ended: ${terminal}.`
        : `Attempt ${number} ended.`,
    ];
  const lease = hostVisible ? ` at ${time(leaseExpiresAtMs)}` : "";
  if (leaseExpiresAtMs <= nowMs)
    return [`Attempt ${number} has no result, and its lease ended${lease}.`];
  return [
    hostVisible
      ? `Attempt ${number} is running; its lease ends${lease}.`
      : `Attempt ${number} is running.`,
  ];
}

const ENDED = {
  merged: "Merged at its source.",
  closed: "Closed at its source.",
} as const;

/** Why the work is where it is, for a person. */
function reasonOf(
  work: WorkItem,
  nowMs: number,
  hostVisible: boolean,
): string[] {
  const { attempt, controls, offeredUntilMs, order, item } = work;
  const idle = attempt?.terminal !== null;
  const ended = sourceEnd(item);
  return [
    ...(ended ? [ENDED[ended]] : []),
    ...(controls.includes("stop")
      ? ["Stopped until a person releases it."]
      : []),
    ...(controls.includes("hold") ? ["On hold."] : []),
    ...attemptText(work, nowMs, hostVisible),
    ...(offeredUntilMs === undefined
      ? []
      : [`Offered to a host until ${time(offeredUntilMs)}.`]),
    ...(idle && order?.remaining === 0 ? ["No attempts remain."] : []),
    ...mergeSentences(item, readinessOf(work, nowMs)),
    ...(attempt || offeredUntilMs !== undefined || ended || item.kind === "pull"
      ? []
      : ["No offer to a host is open."]),
  ];
}

/** As many whole sentences as fit, and `last` always. */
function fitted(sentences: readonly string[], last: string): string {
  let text = "";
  for (const sentence of sentences) {
    const longer = text ? `${text} ${sentence}` : sentence;
    if (longer.length + (last ? last.length + 1 : 0) > MAX_REASON) break;
    text = longer;
  }
  return [text, last].filter(Boolean).join(" ");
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

/** What a pull request's row says about merging it. */
function mergeRow(
  work: WorkItem,
  repoId: string,
  evidenceRevision: number,
  nowMs: number,
): Partial<Row> {
  const { item } = work;
  const target = mergeTargetOf(item, repoId, evidenceRevision);
  const readiness = readinessOf(work, nowMs);
  return {
    ...(target ? { mergeTarget: target } : {}),
    ...approvalFacts(item, target),
    ...(readiness
      ? {
          mergeReadiness: readiness,
          checking: readiness === "checking",
          readinessExpiresAtMs:
            readiness === "ready" ? item.readinessExpiresAtMs : null,
        }
      : {}),
  };
}

export interface WorkRowOptions {
  readonly storage: Pick<RecoveredHubStorage, "linkedItems">;
  readonly repositories: readonly BoundRepository[];
}

/** The rows of the repositories bound to this Hub. */
export function workRows({ storage, repositories }: WorkRowOptions) {
  const names = new Map(
    repositories.map(({ repositoryId, repoId }) => [repositoryId, repoId]),
  );
  const nameOf = ({ repositoryId }: SourceItemView) =>
    names.get(repositoryId ?? "");

  /** The stable IDs of the bound repositories the viewer may see. */
  const visible = (access: ViewerAccess, among?: readonly string[]) =>
    repositories
      .filter(
        ({ repoId }) =>
          access.repositories.includes(repoId) &&
          (among?.includes(repoId) ?? true),
      )
      .map(({ repositoryId }) => repositoryId);

  /** The row of work that the caller found within the viewer's repositories. */
  function rowOf(
    work: WorkItem,
    access: ViewerAccess,
    nowMs: number,
    lastSentence = "",
  ): Row | undefined {
    const { item, order, attempt } = work;
    const repoId = nameOf(item);
    if (!repoId) return undefined;
    const blockerKinds = [...blockersOf(work)];
    const hostVisible =
      attempt !== undefined && access.visibleHostIds.includes(attempt.hostId);
    const reason = fitted(reasonOf(work, nowMs, hostVisible), lastSentence);
    // A request to the Hub about this work names the revision it was judged at.
    const evidenceRevision = order?.evidenceRevision ?? item.evidenceRevision;
    return {
      workId: work.workId,
      repoId,
      ...facts(item),
      ...linkTo(work.workId, repoId),
      ...linkFacts(item, storage.linkedItems(item, visible(access)), nameOf),
      ...mergeRow(work, repoId, evidenceRevision, nowMs),
      state: stateOf(work, nowMs),
      evidenceRevision,
      updatedAtMs: work.changedAtMs,
      ...(reason ? { reason } : {}),
      ...(item.verification === "stale-unverified" ? { checking: true } : {}),
      ...(blockerKinds.length ? { blockerKinds } : {}),
      ...(hostVisible ? { hostId: attempt.hostId } : {}),
    };
  }

  return { names, nameOf, visible, rowOf };
}
