/**
 * Provisional decisions on the forge: which reply on a thread is provisional,
 * and whether a person has reversed it since.
 *
 * A provisional decision is reversed only by a comment from a trusted repository writer after it: on its thread for a
 * provisional reply, or on the pull request with a line `answer <key>: …` for
 * a provisional `decide` ruling, whose record is a pull-request comment. A
 * comment the drive itself writes is never a reversal, by the rule the
 * re-arm reads answers with: one opening with an outcome token, or carrying
 * a hidden marker. An unresolve alone is not a reversal either: the forge
 * records it without an author, and nothing here reads it.
 *
 * The thread readers live in `driver/rearm.ts`, which reads a parked item's
 * answers by the same rule; every read goes through `ghCall`, under its
 * deadline.
 */
import {
  answersKey,
  type CommentLike,
  prCommentsRead,
  threadComments,
} from "./driver/rearm.ts";
import { withoutAnswerRecord } from "./answer-comment.ts";
import { fail } from "../../../../../../plugin/shared/drive/cli.ts";
import {
  isProvisionalReply,
  qualifyingOutcome,
} from "../../../shared/drive/outcome.ts";
import { readParkedSetsSnapshot, runDriveState } from "./state/client.ts";
import type { UnattendedDecision } from "./state/decisions.ts";
import { CHURN_CLASS } from "./state/churn.ts";
import { isSizeBudgetKey } from "./state/budget-decision.ts";
import { failedBy } from "../../../../../../plugin/shared/outbound/failure.ts";
import {
  failed,
  ok,
  type Outcome,
} from "../../../../../../plugin/shared/outcome.ts";
import { parseMs } from "../../../../../../plugin/shared/time.ts";

/** A comment as `list-unresolved-threads.ts` emits it, as far as this reads it. */
export interface ListedComment {
  authorRepositoryWriter?: unknown;
  body?: unknown;
}

const text = (v: unknown): string => (typeof v === "string" ? v : "");

/**
 * A comment a person wrote, not one the drive's scripts wrote: any comment
 * from a trusted repository writer that carries no hidden marker but
 * the record of an answer (`answer-comment.ts`). A
 * person's `**accepted** — fix it` counts too: an outcome token in a
 * person's own words is still that person's verdict.
 */
export function isPersonsComment(
  authorRepositoryWriter: boolean,
  body: string,
): boolean {
  return authorRepositoryWriter && !withoutAnswerRecord(body).includes("<!--");
}

/** The index of the last trusted provisional reply in a thread's comments, `-1` for none. */
function lastProvisionalIndex(
  comments: ReadonlyArray<{
    authorRepositoryWriter?: boolean | null;
    body: string;
  }>,
): number {
  for (let i = comments.length - 1; i >= 1; i--) {
    const c = comments[i];
    if (
      c !== undefined &&
      c.authorRepositoryWriter === true &&
      isProvisionalReply(c.body)
    )
      return i;
  }
  return -1;
}

/**
 * Whether a listed thread stands on a provisional reply: its last trusted
 * qualifying reply is provisional, and no person commented after it. Such a
 * thread is not work for the drive even while unresolved, since a person
 * who unresolved it without a word has reversed nothing; one a person
 * commented on is a human thread, and the round parks it.
 */
export function standsOnProvisionalReply(
  comments: readonly ListedComment[],
): boolean {
  const list = comments.map((c) => ({
    authorRepositoryWriter: c.authorRepositoryWriter === true,
    body: text(c.body),
  }));
  const at = lastProvisionalIndex(list);
  if (at < 0) return false;
  // A comment whose author's permission did not read may be a person's.
  if (
    comments
      .slice(at + 1)
      .some(
        (c) =>
          c.authorRepositoryWriter === null &&
          isPersonsComment(true, text(c.body)),
      )
  )
    return false;
  for (const c of list.slice(at + 1)) {
    if (c.authorRepositoryWriter === true && qualifyingOutcome(c.body))
      return false;
    if (isPersonsComment(c.authorRepositoryWriter === true, c.body))
      return false;
  }
  return true;
}

/**
 * `standsOnProvisionalReply` for one listed thread record, whatever its
 * shape: a truncated or unreadable comment list is never read as standing,
 * so the thread counts as work.
 */
export function listedThreadStandsOnProvisional(t: unknown): boolean {
  if (typeof t !== "object" || t === null) return false;
  const { comments, commentsTruncated } = t as Record<string, unknown>;
  return (
    commentsTruncated === false &&
    Array.isArray(comments) &&
    standsOnProvisionalReply(
      comments.filter(
        (c): c is ListedComment => typeof c === "object" && c !== null,
      ),
    )
  );
}

/**
 * `triage-thread.ts`: a provisional decision is never decided again while
 * it stands. Once a person commented after it, the round parks the thread
 * under `human-thread`, and after that person's answer the thread is
 * triaged like any other.
 */
export function refuseProvisional(
  threadId: string,
  comments: readonly ListedComment[],
  url: string | null,
): void {
  if (standsOnProvisionalReply(comments))
    fail(
      3,
      `triage-thread.ts: thread ${threadId} stands on a provisional decision (${url ?? "no url"}), which is never triaged again. A person's comment on it is parked by the round under human-thread; an unresolve alone changes nothing.`,
    );
}

/**
 * The round gate's unparked threads that stand on a provisional decision:
 * a thread a person unresolved without a word is not work, since nothing
 * reversed it.
 */
export function standingProvisionalKeys(
  threads: ReadonlyArray<{ threadId?: unknown }>,
  parked: ReadonlySet<string>,
): Set<string> {
  return new Set(
    threads
      .filter((t) => !parked.has(String(t.threadId)))
      .filter(listedThreadStandsOnProvisional)
      .map((t) => String(t.threadId)),
  );
}

const lines = (text: string): string[] =>
  text.split("\n").filter((k) => k !== "");

type ParkedSets = {
  keys: Set<string>;
  reversals: Set<string>;
  /** The drive's own structural-churn parks, which hold even live work. */
  selfParked: Set<string>;
  /** Size-budget crossing parks (`size-budget-r<N>`), which hold even live work. */
  budgetParked?: Set<string>;
};

/**
 * The round gate's parked keys, those of them that hold a reversed
 * provisional decision, and the drive's own structural-churn parks; `null`
 * when any could not be read, which the
 * gate takes as INDETERMINATE: an unreadable parked set would re-arm work a
 * person parked. drive-state's stderr is passed through; each read is
 * bounded by the helper deadline, and a fired deadline reads as unreadable.
 */
export async function readParkedSets(ctx: {
  driveStateScript: string;
  pr: string;
  helperTimeoutSec: number;
}): Promise<ParkedSets | null> {
  const snap = await readParkedSetsSnapshot(ctx.pr, CHURN_CLASS, {
    stderr: "inherit",
    scriptPath: ctx.driveStateScript,
  });
  if (snap !== null) {
    if (!snap.ok) return null;
    return {
      keys: snap.parked,
      reversals: snap.reversals,
      selfParked: snap.byClass,
      budgetParked: new Set([...snap.parked].filter(isSizeBudgetKey)),
    };
  }
  const read = (cmd: string, ...args: string[]) =>
    runDriveState([cmd, ctx.pr, ...args], {
      stderr: "inherit",
      timeoutSec: ctx.helperTimeoutSec,
      scriptPath: ctx.driveStateScript,
    });
  const all = await read("parked-keys");
  if (all.code !== 0) return null;
  const reversals = await read("reversal-parked-keys");
  if (reversals.code !== 0) return null;
  const self = await read("class-parked-keys", "--class", CHURN_CLASS);
  if (self.code !== 0) return null;
  const keys = new Set(lines(all.stdout));
  return {
    keys,
    reversals: new Set(lines(reversals.stdout)),
    selfParked: new Set(lines(self.stdout)),
    budgetParked: new Set([...keys].filter(isSizeBudgetKey)),
  };
}

/**
 * Count the parks that have no live review thread or summary finding and
 * still await a person: a reversed provisional decision, wherever it was
 * made, and any other park, whether or not the thread it names is still open.
 */
export function unlistedParkDetails(
  parked: ParkedSets,
  report: {
    openThreadKeys: string[] | null;
    summaryUnaddressedKeys: string[] | null;
    actionableParkKeys: string[] | null;
  },
): {
  reversalParked: number;
  standaloneParked: number;
  standaloneNote: string;
} {
  report.actionableParkKeys = actionableParkKeys(parked);
  const listedKeys = new Set([
    ...(report.openThreadKeys ?? []),
    ...(report.summaryUnaddressedKeys ?? []),
  ]);
  const unlisted = [...parked.keys].filter((key) => !listedKeys.has(key));
  const reversalParked = unlisted.filter((key) =>
    parked.reversals.has(key),
  ).length;
  const standaloneParked = unlisted.filter(
    (key) => !parked.reversals.has(key),
  ).length;
  return {
    reversalParked,
    standaloneParked,
    standaloneNote:
      standaloneParked === 0 ? "" : `, ${standaloneParked} standalone park(s)`,
  };
}

/**
 * The parked keys a hand-back waits on: every park. A park of a thread that
 * has since been resolved is still handed back; the re-arm settles it without
 * an answer when none, no condition note and no unreadable history stands on
 * it, and unparks nothing until every stored park is settled.
 */
export function actionableParkKeys(parked: ParkedSets): string[] {
  return [...parked.keys].sort((a, b) => a.localeCompare(b));
}

/** The first comment a person wrote after a thread's last provisional reply. */
export function reversalInThread(
  comments: readonly CommentLike[],
): CommentLike | null {
  const at = lastProvisionalIndex(comments);
  if (at < 0) return null;
  return (
    comments
      .slice(at + 1)
      .find((c) =>
        isPersonsComment(c.authorRepositoryWriter === true, c.body),
      ) ?? null
  );
}

/** The first `answer <key>:` comment a person wrote on the pull request after `after`. */
export function reversalInConversation(
  conversation: readonly CommentLike[],
  key: string,
  after: string,
): CommentLike | null {
  const since = parseMs(after);
  return (
    conversation.find(
      (c) =>
        parseMs(c.at) > since &&
        answersKey(c.body, key) &&
        isPersonsComment(c.authorRepositoryWriter === true, c.body),
    ) ?? null
  );
}

/**
 * `read`'s reversal; `undefined` when there is none only because a comment's
 * author could not be verified.
 */
export function certainReversal(
  comments: readonly CommentLike[],
  read: (listed: readonly CommentLike[]) => CommentLike | null,
): CommentLike | null | undefined {
  const found = read(comments);
  if (found !== null) return found;
  const possible = comments.map((c) =>
    c.authorRepositoryWriter === null
      ? { ...c, authorRepositoryWriter: true }
      : c,
  );
  return read(possible) === null ? null : undefined;
}

/** A provisional decision's reversal on the forge, `null` for none; or why that is unknown. */
export type ReversalRead = Outcome<CommentLike | null, "unreadable">;

function reversalRead(found: CommentLike | null | undefined): ReversalRead {
  return found === undefined
    ? failed("unreadable", "a comment's author could not be verified")
    : ok(found);
}

/**
 * Read each standing provisional decision's reversal, if any. The pull
 * request's conversation is read once, and only when a `decide` ruling is
 * among them.
 */
export async function readReversals(
  pr: string,
  decisions: readonly UnattendedDecision[],
): Promise<Map<UnattendedDecision, ReversalRead>> {
  const out = new Map<UnattendedDecision, ReversalRead>();
  const needsConversation = decisions.some(
    (d) => d.class === "decide-provisional",
  );
  const conversation = needsConversation
    ? await prCommentsRead(pr)
    : ok<CommentLike[]>([]);
  for (const d of decisions) {
    const key = d.key ?? "";
    if (d.class === "provisional-reply") {
      const thread = await threadComments(key);
      out.set(
        d,
        thread.ok
          ? reversalRead(
              certainReversal(thread.value.comments, reversalInThread),
            )
          : failedBy("unreadable", thread.failure),
      );
    } else
      out.set(
        d,
        conversation.ok
          ? reversalRead(
              certainReversal(conversation.value, (listed) =>
                reversalInConversation(listed, key, d.at),
              ),
            )
          : failedBy(
              "unreadable",
              conversation.failure,
              `the pull request's conversation did not read: ${conversation.failure.reason}`,
            ),
      );
  }
  return out;
}
