// Scope: bounded review evidence for a merged pull request. Comment bodies are
// data for the worker. They never grant authority for a tracker write.
import type { WorldReadReply } from "@jig/protocol/contract";
import {
  githubAuthorTrust,
  THREAD_COMMENT_AUTHOR,
  withPlainComments,
} from "@jig/protocol/author-trust";
import { object } from "../server/wire.ts";
import { members, wholeList } from "./graphql.ts";
import { commitSha, count, instantMs, stableId, type Json } from "./values.ts";

export type FollowupThreads = NonNullable<WorldReadReply["payload"]["threads"]>;
type Thread = FollowupThreads[number];

const THREAD_LIMIT = 40;
const BODY_LIMIT = 2048;
const CUT = " [text clipped]";
const COMMENT = `body ${THREAD_COMMENT_AUTHOR} createdAt updatedAt`;

export const FOLLOWUP_THREADS_QUERY = `query JigFollowupThreads($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    databaseId nameWithOwner
    owner { ... on User { databaseId } ... on Organization { databaseId } }
    pullRequest(number: $number) {
      number merged mergeCommit { oid }
      reviewThreads(first: ${THREAD_LIMIT}) {
        totalCount pageInfo { hasNextPage }
        nodes {
          id isResolved
          first: comments(first: 1) { totalCount nodes { ${COMMENT} } }
          last: comments(last: 1) { nodes { ${COMMENT} } }
        }
      }
    }
  }
}`;

/** A comment and its revision. One without a text says nothing to a worker. */
function commentOf(value: unknown) {
  const comment = object(value);
  const createdAtMs = instantMs(comment?.createdAt);
  const revision = instantMs(comment?.updatedAt);
  const body = comment?.body;
  if (createdAtMs === undefined || !revision || typeof body !== "string")
    return undefined;
  const login = object(comment?.author)?.login;
  return {
    revision,
    comments: body.trim()
      ? [
          {
            author:
              typeof login === "string" && login
                ? login.slice(0, 128).toWellFormed()
                : "ghost",
            body: body.slice(0, BODY_LIMIT).toWellFormed(),
            createdAtMs,
            authorTrust: githubAuthorTrust(comment),
            ...(body.length > BODY_LIMIT ? { clipped: true as const } : {}),
          },
        ]
      : [],
  };
}

function threadOf(node: Json): Thread | undefined {
  const threadId = stableId(node.id);
  const first = object(node.first);
  const opening = Array.isArray(first?.nodes) && commentOf(first.nodes[0]);
  const last = object(node.last);
  const answer = Array.isArray(last?.nodes) && commentOf(last.nodes[0]);
  if (
    !threadId ||
    typeof node.isResolved !== "boolean" ||
    typeof first?.totalCount !== "number" ||
    first.totalCount < 1 ||
    !opening ||
    !answer
  )
    return undefined;
  return {
    threadId,
    threadRevision: answer.revision,
    resolved: node.isResolved,
    comments:
      first.totalCount === 1
        ? opening.comments
        : [...opening.comments, ...answer.comments],
  };
}

/** The threads for a host of an older release, which refuses a reply with the
 * new fields. A text that was cut says so at its end, as it did before. */
export const threadsForOlderHost = (
  threads: FollowupThreads,
): FollowupThreads =>
  threads.map(({ comments, ...thread }) => ({
    ...thread,
    ...withPlainComments({
      comments: (comments ?? []).map((comment) =>
        comment.clipped
          ? {
              ...comment,
              body: `${comment.body.slice(0, BODY_LIMIT - 16).toWellFormed()}${CUT}`,
            }
          : comment,
      ),
    }),
  }));

/** The threads, another merge, or too many for one read. Undefined for an
 * answer that does not say all of it. A complete empty list is evidence. */
export function followupThreadsOf(
  pull: Json,
  mergeSha: string,
): FollowupThreads | "over-limit" | "other-merge" | undefined {
  const oid = commitSha(object(pull.mergeCommit)?.oid);
  if (pull.merged !== true || !oid) return undefined;
  const connection = object(pull.reviewThreads);
  const total = count(connection?.totalCount, Number.MAX_SAFE_INTEGER);
  if (total === undefined) return undefined;
  if (total > THREAD_LIMIT)
    return oid === mergeSha ? "over-limit" : "other-merge";
  const threads = wholeList(members(connection, threadOf, THREAD_LIMIT));
  if (!threads || threads.length !== total) return undefined;
  return oid === mergeSha ? [...threads] : "other-merge";
}
