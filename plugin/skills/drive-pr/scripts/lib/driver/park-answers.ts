/** Read every place an answer can be, then classify it through one parser. */
import { cachedRepoView, ghObservedSlurp } from "../gh-conditional.ts";
import { ghCall, ghRepoEnv } from "../proc.ts";
import { ghRepoEnvFor } from "../../../../../shared/gh-repo-env.ts";
import { isRecord, valueAt } from "../../../../../shared/guards.ts";
import {
  type RepositoryAuthorTrust,
  readGitHubRepositoryLogin,
  repositoryAuthorTrust,
} from "../../../../../shared/trusted-authors.ts";
import { swallow } from "../../../../../shared/errors.ts";
import { currentMs, parseMs } from "../../../../../shared/time.ts";
import {
  type OutboundFailure,
  outboundFailure,
} from "../../../../../shared/outbound/failure.ts";
import { ghRunFailure } from "../../../../../shared/outbound/github.ts";
import type { ParkedItem } from "../state/schema.ts";
import type { PendingAnswer, PendingVerdict } from "../state/pass-handoff.ts";
import {
  type CommentLike,
  disputedAnswers,
  latestAnswers,
  parseAnswerComment,
  noteWithoutAnswer,
  answerTime,
  answerDecision,
} from "../answer-forms.ts";

function text(v: unknown): string {
  return typeof v === "string" ? v : "";
}
function json(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch (err) {
    swallow(err, "the answer comment query returned no JSON");
    return null;
  }
}
const THREAD_QUERY =
  "query($id:ID!){node(id:$id){... on PullRequestReviewThread{isResolved repository{nameWithOwner} comments(first:100){pageInfo{hasNextPage} nodes{url author{login} authorAssociation viewerDidAuthor createdAt lastEditedAt body}}}}}";

/** A complete review-thread read, including its current resolution state. */
export interface ThreadComments {
  comments: CommentLike[];
  isResolved: boolean | null;
}

/** One comment of a thread response; `null` when a field it is judged by is missing or unreadable. */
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
    ...(comment.viewerDidAuthor === true
      ? { authorRepositoryWriter: true }
      : {}),
    at: comment.createdAt,
    editedAt: edited,
    url: comment.url,
    body: comment.body,
  };
}

/** Decode a complete thread response without silently losing evidence. */
export function parseThreadComments(value: unknown): ThreadComments | null {
  let node = value;
  for (const key of ["data", "node"])
    node = isRecord(node) ? node[key] : undefined;
  const comments = isRecord(node) ? node.comments : undefined;
  if (
    !isRecord(node) ||
    !isRecord(comments) ||
    !isRecord(comments.pageInfo) ||
    comments.pageInfo.hasNextPage !== false ||
    !Array.isArray(comments.nodes)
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
  };
}

/**
 * A review thread's comments; `null` when they did not read, the failed
 * call's class told to `failed`. An incomplete thread can hide a dispute,
 * so never certify its answers.
 *
 * A node-id query names no repository, so a caller that runs outside the
 * pull request's checkout passes `repo` (`owner/name`): it goes to the forge
 * client as `GH_REPO`, where the account-routing wrapper and the governed
 * quota find which owner the call is for. Without it the call runs as the
 * default login, which cannot see another owner's private repository.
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
  const actual = valueAt(result, "data", "node", "repository", "nameWithOwner");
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

function conversationTrust(repo: string): RepositoryAuthorTrust {
  return repo === "{owner}/{repo}"
    ? repositoryAuthorTrust(repo, { env: ghRepoEnv() })
    : repositoryAuthorTrust(repo);
}

/**
 * The pull request's conversation, read as a guarding read
 * (`paged-read.ts`): what it says re-arms a drive on a person's answer or
 * reverses a provisional ruling.
 */
export async function prComments(
  pr: string,
  repo = "{owner}/{repo}",
  trust = conversationTrust(repo),
): Promise<CommentLike[] | null> {
  const res = await ghObservedSlurp(
    `repos/${repo}/issues/${pr}/comments?per_page=100`,
    {
      stderr: "pipe",
      guarding: true,
      env: ghRepoEnvFor(repo === "{owner}/{repo}" ? null : repo),
    },
  );
  if (res.code !== 0) return null;
  const pages = json(res.stdout);
  return Array.isArray(pages)
    ? await verifyParkConversation(conversationOf(pages.flat()), repo, trust)
    : null;
}

export function conversationOf(listing: readonly unknown[]): CommentLike[] {
  return listing.filter(isRecord).map((c) => ({
    author: isRecord(c.user) ? text(c.user.login) : "",
    association: text(c.author_association),
    ...(typeof c.authorRepositoryWriter === "boolean"
      ? { authorRepositoryWriter: c.authorRepositoryWriter }
      : {}),
    at: text(c.created_at),
    editedAt: typeof c.updated_at === "string" ? c.updated_at : null,
    url: text(c.html_url),
    body: text(c.body),
  }));
}

/** Verify the authors of a readable conversation without discarding comments. */
export async function verifyParkConversation(
  comments: CommentLike[],
  repo = "{owner}/{repo}",
  trust = conversationTrust(repo),
): Promise<CommentLike[]> {
  if (
    !comments.some(
      (comment) =>
        comment.author !== "" && comment.authorRepositoryWriter === undefined,
    )
  )
    return comments;
  const login = await ghCall(["api", "user", "--jq", ".login"], {
    env: ghRepoEnvFor(repo === "{owner}/{repo}" ? null : repo),
    timeoutSec: 10,
  });
  if (login.code !== 0)
    swallow(
      ghRunFailure(login),
      "park answers could not verify the signed-in GitHub author",
    );
  return verifyParkComments(
    comments,
    trust,
    login.code === 0 ? login.stdout.trim() : null,
  );
}

async function verifyParkComments(
  comments: CommentLike[],
  trust: RepositoryAuthorTrust,
  self: string | null = null,
): Promise<CommentLike[]> {
  const verified: CommentLike[] = [];
  for (const comment of comments) {
    verified.push({
      ...comment,
      authorRepositoryWriter:
        comment.authorRepositoryWriter ??
        (await trust(comment.author, comment.association, self)),
    });
  }
  return verified;
}

export interface ParkDispute {
  item: ParkedItem;
  answers: PendingAnswer[];
}
export interface ParkNote {
  item: ParkedItem;
  author: string;
  at: string;
  url: string;
  note: string;
}
export type ParkAnswersResult =
  | {
      answered: PendingVerdict[];
      partial: PendingVerdict[];
      waiting: ParkedItem[];
      unread: ParkedItem[];
      disputed: ParkDispute[];
      stale: ParkDispute[];
      responded: ParkedItem[];
      /** Each item with any answer, with every person's latest answer to it, stale ones included. */
      responses: ParkDispute[];
      notes: ParkNote[];
      /** Thread parks a person already resolved without leaving an answer. */
      resolved: ParkedItem[];
    }
  | { unreadable: string };

type ReadParkAnswers = Exclude<ParkAnswersResult, { unreadable: string }>;

/** The same parser serves each source, without dropping a person's whole comment. */
function sourceAnswers(
  item: ParkedItem,
  comments: readonly CommentLike[],
  place: "thread" | "conversation",
): PendingAnswer[] {
  return comments.flatMap((c) => {
    const answer = parseAnswerComment(item, c, place);
    return answer === null ? [] : [answer];
  });
}

function sourceNotes(
  item: ParkedItem,
  comments: readonly CommentLike[],
): ParkNote[] {
  return comments.flatMap((c) => {
    const note = noteWithoutAnswer(item, c);
    return note === null
      ? []
      : [{ item, author: c.author, at: answerTime(c), url: c.url, note }];
  });
}

/** A note its author followed with a strictly later answer of their own is settled by that answer; others, ties included, still stand. */
function standingNotes(
  notes: readonly ParkNote[],
  answers: readonly PendingAnswer[],
): ParkNote[] {
  return notes.filter((n) => {
    const at = parseMs(n.at);
    return !answers.some(
      (a) =>
        a.author.toLowerCase() === n.author.toLowerCase() && parseMs(a.at) > at,
    );
  });
}

function verdictOf(item: ParkedItem, answers: PendingAnswer[]): PendingVerdict {
  const decision = answerDecision(item);
  return {
    kind: item.kind,
    key: item.key,
    reason: item.reason,
    answers,
    ...(decision === undefined ? {} : { decision }),
    ...(item.digest === undefined ? {} : { digest: item.digest }),
  };
}

/** Whether the answers read so far are complete, current and undisputed. */
function settles(
  answers: readonly PendingAnswer[],
  staleCount: number,
  disputed: boolean,
  blocked: boolean,
): boolean {
  return answers.length > 0 && staleCount === 0 && !disputed && !blocked;
}

/** Classify one complete or partial history, preserving evidence that blocks provisional work. */
function classifyPark(
  result: ReadParkAnswers,
  item: ParkedItem,
  answers: PendingAnswer[],
  incomplete: boolean,
  resolved: boolean,
  hasNotes: boolean,
): void {
  if (answers.length > 0) {
    result.responded.push(item);
    result.responses.push({ item, answers });
  }
  const verdict = verdictOf(item, answers);
  const stale = answers.filter((a) => a.stale === true);
  if (stale.length > 0) result.stale.push({ item, answers: stale });
  const disputed = disputedAnswers(answers);
  if (disputed) result.disputed.push({ item, answers });
  // Resolution is sufficient only where it does not erase an answer, dispute
  // or condition note. Those still need the ordinary answer safeguards.
  if (resolved && answers.length === 0 && !incomplete && !hasNotes) {
    result.resolved.push(item);
    return;
  }
  if (incomplete) {
    result.unread.push(item);
    if (answers.length > 0) result.partial.push(verdict);
  }
  // A condition note from someone who did not answer is not in the verdict
  // handed on, so the item keeps waiting rather than losing it.
  if (settles(answers, stale.length, disputed, incomplete || hasNotes))
    result.answered.push(verdict);
  else result.waiting.push(item);
}

type ThreadLoader = (
  key: string,
) => Promise<ThreadComments | CommentLike[] | null>;

async function loadParkThread(
  item: ParkedItem,
  loader: ThreadLoader,
): Promise<ThreadComments | null> {
  if (item.kind !== "thread") return { comments: [], isResolved: false };
  const loaded = await loader(item.key);
  return Array.isArray(loaded)
    ? { comments: loaded, isResolved: false }
    : loaded;
}

/** The optional loader lets read-only commands keep their deadline/cache policy. */
export async function parkAnswers(
  pr: number,
  parked: readonly ParkedItem[],
  repo?: string,
  listing?: readonly unknown[],
  loaders: {
    acceptResolvedThreads?: boolean;
    /** Arrays are accepted for callers from before resolution state was read; they never certify resolution. */
    threadComments?: ThreadLoader;
  } = {},
): Promise<ParkAnswersResult> {
  const trust = conversationTrust(repo ?? "{owner}/{repo}");
  const conversation =
    listing === undefined
      ? await prComments(String(pr), repo, trust)
      : await verifyParkConversation(conversationOf(listing), repo, trust);
  const result: ReadParkAnswers = {
    answered: [],
    partial: [],
    waiting: [],
    unread: [],
    disputed: [],
    stale: [],
    responded: [],
    responses: [],
    notes: [],
    resolved: [],
  };
  const loadThread =
    loaders.threadComments ??
    ((key) =>
      threadComments(
        key,
        undefined,
        undefined,
        repo,
        repo === undefined ? undefined : trust,
      ));
  const pullComments = conversation ?? [];
  for (const item of parked) {
    const thread = await loadParkThread(item, loadThread);
    if (thread === null && conversation === null)
      return { unreadable: `${item.kind} ${item.key}` };
    const threadHistory = thread?.comments ?? [];
    const answers = latestAnswers([
      ...sourceAnswers(item, threadHistory, "thread"),
      ...sourceAnswers(item, pullComments, "conversation"),
    ]);
    if (
      loaders.acceptResolvedThreads &&
      thread?.isResolved === null &&
      answers.length === 0
    )
      return {
        unreadable: `thread ${item.key} (GitHub did not report its resolution status)`,
      };
    const notes = standingNotes(
      sourceNotes(item, [...threadHistory, ...pullComments]),
      answers,
    );
    result.notes.push(...notes);
    classifyPark(
      result,
      item,
      answers,
      item.at === undefined || thread === null || conversation === null,
      loaders.acceptResolvedThreads === true && thread?.isResolved === true,
      notes.length > 0,
    );
  }
  return result;
}
