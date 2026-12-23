/**
 * What a round's gate observed, for the drive's round records
 * (`../state/round-records.ts`). It is read from the status report alone, so
 * it costs no read of its own, and a fact the gate did not settle is `null`
 * with the reason beside it.
 */
import type {
  RoundFact,
  RoundGap,
  RoundObservation,
} from "../state/round-records.ts";
import type { UnresolvedThread } from "./evidence.ts";
import type { StatusReport } from "./status-report.ts";
import {
  asCommentRecord,
  isDriveReply,
  isTransparentComment,
  openThreadVersions,
} from "./thread-evidence.ts";

/** A fact the gate settled, or why it did not. */
type Reading<T> = { value: T } | { gap: RoundGap };

/** The comment id a review comment's URL ends in. */
const COMMENT_ID = /#discussion_r(\d+)$/;

function commentId(comment: Record<string, unknown> | null): number | null {
  const url = comment?.url;
  const id = typeof url === "string" ? COMMENT_ID.exec(url)?.[1] : undefined;
  return id === undefined ? null : Number(id);
}

/** The comments of the open threads: every id, and which of them are no review comment. */
export interface OpenComments {
  ids: number[];
  replies: number[];
}

/** One comment's id, and whether it is no review comment. A thread's opening comment always is one. */
function openComment(
  raw: unknown,
  index: number,
): { id: number | null; reply: boolean } {
  const comment = asCommentRecord(raw);
  return {
    id: commentId(comment),
    reply:
      index > 0 &&
      comment !== null &&
      (isDriveReply(comment) || isTransparentComment(comment)),
  };
}

/** The comments on the open threads, or why they are not known: a thread may hold more comments than one read returns. */
function openComments(
  threads: readonly UnresolvedThread[],
): OpenComments | RoundGap {
  if (threads.some((t) => t.commentsTruncated === true)) return "truncated";
  const found: OpenComments = { ids: [], replies: [] };
  for (const t of threads) {
    if (!Array.isArray(t.comments)) return "not-read";
    for (const { id, reply } of t.comments.map((comment, index) =>
      openComment(comment, index),
    )) {
      if (id === null) return "not-read";
      found.ids.push(id);
      if (reply) found.replies.push(id);
    }
  }
  return found;
}

/** What the report keeps of the open threads' identities. */
export function openThreadFacts(
  threads: UnresolvedThread[],
): Pick<
  StatusReport,
  "openThreadKeys" | "openThreadVersions" | "openThreadComments"
> {
  return {
    openThreadKeys: threads
      .map((t) => String(t.threadId))
      .sort((a, b) => a.localeCompare(b)),
    openThreadVersions: openThreadVersions(threads),
    openThreadComments: openComments(threads),
  };
}

/** Whether a check or commit status on the head was failing. A hold's own sentinel (`held:`) is no failure: the checks behind it have no verdict yet. */
function buildFailed(ci: string): Reading<boolean> {
  if (ci.startsWith("failing:")) return { value: true };
  if (ci === "green") return { value: false };
  return {
    gap: ci === "" || ci.startsWith("unknown:") ? "not-read" : "unsettled",
  };
}

function conflict(mergeable: string): Reading<boolean> {
  if (mergeable === "CONFLICTING") return { value: true };
  if (mergeable === "MERGEABLE") return { value: false };
  return { gap: mergeable === "" ? "not-read" : "unsettled" };
}

const known = <T>(value: T | null): Reading<T> =>
  value === null ? { gap: "not-read" } : { value };

/** The report's reading of the round that is starting. */
export function roundObservation(report: StatusReport): RoundObservation {
  const comments = report.openThreadComments;
  const facts = {
    newComments:
      typeof comments === "string" ? { gap: comments } : { value: comments },
    unresolved: known(report.threadsOpen),
    buildFailed: buildFailed(report.ci),
    conflict: conflict(report.mergeable),
  } satisfies Record<RoundFact, Reading<unknown>>;
  const observed = <T>(fact: Reading<T>): T | null =>
    "value" in fact ? fact.value : null;
  const read = observed<OpenComments>(facts.newComments);
  return {
    head: report.apiHead,
    comments: read?.ids ?? null,
    replies: read?.replies ?? [],
    unresolved: observed(facts.unresolved),
    buildFailed: observed(facts.buildFailed),
    conflict: observed(facts.conflict),
    ...(report.roundGrounds === null || report.roundGrounds.length === 0
      ? {}
      : { grounds: report.roundGrounds }),
    gaps: Object.fromEntries(
      Object.entries(facts).flatMap(([fact, reading]) =>
        "gap" in reading ? [[fact, reading.gap]] : [],
      ),
    ),
  };
}
