// Scope: bounded review evidence for a merged pull request. Comment bodies are
// data for the worker. They never grant authority for a tracker write.
import type { WorldReadReply } from "@jig/protocol/contract";
import { object } from "../server/wire.ts";
import { members, wholeList } from "./graphql.ts";
import { instantMs, stableId, type Json } from "./values.ts";

export type FollowupThreads = NonNullable<WorldReadReply["payload"]["threads"]>;
type Thread = FollowupThreads[number];

const THREAD_LIMIT = 40;
const BODY_LIMIT = 2048;
const COMMENT = "body author { login } createdAt updatedAt";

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
    comment: {
      author:
        typeof login === "string" && login
          ? login.slice(0, 128).toWellFormed()
          : "ghost",
      body:
        body.length > BODY_LIMIT
          ? `${body.slice(0, BODY_LIMIT - 16).toWellFormed()} [text clipped]`
          : body.toWellFormed() || "(no text)",
      createdAtMs,
    },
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
        ? [opening.comment]
        : [opening.comment, answer.comment],
  };
}

/** A missing or over-limit list is unknown. A complete empty list is evidence. */
export function followupThreadsOf(
  pull: Json,
  mergeSha: string,
): FollowupThreads | undefined {
  if (pull.merged !== true || object(pull.mergeCommit)?.oid !== mergeSha)
    return undefined;
  const connection = object(pull.reviewThreads);
  const threads = wholeList(members(connection, threadOf, THREAD_LIMIT));
  return threads && threads.length === connection?.totalCount
    ? [...threads]
    : undefined;
}
