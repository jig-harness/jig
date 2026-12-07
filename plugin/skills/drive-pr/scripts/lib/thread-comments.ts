/** Read a complete review thread without coupling callers to drive state. */
import { ghRepoEnvFor } from "../../../../shared/gh-repo-env.ts";
import { isRecord } from "../../../../shared/guards.ts";
import { swallow } from "../../../../shared/errors.ts";
import { currentMs, parseMs } from "../../../../shared/time.ts";
import type { OutboundFailure } from "../../../../shared/outbound/failure.ts";
import { ghRunFailure } from "../../../../shared/outbound/github.ts";
import { ghCall, ghRepoEnv } from "./proc.ts";
import type { CommentLike } from "./answer-forms.ts";

const THREAD_QUERY =
  "query($id:ID!){node(id:$id){... on PullRequestReviewThread{isResolved pullRequest{number repository{nameWithOwner}} comments(first:100){pageInfo{hasNextPage} nodes{url author{login} authorAssociation createdAt lastEditedAt body}}}}}";

/** A complete review-thread read, including its current resolution state. */
export interface ThreadComments {
  comments: CommentLike[];
  isResolved: boolean | null;
  /** The pull request that owns this globally-addressed thread. */
  pullRequest?: { number: number; repository: string };
}

function parseComment(comment: unknown): CommentLike | null {
  if (
    !isRecord(comment) ||
    typeof comment.url !== "string" ||
    !isRecord(comment.author) ||
    typeof comment.author.login !== "string" ||
    typeof comment.authorAssociation !== "string" ||
    typeof comment.createdAt !== "string" ||
    typeof comment.body !== "string" ||
    Number.isNaN(parseMs(comment.createdAt))
  )
    return null;
  const edited = comment.lastEditedAt ?? null;
  if (
    edited !== null &&
    (typeof edited !== "string" || Number.isNaN(parseMs(edited)))
  )
    return null;
  return {
    author: comment.author.login,
    association: comment.authorAssociation,
    at: comment.createdAt,
    editedAt: edited,
    url: comment.url,
    body: comment.body,
  };
}

/** An omitted owner is tolerated for legacy local parser callers. */
function parsePullRequest(
  node: Record<string, unknown>,
): ThreadComments["pullRequest"] | null | undefined {
  if (!("pullRequest" in node)) return undefined;
  const pullRequest = node.pullRequest;
  if (!isRecord(pullRequest) || !isRecord(pullRequest.repository)) return null;
  if (
    typeof pullRequest.number !== "number" ||
    !Number.isSafeInteger(pullRequest.number) ||
    typeof pullRequest.repository.nameWithOwner !== "string"
  )
    return null;
  return {
    number: pullRequest.number,
    repository: pullRequest.repository.nameWithOwner,
  };
}

/** Decode a complete thread response without silently losing evidence. */
export function parseThreadComments(value: unknown): ThreadComments | null {
  let node = value;
  for (const key of ["data", "node"])
    node = isRecord(node) ? node[key] : undefined;
  if (!isRecord(node)) return null;
  const comments = isRecord(node) ? node.comments : undefined;
  const pullRequest = parsePullRequest(node);
  if (
    !isRecord(comments) ||
    !isRecord(comments.pageInfo) ||
    comments.pageInfo.hasNextPage !== false ||
    !Array.isArray(comments.nodes) ||
    pullRequest === null
  )
    return null;
  const parsed: CommentLike[] = [];
  for (const raw of comments.nodes) {
    const comment = parseComment(raw);
    if (comment === null) return null;
    parsed.push(comment);
  }
  return {
    isResolved: typeof node.isResolved === "boolean" ? node.isResolved : null,
    comments: parsed,
    ...(pullRequest === undefined ? {} : { pullRequest }),
  };
}

function json(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch (error) {
    swallow(error, "the thread comment query returned no JSON");
    return null;
  }
}

/** Read a thread completely; an unreadable or incomplete reply is never evidence. */
export async function threadComments(
  key: string,
  timeoutSec?: number,
  failed?: (failure: OutboundFailure) => void,
  repo?: string,
): Promise<ThreadComments | null> {
  const began = currentMs();
  const res = await ghCall(
    ["api", "graphql", "-f", `query=${THREAD_QUERY}`, "-f", `id=${key}`],
    {
      stderr: "pipe",
      env: repo === undefined ? ghRepoEnv() : ghRepoEnvFor(repo),
      ...(timeoutSec === undefined ? {} : { timeoutSec }),
    },
  );
  if (res.code !== 0) {
    const failure = ghRunFailure(res, currentMs() - began);
    if (failure !== null) failed?.(failure);
    return null;
  }
  return parseThreadComments(json(res.stdout));
}
