// Scope: the review threads of a pull, from the pages of its ordinary read. The
// text of a comment is neither asked for nor kept.
import { object } from "../server/wire.ts";
import type { ReadThread } from "../storage/source-model.ts";
import { instantMs, type Json, text } from "./values.ts";

type ReadComment = ReadThread["comments"][number];

function commentOf(node: unknown): ReadComment | undefined {
  const comment = object(node);
  const commentId = text(comment?.id, 128);
  const createdAtMs = instantMs(comment?.createdAt);
  const changedAtMs = instantMs(comment?.updatedAt);
  // GitHub names no author once the account is gone.
  const author =
    comment?.reviewActor === null
      ? "ghost"
      : text(object(comment?.reviewActor)?.login, 128);
  return commentId &&
    author &&
    createdAtMs !== undefined &&
    changedAtMs !== undefined
    ? { commentId, author, createdAtMs, changedAtMs }
    : undefined;
}

function threadOf(node: unknown): ReadThread | undefined {
  const thread = object(node);
  const threadId = text(thread?.id, 128);
  const { totalCount, nodes } = object(thread?.comments) ?? ({} as Json);
  if (
    !threadId ||
    typeof thread?.isResolved !== "boolean" ||
    !Array.isArray(nodes) ||
    nodes.length === 0 ||
    // The read holds the newest comments of a thread, and a longer one hides
    // who opened it.
    nodes.length !== totalCount
  )
    return undefined;
  const comments = nodes
    .map(commentOf)
    .filter((comment) => comment !== undefined);
  return comments.length === nodes.length
    ? { threadId, resolved: thread.isResolved, comments }
    : undefined;
}

/** Every thread, or null when the answer leaves out a part of any of them. */
export function reviewThreadsOf(
  nodes: readonly unknown[],
  totalCount: unknown,
): readonly ReadThread[] | null {
  const threads = nodes.map(threadOf).filter((thread) => thread !== undefined);
  return threads.length === nodes.length &&
    nodes.length === totalCount &&
    new Set(threads.map(({ threadId }) => threadId)).size === threads.length
    ? threads
    : null;
}
