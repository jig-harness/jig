/** Read a complete review thread without coupling callers to drive state. */
import { ghRepoEnvFor } from "../../../../../../plugin/shared/gh-repo-env.ts";
import { isRecord, valueAt } from "../../../../../../plugin/shared/guards.ts";
import {
  type RepositoryAuthorTrust,
  readGitHubRepositoryLogin,
  repositoryAuthorTrust,
} from "../../../shared/trusted-authors.ts";
import { swallow } from "../../../../../../plugin/shared/errors.ts";
import { currentMs, parseMs } from "../../../../../../plugin/shared/time.ts";
import {
  type OutboundFailure,
  outboundFailure,
} from "../../../../../../plugin/shared/outbound/failure.ts";
import { ghRunFailure } from "../../../../../../plugin/shared/outbound/github.ts";
import { cachedRepoView } from "./gh-conditional.ts";
import {
  ghCall,
  ghRepoEnv,
} from "../../../../../../plugin/shared/drive/proc.ts";
import type { CommentLike } from "./answer-forms.ts";

const THREAD_FIELDS =
  "isResolved repository{nameWithOwner} pullRequest{number repository{nameWithOwner}} comments(first:100){pageInfo{hasNextPage} nodes{url author{login __typename} authorAssociation viewerDidAuthor createdAt lastEditedAt body}}";
const THREAD_QUERY = `query($id:ID!){node(id:$id){... on PullRequestReviewThread{${THREAD_FIELDS}}}}`;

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
    ...(typeof comment.author.__typename === "string"
      ? { authorAccountType: comment.author.__typename }
      : {}),
    association: comment.authorAssociation,
    ...(comment.viewerDidAuthor === true
      ? { authorRepositoryWriter: true }
      : {}),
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

/** Fill in each author's repository permission, keeping what the forge already vouched. */
export async function verifyParkComments(
  comments: CommentLike[],
  trust: RepositoryAuthorTrust,
  self: string | null = null,
): Promise<CommentLike[]> {
  return await Promise.all(
    comments.map(async (comment) => ({
      ...comment,
      authorRepositoryWriter:
        comment.authorRepositoryWriter ??
        (await trust(
          comment.author,
          comment.association,
          self,
          ...(comment.authorAccountType === undefined
            ? []
            : [comment.authorAccountType]),
        )),
    })),
  );
}

/**
 * A review thread's comments; `null` when they did not read, the failed
 * call's class told to `failed`. An incomplete thread can hide a dispute,
 * so never certify its answers.
 *
 * A node-id query names no repository, so a caller that runs outside the
 * pull request's checkout passes `repo` (`owner/name`): it goes to the forge
 * client as `GH_REPO`, where the account-routing wrapper and the governed
 * quota find which owner the call is for. Without it the checkout's
 * repository is resolved first, and the thread must belong to it.
 */
export async function threadComments(
  key: string,
  timeoutSec?: number,
  failed?: (failure: OutboundFailure) => void,
  repo?: string,
  trust?: RepositoryAuthorTrust,
): Promise<ThreadComments | null> {
  const began = currentMs();
  const remaining = () =>
    timeoutSec === undefined
      ? undefined
      : Math.max(0, timeoutSec - (currentMs() - began) / 1000);
  const target = repo ?? (await checkoutRepository(timeoutSec));
  const graphTime = remaining();
  if (target === null || graphTime === 0) return null;
  const res = await ghCall(
    ["api", "graphql", "-f", `query=${THREAD_QUERY}`, "-f", `id=${key}`],
    {
      stderr: "pipe",
      env: ghRepoEnvFor(target),
      ...(graphTime === undefined ? {} : { timeoutSec: graphTime }),
    },
  );
  if (res.code !== 0) {
    const failure = ghRunFailure(res, currentMs() - began);
    if (failure !== null) failed?.(failure);
    return null;
  }
  const thread = threadInRepository(json(res.stdout), target, failed);
  const verifyTime = remaining();
  if (thread === null || verifyTime === 0) return thread;
  const verify =
    verifyTime === undefined && trust !== undefined
      ? trust
      : repositoryAuthorTrust(
          target,
          verifyTime === undefined ? {} : { timeoutSec: verifyTime },
        );
  const self = await readGitHubRepositoryLogin(target, {
    env: ghRepoEnvFor(target),
    ...(verifyTime === undefined ? {} : { timeoutSec: verifyTime }),
  });
  return {
    ...thread,
    comments: await verifyParkComments(thread.comments, verify, self),
  };
}

function threadInRepository(
  result: unknown,
  target: string,
  failed: ((failure: OutboundFailure) => void) | undefined,
): ThreadComments | null {
  const actual =
    valueAt(result, "data", "node", "repository", "nameWithOwner") ??
    valueAt(
      result,
      "data",
      "node",
      "pullRequest",
      "repository",
      "nameWithOwner",
    );
  if (
    typeof actual === "string" &&
    actual.toLowerCase() === target.toLowerCase()
  )
    return parseThreadComments(result);
  const failure = outboundFailure(
    "invalid",
    "the parked thread did not identify itself as part of the target repository",
  );
  if (failed === undefined)
    swallow(failure, "park answers discarded the thread");
  else failed(failure);
  return null;
}

async function checkoutRepository(timeoutSec?: number): Promise<string | null> {
  const view = await cachedRepoView(
    ["--json", "owner,name", "--jq", '.owner.login + "/" + .name'],
    { env: ghRepoEnv(), ...(timeoutSec === undefined ? {} : { timeoutSec }) },
  );
  if (view.code !== 0) {
    swallow(
      ghRunFailure(view),
      "park answers could not resolve the checkout repository",
    );
    return null;
  }
  const repo = view.stdout.trim();
  return /^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/.test(repo) ? repo : null;
}
