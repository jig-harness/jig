// Scope: the review threads of a pull, from the pages of its ordinary read. The
// text of a comment is neither asked for nor kept.
import { object } from "../server/wire.ts";
import type { ReadThread } from "../storage/source-model.ts";
import { commitSha, instantMs, type Json, text } from "./values.ts";

type ReadComment = ReadThread["comments"][number];

/** GitHub shows a review that is not sent yet to whoever writes it. */
const isBeingWritten = (review: Json | undefined) =>
  review?.state === "PENDING";

/** Whether a person or a program raised a thread. An account that the repository
 * names as its reviewer is a program, also when GitHub shows a person's. Without
 * these names nobody can tell the two apart. */
function raisedBy(
  opener: unknown,
  reviewers: readonly string[] | undefined,
): ReadThread["raisedBy"] {
  const { __typename: kind, login } = object(opener) ?? {};
  if (kind === "Bot") return "automatic";
  if (kind !== "User" || !reviewers || typeof login !== "string")
    return undefined;
  return reviewers.includes(login.toLowerCase()) ? "automatic" : "person";
}

function commentOf(node: unknown): ReadComment | undefined {
  const comment = object(node);
  const commentId = text(comment?.id, 128);
  const createdAtMs = instantMs(comment?.createdAt);
  const review = object(comment?.pullRequestReview);
  // GitHub names no author once the account is gone.
  const author =
    comment?.reviewActor === null
      ? "ghost"
      : text(object(comment?.reviewActor)?.login, 128);
  // The commit on the comment itself moves with the pull request.
  const headSha = commitSha(object(review?.commit)?.oid) ?? null;
  return commentId &&
    author &&
    createdAtMs !== undefined &&
    !isBeingWritten(review)
    ? { commentId, author, createdAtMs, headSha }
    : undefined;
}

function threadOf(
  node: unknown,
  reviewers: readonly string[] | undefined,
): ReadThread | undefined {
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
  if (comments.length !== nodes.length) return undefined;
  const kind = raisedBy(object(nodes[0])?.reviewActor, reviewers);
  return {
    threadId,
    resolved: thread.isResolved,
    ...(kind && { raisedBy: kind }),
    comments,
  };
}

interface ReadThreads {
  readonly threads: readonly unknown[];
  readonly reviewers?: readonly string[] | undefined;
}

/** Each thread that the answer shows whole, once, whatever it leaves out. */
export function shownThreadsOf({
  threads: nodes,
  reviewers,
}: ReadThreads): readonly ReadThread[] {
  const threads = nodes
    .map((node) => threadOf(node, reviewers))
    .filter((thread) => thread !== undefined);
  return [...new Map(threads.map((one) => [one.threadId, one])).values()];
}

/** Every thread, or null when the answer leaves out a part of any of them or the
 * timeline has a review that is still being written. */
export function reviewThreadsOf(
  {
    timeline,
    ...read
  }: ReadThreads & {
    readonly timeline: readonly unknown[];
  },
  totalCount: unknown,
): readonly ReadThread[] | null {
  const threads = shownThreadsOf(read);
  return threads.length === read.threads.length &&
    threads.length === totalCount &&
    !timeline.some((entry) => isBeingWritten(object(entry)))
    ? threads
    : null;
}
