/** Read a complete review thread without coupling callers to drive state. */
import { ghRepoEnvFor } from "../../../../../../plugin/shared/gh-repo-env.ts";
import { isGithubRepositorySlug } from "../../../../../../plugin/shared/forge-logins.ts";
import {
  isRecord,
  isString,
  valueAt,
} from "../../../../../../plugin/shared/guards.ts";
import {
  type RepositoryAuthorTrust,
  readGitHubRepositoryLogin,
  repositoryAuthorTrust,
} from "../../../shared/trusted-authors.ts";
import { attempt, ok } from "../../../../../../plugin/shared/outcome.ts";
import { currentMs, parseMs } from "../../../../../../plugin/shared/time.ts";
import {
  type OutboundFailure,
  outboundFailure,
} from "../../../../../../plugin/shared/outbound/failure.ts";
import {
  ghRunFailure,
  graphQLErrorsClass,
} from "../../../../../../plugin/shared/outbound/github.ts";
import { cachedRepoView } from "./gh-conditional.ts";
import {
  ghCall,
  ghRepoEnv,
} from "../../../../../../plugin/shared/drive/proc.ts";
import type { CommentLike } from "./answer-forms.ts";

const THREAD_FIELDS =
  "isResolved repository{nameWithOwner} pullRequest{number repository{nameWithOwner}} comments(first:100){pageInfo{hasNextPage} nodes{url author{login __typename} authorAssociation viewerDidAuthor createdAt lastEditedAt body}}";
const THREAD_QUERY = `query($id:ID!){node(id:$id){... on PullRequestReviewThread{${THREAD_FIELDS}}}}`;

/** A complete review thread, including its current resolution state. */
export interface ThreadComments {
  comments: CommentLike[];
  isResolved: boolean | null;
  /** The pull request that owns this globally-addressed thread. */
  pullRequest?: { number: number; repository: string };
}

/** A review thread, or the failed read's class with its reason for a person. */
export type ThreadRead =
  | { ok: true; value: ThreadComments }
  | { ok: false; failure: OutboundFailure };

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

/** The longest GraphQL error text a reason carries. */
const ERROR_TEXT_MAX = 500;

/** The failure a GraphQL answer's `errors` name, with their text; `null` for none. */
function graphQLFailure(answer: unknown): OutboundFailure | null {
  const errors = valueAt(answer, "errors");
  if (errors === undefined || errors === null) return null;
  const listed = Array.isArray(errors) ? errors : [errors];
  if (listed.length === 0) return null;
  const types = listed.map((e) => valueAt(e, "type"));
  const said = listed
    .map((e) => valueAt(e, "message"))
    .filter(isString)
    .join("; ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, ERROR_TEXT_MAX);
  return outboundFailure(
    graphQLErrorsClass(types.map((t) => (isString(t) ? t : ""))),
    `GitHub GraphQL: ${said === "" ? "the answer carries errors" : said}`,
  );
}

function invalid(reason: string): ThreadRead {
  return { ok: false, failure: outboundFailure("invalid", reason) };
}

/** Why a thread is not known to belong to `target`; `null` when it does. */
function misaddressed(node: unknown, target: string): string | null {
  const actual =
    valueAt(node, "repository", "nameWithOwner") ??
    valueAt(node, "pullRequest", "repository", "nameWithOwner");
  if (typeof actual !== "string")
    return "the thread did not say which repository it belongs to";
  return actual.toLowerCase() === target.toLowerCase()
    ? null
    : `the thread belongs to ${actual}, not ${target}`;
}

/**
 * Decode a complete thread response without silently losing evidence: a
 * partial answer, a thread outside `target` when one is given, a history of
 * more than one page and a malformed comment each fail with their own reason.
 */
export function parseThreadComments(
  answer: unknown,
  target?: string,
): ThreadRead {
  const refused = graphQLFailure(answer);
  if (refused !== null) return { ok: false, failure: refused };
  const node = valueAt(answer, "data", "node");
  if (!isRecord(node)) return invalid("the answer holds no review thread");
  const elsewhere = target === undefined ? null : misaddressed(node, target);
  if (elsewhere !== null) return invalid(elsewhere);
  const pullRequest = parsePullRequest(node);
  if (pullRequest === null)
    return invalid("the thread's pull request is malformed");
  const more = valueAt(node, "comments", "pageInfo", "hasNextPage");
  const nodes = valueAt(node, "comments", "nodes");
  if (typeof more !== "boolean" || !Array.isArray(nodes))
    return invalid("the thread's comment list is malformed");
  if (more)
    return invalid(
      "the thread has more comments than one page holds, so its history is incomplete",
    );
  const comments: CommentLike[] = [];
  for (const [index, raw] of nodes.entries()) {
    const comment = parseComment(raw);
    if (comment === null)
      return invalid(`comment ${index + 1} of the thread is malformed`);
    comments.push(comment);
  }
  return ok({
    isResolved: typeof node.isResolved === "boolean" ? node.isResolved : null,
    comments,
    ...(pullRequest === undefined ? {} : { pullRequest }),
  });
}

/** Read the forge client's output as the thread of `target`. */
function threadFrom(stdout: string, target: string): ThreadRead {
  const answer = attempt("invalid", "the thread answer is not JSON", () =>
    JSON.parse(stdout),
  );
  return answer.ok ? parseThreadComments(answer.value, target) : answer;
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
 * A review thread's comments, or why they did not read. An incomplete thread
 * can hide a dispute, so never certify its answers.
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
  repo?: string,
  trust?: RepositoryAuthorTrust,
): Promise<ThreadRead> {
  const began = currentMs();
  const remaining = () =>
    timeoutSec === undefined
      ? undefined
      : Math.max(0, timeoutSec - (currentMs() - began) / 1000);
  const checkout =
    repo === undefined ? await checkoutRepository(timeoutSec) : ok(repo);
  if (!checkout.ok) return checkout;
  const target = checkout.value;
  const graphTime = remaining();
  if (graphTime === 0)
    return {
      ok: false,
      failure: outboundFailure(
        "unreachable",
        "the deadline passed before the thread was asked for",
      ),
    };
  const res = await ghCall(
    ["api", "graphql", "-f", `query=${THREAD_QUERY}`, "-f", `id=${key}`],
    {
      stderr: "pipe",
      env: ghRepoEnvFor(target),
      ...(graphTime === undefined ? {} : { timeoutSec: graphTime }),
    },
  );
  const failure = ghRunFailure(res, currentMs() - began);
  if (failure !== null) return { ok: false, failure };
  const thread = threadFrom(res.stdout, target);
  const verifyTime = remaining();
  if (!thread.ok || verifyTime === 0) return thread;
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
  return ok({
    ...thread.value,
    comments: await verifyParkComments(thread.value.comments, verify, self),
  });
}

async function checkoutRepository(
  timeoutSec?: number,
): Promise<
  { ok: true; value: string } | { ok: false; failure: OutboundFailure }
> {
  const view = await cachedRepoView(
    ["--json", "owner,name", "--jq", '.owner.login + "/" + .name'],
    { env: ghRepoEnv(), ...(timeoutSec === undefined ? {} : { timeoutSec }) },
  );
  const failure = ghRunFailure(view);
  if (failure !== null)
    return {
      ok: false,
      failure: {
        ...failure,
        reason: `could not resolve the checkout's repository: ${failure.reason}`,
      },
    };
  const repo = view.stdout.trim();
  return isGithubRepositorySlug(repo)
    ? ok(repo)
    : {
        ok: false,
        failure: outboundFailure(
          "invalid",
          "the checkout's repository did not read as owner/name",
        ),
      };
}
