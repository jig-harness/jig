/**
 * Parked review threads rebuilt from the hub's copy of an open pull request
 * (`reviewComment:<id>` and `thread:<id>` with `rootCommentId`).
 *
 * A thread is served only when the copy holds the pull request whole
 * (`reviewCommentsHeld: true`, `threadInventory` present, not held at its
 * limits), every review comment in the copy reads cleanly, the thread's root
 * comment is present, and every comment in the thread has a vouched author
 * association (`OWNER`, `MEMBER`, `COLLABORATOR`) or is an app bot (`[bot]`).
 * Any thread holding a non-bot comment with an untrusted association in the
 * hub's copy is omitted so the host reads that thread directly on the forge.
 */
import { VOUCHED_ASSOCIATIONS } from "../../shared/author-association.ts";
import { isAppBotLogin } from "../../shared/trusted-authors.ts";
import { parseMs } from "../../shared/time.ts";
import {
  heldFact,
  heldFamily,
  heldIncomplete,
  type HubHeld,
} from "../../hub/host/held.ts";
import type { ThreadComments } from "../../skills/drive-pr/scripts/lib/thread-comments.ts";

interface ReviewComment {
  readonly id: number;
  readonly author: string;
  readonly association: string;
  readonly body: string;
  readonly createdAt: string;
  readonly updatedAt: string | null;
  readonly url: string;
  readonly inReplyToId: number | null;
}

const isPositiveInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

function parseReviewComment(
  idText: string,
  raw: Record<string, unknown>,
): ReviewComment | null {
  const id = Number(idText);
  if (!isPositiveInt(id)) return null;
  if (
    typeof raw.body !== "string" ||
    typeof raw.url !== "string" ||
    raw.url === "" ||
    typeof raw.createdAt !== "string" ||
    !Number.isFinite(parseMs(raw.createdAt))
  )
    return null;
  const updatedAt = raw.updatedAt ?? null;
  if (
    updatedAt !== null &&
    (typeof updatedAt !== "string" || !Number.isFinite(parseMs(updatedAt)))
  )
    return null;
  const reply = raw.inReplyToId ?? null;
  if (reply !== null && !isPositiveInt(reply)) return null;
  return {
    id,
    author: typeof raw.author === "string" ? raw.author : "",
    association: typeof raw.association === "string" ? raw.association : "",
    body: raw.body,
    createdAt: raw.createdAt,
    updatedAt,
    url: raw.url,
    inReplyToId: reply,
  };
}

/**
 * The topmost ancestor comment id for `comment`, following `inReplyToId`.
 * When a thread's original root comment was deleted, its remaining replies
 * still share that deleted id as their group key, matching GitHub's thread.
 */
function groupKey(
  comment: ReviewComment,
  byId: ReadonlyMap<number, ReviewComment>,
): number {
  let key = comment.id;
  let parent = comment.inReplyToId;
  const seen = new Set<number>([key]);
  while (parent !== null && !seen.has(parent)) {
    key = parent;
    seen.add(parent);
    parent = byId.get(parent)?.inReplyToId ?? null;
  }
  return key;
}

/**
 * Whether one comment in the hub's copy carries an association the hub copy
 * can vouch for: app bots always report `NONE` to every reader, while a
 * human author with an untrusted association (`NONE`, `CONTRIBUTOR`, etc.)
 * may be a private org member the App cannot see and is read on the forge.
 */
function hubAssociationTrusted(comment: ReviewComment): boolean {
  if (comment.author === "") return false;
  if (isAppBotLogin(comment.author)) return true;
  return VOUCHED_ASSOCIATIONS.has(comment.association);
}

function indexReviewComments(
  rows: ReadonlyArray<[string, Record<string, unknown>]>,
): {
  byId: Map<number, ReviewComment>;
  groups: Map<number, ReviewComment[]>;
  groupsWithMissingParents: Set<number>;
} | null {
  const byId = new Map<number, ReviewComment>();
  for (const [idText, raw] of rows) {
    const parsed = parseReviewComment(idText, raw);
    if (parsed === null) return null;
    byId.set(parsed.id, parsed);
  }
  const groups = new Map<number, ReviewComment[]>();
  const groupsWithMissingParents = new Set<number>();
  for (const comment of byId.values()) {
    const key = groupKey(comment, byId);
    if (comment.inReplyToId !== null && !byId.has(comment.inReplyToId))
      groupsWithMissingParents.add(key);
    const list = groups.get(key) ?? [];
    list.push(comment);
    groups.set(key, list);
  }
  for (const list of groups.values()) list.sort((a, b) => a.id - b.id);
  return { byId, groups, groupsWithMissingParents };
}

type BuiltThread =
  | { kind: "ok"; value: ThreadComments }
  | { kind: "skip" }
  | { kind: "malformed"; reason: string };

function buildThread(
  thread: Record<string, unknown>,
  indexed: {
    byId: ReadonlyMap<number, ReviewComment>;
    groups: ReadonlyMap<number, ReviewComment[]>;
  },
): BuiltThread {
  const rootId = thread.rootCommentId;
  if (typeof thread.resolved !== "boolean")
    return { kind: "malformed", reason: "malformed thread resolution state" };
  if (rootId === null || rootId === undefined) return { kind: "skip" };
  if (!isPositiveInt(rootId))
    return { kind: "malformed", reason: "malformed thread rootCommentId" };
  const root = indexed.byId.get(rootId);
  if (root === undefined)
    return {
      kind: "malformed",
      reason: "thread rootCommentId missing from held review comments",
    };
  const comments = indexed.groups.get(groupKey(root, indexed.byId));
  if (comments === undefined || comments.length === 0)
    return { kind: "malformed", reason: "thread comment group is empty" };
  if (!comments.every(hubAssociationTrusted)) return { kind: "skip" };
  return {
    kind: "ok",
    value: {
      isResolved: thread.resolved,
      comments: comments.map((c) => ({
        author: c.author,
        association: c.association,
        at: c.createdAt,
        editedAt:
          c.updatedAt !== null && c.updatedAt !== c.createdAt
            ? c.updatedAt
            : null,
        url: c.url,
        body: c.body,
      })),
    },
  };
}

function pullParkThreads(
  held: HubHeld,
  onMalformed?: (reason: string) => void,
): Map<string, ThreadComments> | null {
  if (
    heldIncomplete(held) !== null ||
    heldFact(held, "reviewCommentsHeld") !== true ||
    heldFact(held, "threadInventory") === undefined
  )
    return null;
  const threadRows = heldFamily(held, "thread:");
  const commentRows = heldFamily(held, "reviewComment:");
  if (threadRows === null || commentRows === null) {
    onMalformed?.("malformed thread or review-comment facts in the hub's copy");
    return null;
  }
  const indexed = indexReviewComments(commentRows);
  if (indexed === null) {
    onMalformed?.("unreadable review-comment row in the hub's copy");
    return null;
  }
  const rootIds = new Set<number>();
  for (const [, thread] of threadRows) {
    const root = thread.rootCommentId;
    if (isPositiveInt(root)) rootIds.add(root);
  }
  if (
    [...indexed.groupsWithMissingParents].some(
      (key) =>
        !indexed.groups.get(key)?.some((comment) => rootIds.has(comment.id)),
    )
  ) {
    onMalformed?.("review-comment group cannot be associated with a thread");
    return null;
  }
  const served = new Map<string, ThreadComments>();
  let reported = false;
  for (const [threadId, thread] of threadRows) {
    const built = buildThread(thread, indexed);
    if (built.kind === "ok") served.set(threadId, built.value);
    else if (built.kind === "malformed" && !reported) {
      reported = true;
      onMalformed?.(built.reason);
    }
  }
  return served.size === 0 ? null : served;
}

/**
 * Each open pull request's review threads that the hub's copy serves whole
 * and with trusted associations, keyed by pull request number and thread
 * GraphQL node id.
 */
export function servedParkThreads(
  pulls: ReadonlyMap<number, HubHeld>,
  onMalformed?: (pull: number, reason: string) => void,
): Map<number, ReadonlyMap<string, ThreadComments>> {
  const out = new Map<number, ReadonlyMap<string, ThreadComments>>();
  for (const [number, held] of pulls) {
    const threads = pullParkThreads(
      held,
      onMalformed === undefined
        ? undefined
        : (reason) => onMalformed(number, reason),
    );
    if (threads !== null) out.set(number, threads);
  }
  return out;
}
