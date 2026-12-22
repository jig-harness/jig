/** Read every place an answer can be, then classify it through one parser. */
import { ghObservedSlurp } from "../gh-conditional.ts";
import {
  ghCall,
  ghRepoEnv,
} from "../../../../../../../plugin/shared/drive/proc.ts";
import { ghRepoEnvFor } from "../../../../../../../plugin/shared/gh-repo-env.ts";
import { isRecord } from "../../../../../../../plugin/shared/guards.ts";
import {
  isAppBotLogin,
  type RepositoryAuthorTrust,
  repositoryAuthorTrust,
} from "../../../../shared/trusted-authors.ts";
import { swallow } from "../../../../../../../plugin/shared/errors.ts";
import { parseMs } from "../../../../../../../plugin/shared/time.ts";
import { ghRunFailure } from "../../../../../../../plugin/shared/outbound/github.ts";
import {
  type OutboundFailure,
  outboundFailure,
} from "../../../../../../../plugin/shared/outbound/failure.ts";
import { ok } from "../../../../../../../plugin/shared/outcome.ts";
import type { ParkedItem } from "../state/schema.ts";
import type { PendingAnswer, PendingVerdict } from "../state/pass-handoff.ts";
import {
  type CommentLike,
  disputedAnswers,
  latestAnswers,
  parseAnswerComment,
  noteWithoutAnswer,
  unverifiedAuthority,
  answerTime,
  answerDecision,
} from "../answer-forms.ts";
export {
  parseThreadComments,
  threadComments,
} from "../thread-comments.ts";
import {
  threadComments,
  type ThreadRead,
  verifyParkComments,
} from "../thread-comments.ts";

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
function conversationTrust(repo: string): RepositoryAuthorTrust {
  return repo === "{owner}/{repo}"
    ? repositoryAuthorTrust(repo, { env: ghRepoEnv() })
    : repositoryAuthorTrust(repo);
}

/** The pull request's conversation, or why it did not read. */
export type ConversationRead =
  | { ok: true; value: CommentLike[] }
  | { ok: false; failure: OutboundFailure };

/**
 * The pull request's conversation, read as a guarding read
 * (`paged-read.ts`): what it says re-arms a drive on a person's answer or
 * reverses a provisional ruling.
 */
export async function prCommentsRead(
  pr: string,
  repo = "{owner}/{repo}",
  trust = conversationTrust(repo),
): Promise<ConversationRead> {
  const res = await ghObservedSlurp(
    `repos/${repo}/issues/${pr}/comments?per_page=100`,
    {
      stderr: "pipe",
      guarding: true,
      env: ghRepoEnvFor(repo === "{owner}/{repo}" ? null : repo),
    },
  );
  const failure = ghRunFailure(res);
  if (failure !== null) return { ok: false, failure };
  const pages = json(res.stdout);
  return Array.isArray(pages)
    ? ok(
        await verifyParkConversation(conversationOf(pages.flat()), repo, trust),
      )
    : {
        ok: false,
        failure: outboundFailure(
          "invalid",
          "the conversation's listing is not a list of pages",
        ),
      };
}

/** {@link prCommentsRead}, `null` when the conversation did not read. */
export async function prComments(
  pr: string,
  repo = "{owner}/{repo}",
  trust = conversationTrust(repo),
): Promise<CommentLike[] | null> {
  const read = await prCommentsRead(pr, repo, trust);
  return read.ok ? read.value : null;
}

function conversationOf(listing: readonly unknown[]): CommentLike[] {
  return listing.filter(isRecord).map((c) => ({
    author: isRecord(c.user) ? text(c.user.login) : "",
    association: text(c.author_association),
    ...(typeof c.authorRepositoryWriter === "boolean" ||
    c.authorRepositoryWriter === null
      ? { authorRepositoryWriter: c.authorRepositoryWriter }
      : {}),
    at: text(c.created_at),
    editedAt: typeof c.updated_at === "string" ? c.updated_at : null,
    url: text(c.html_url),
    body: text(c.body),
  }));
}

/**
 * Whether `comment` could answer or add a note to any item in `parked` in
 * `place` if its author can write to the repository. Comments that fail this
 * check (pre-park comments, script/ledger comments, or unrelated discussion)
 * never affect any verdict and need no repository permission lookup.
 */
function candidateParkComment(
  parked: readonly ParkedItem[],
  comment: CommentLike,
  place: "thread" | "conversation",
): boolean {
  const asWriter: CommentLike = { ...comment, authorRepositoryWriter: true };
  return parked.some(
    (item) =>
      parseAnswerComment(item, asWriter, place) !== null ||
      noteWithoutAnswer(item, asWriter) !== null,
  );
}

/** Verify the authors of a readable conversation without discarding comments. */
async function verifyParkConversation(
  comments: CommentLike[],
  repo = "{owner}/{repo}",
  trust = conversationTrust(repo),
  options: {
    self?: string | null;
    shouldVerify?: (comment: CommentLike) => boolean;
  } = {},
): Promise<CommentLike[]> {
  const check = options.shouldVerify ?? (() => true);
  if (
    !comments.some(
      (comment) =>
        comment.author !== "" &&
        comment.authorRepositoryWriter === undefined &&
        check(comment),
    )
  )
    return comments;
  let self: string | null;
  if (options.self !== undefined) {
    self = options.self;
  } else {
    const login = await ghCall(["api", "user", "--jq", ".login"], {
      env: ghRepoEnvFor(repo === "{owner}/{repo}" ? null : repo),
      timeoutSec: 10,
    });
    if (login.code !== 0)
      swallow(
        ghRunFailure(login),
        "park answers could not verify the signed-in GitHub author",
      );
    self = login.code === 0 ? login.stdout.trim() : null;
  }
  if (options.shouldVerify === undefined)
    return verifyParkComments(comments, trust, self);
  return await Promise.all(
    comments.map(async (comment) =>
      comment.authorRepositoryWriter !== undefined || !check(comment)
        ? comment
        : {
            ...comment,
            authorRepositoryWriter: await trust(
              comment.author,
              comment.association,
              self,
            ),
          },
    ),
  );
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
      /** Why each `unread` item could not be read in full, by the item's key. */
      unreadReasons: Map<string, string>;
      disputed: ParkDispute[];
      stale: ParkDispute[];
      responded: ParkedItem[];
      /** Each item with any answer, with every person's latest answer to it, stale ones included. */
      responses: ParkDispute[];
      notes: ParkNote[];
    }
  | {
      unreadable: string;
      failure: OutboundFailure;
      conversationFailure: OutboundFailure;
    };

type ReadParkAnswers = Extract<ParkAnswersResult, { answered: unknown }>;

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

/** Whether any answer or note to `item` rests on a permission that could not be read. */
function unverifiedFor(
  item: ParkedItem,
  thread: readonly CommentLike[],
  conversation: readonly CommentLike[],
): boolean {
  // An app bot's repository permission cannot be queried by another token;
  // it never counts as a human answer, and must not mark a thread unreadable.
  const unread = (c: CommentLike, place: "thread" | "conversation") =>
    !isAppBotLogin(c.author) &&
    c.authorAccountType !== "Bot" &&
    unverifiedAuthority(
      c,
      (as) =>
        parseAnswerComment(item, as, place) ?? noteWithoutAnswer(item, as),
    );
  return (
    thread.some((c) => unread(c, "thread")) ||
    conversation.some((c) => unread(c, "conversation"))
  );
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

type ThreadLoader = (key: string) => Promise<ThreadRead | CommentLike[]>;

async function loadParkThread(
  item: ParkedItem,
  loader: ThreadLoader,
): Promise<ThreadRead> {
  if (item.kind !== "thread") return ok({ comments: [], isResolved: false });
  const loaded = await loader(item.key);
  return Array.isArray(loaded)
    ? ok({ comments: loaded, isResolved: false })
    : loaded;
}

async function readConversation(
  pr: number,
  parked: readonly ParkedItem[],
  repo: string | undefined,
  listing: readonly unknown[] | undefined,
  trust: RepositoryAuthorTrust,
  login: string | null | undefined,
): Promise<ConversationRead> {
  if (listing === undefined) {
    const comments = await prCommentsRead(String(pr), repo, trust);
    return comments;
  }
  return ok(
    await verifyParkConversation(conversationOf(listing), repo, trust, {
      ...(login === undefined ? {} : { self: login }),
      shouldVerify: (comment) =>
        candidateParkComment(parked, comment, "conversation"),
    }),
  );
}

/** Why an item could not be read in full, each cause named. */
function unreadReason(
  item: ParkedItem,
  thread: ThreadRead,
  conversation: ConversationRead,
  unverified: boolean,
): string {
  return [
    ...(item.at === undefined ? ["its park time is unknown"] : []),
    ...(thread.ok ? [] : [thread.failure.reason]),
    ...(conversation.ok
      ? []
      : [
          `the pull request's conversation did not read: ${conversation.failure.reason}`,
        ]),
    ...(unverified
      ? ["an answer's author could not be verified as a repository writer"]
      : []),
  ].join("; ");
}

/** The optional loader lets read-only commands keep their deadline/cache policy. */
export async function parkAnswers(
  pr: number,
  parked: readonly ParkedItem[],
  repo?: string,
  listing?: readonly unknown[],
  loaders: {
    /** Arrays are accepted for callers from before resolution state was read; they never certify resolution. */
    threadComments?: ThreadLoader;
    /** Signed-in GitHub login already known by the caller, avoiding a duplicate `api user` call. */
    login?: string | null;
    /** Shared repository author-trust resolver for the caller's read. */
    trust?: RepositoryAuthorTrust;
  } = {},
): Promise<ParkAnswersResult> {
  const trust = loaders.trust ?? conversationTrust(repo ?? "{owner}/{repo}");
  const conversation = await readConversation(
    pr,
    parked,
    repo,
    listing,
    trust,
    loaders.login,
  );
  const result: ReadParkAnswers = {
    answered: [],
    partial: [],
    waiting: [],
    unread: [],
    unreadReasons: new Map(),
    disputed: [],
    stale: [],
    responded: [],
    responses: [],
    notes: [],
  };
  const loadThread =
    loaders.threadComments ??
    ((key) =>
      threadComments(
        key,
        undefined,
        repo,
        repo === undefined ? undefined : trust,
      ));
  const pullComments = conversation.ok ? conversation.value : [];
  for (const item of parked) {
    const thread = await loadParkThread(item, loadThread);
    if (!thread.ok && !conversation.ok)
      return {
        unreadable: `${item.kind} ${item.key}`,
        failure: thread.failure,
        conversationFailure: conversation.failure,
      };
    const threadHistory = thread.ok ? thread.value.comments : [];
    const answers = latestAnswers([
      ...sourceAnswers(item, threadHistory, "thread"),
      ...sourceAnswers(item, pullComments, "conversation"),
    ]);
    const notes = standingNotes(
      sourceNotes(item, [...threadHistory, ...pullComments]),
      answers,
    );
    result.notes.push(...notes);
    const unverified = unverifiedFor(item, threadHistory, pullComments);
    const incomplete =
      item.at === undefined || !thread.ok || !conversation.ok || unverified;
    if (incomplete)
      result.unreadReasons.set(
        item.key,
        unreadReason(item, thread, conversation, unverified),
      );
    classifyPark(result, item, answers, incomplete, notes.length > 0);
  }
  return result;
}
