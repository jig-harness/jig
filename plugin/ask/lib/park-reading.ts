/** The answer read shared by ask, send and the drive's classifier. */
import {
  parkAnswers,
  type ThreadComments,
} from "../../skills/drive-pr/scripts/lib/driver/rearm.ts";
import {
  THREAD_BATCH_SIZE,
  threadCommentsBatch,
  verifyParkComments,
} from "../../skills/drive-pr/scripts/lib/thread-comments.ts";
import type { RepositoryAuthorTrust } from "../../shared/trusted-authors.ts";
import type { ParkReading } from "../../dispatch/lib/sources/ledgers.ts";
import type { Ledger } from "../../skills/drive-pr/scripts/lib/state/ledger.ts";
import type { PendingAnswer } from "../../skills/drive-pr/scripts/lib/state/pass-handoff.ts";
import type { AskContext } from "./station.ts";
import { within, PAST_DEADLINE } from "./reading.ts";
import type { ThreadEntry } from "./answer.ts";
import { answerView } from "../../shared/decision-card.ts";
import { decisionOf } from "../../dispatch/lib/line-decision.ts";
import { renderParkedDecision } from "../../shared/decisions/park.ts";
import {
  framedDecisionLines,
  type ParkedItem,
} from "../../skills/drive-pr/scripts/lib/state/park-frame.ts";

export type ParkAnswers = Awaited<ReturnType<typeof parkAnswers>>;

/** The ledger's parked questions, answered by the shared read of all their comments. */
export function parkedQuestions(
  ledger: Ledger,
  found: ParkAnswers | null,
): {
  key: string;
  kind: string;
  reason: string;
  answered: boolean;
}[] {
  return ledger.parked.map((p) => ({
    key: p.key,
    kind: p.kind,
    reason: p.reason,
    answered:
      found !== null &&
      !("unreadable" in found) &&
      found.unread.length === 0 &&
      found.answered.some((v) => v.key === p.key),
  }));
}

export type ParkContext = AskContext & { trust: RepositoryAuthorTrust };

/** Count each batch once and report completeness separately for every key. */
export async function readParkThreads(
  ctx: ParkContext,
  pr: number,
  keys: readonly string[],
): Promise<Map<string, ThreadComments>> {
  const found = new Map<string, ThreadComments>();
  const unique = [...new Set(keys)];
  for (let i = 0; i < unique.length; i += THREAD_BATCH_SIZE) {
    const batch = unique.slice(i, i + THREAD_BATCH_SIZE);
    const sec = ctx.reading.sourceSec();
    const got = await within(sec, () => {
      ctx.reading.forgeCall();
      return threadCommentsBatch(batch, ctx.address.repo, pr, sec);
    });
    const detail =
      sec === 0
        ? PAST_DEADLINE
        : got === null
          ? `the thread read exceeded its ${sec} s deadline`
          : "the thread comments did not read";
    await Promise.all(
      batch.map(async (key) => {
        const thread = got?.value.threads.get(key);
        const record = `park-answer-thread:${key}`;
        if (thread === undefined) {
          ctx.reading.note({
            record,
            read: false,
            detail: got?.value.failures.get(key) ?? detail,
          });
          return;
        }
        ctx.reading.note({ record, read: true });
        const comments = await verifyParkComments(
          thread.comments,
          ctx.trust,
          ctx.login,
        );
        found.set(key, { ...thread, comments });
      }),
    );
  }
  return found;
}

/** The same thread reads as the re-arm, counted and bounded by this answer's deadline. */
export async function readParkAnswers(
  ctx: ParkContext,
  pr: number,
  ledger: Ledger,
  listing: readonly unknown[] | null,
): Promise<ParkAnswers> {
  if (listing === null) return { unreadable: "the pull request's comments" };
  const threads = await readParkThreads(
    ctx,
    pr,
    ledger.parked.filter((p) => p.kind === "thread").map((p) => p.key),
  );
  const found = await parkAnswers(
    pr,
    ledger.parked,
    ctx.address.repo,
    listing,
    {
      threadComments: async (key) => threads.get(key) ?? null,
    },
  );
  const complete = !("unreadable" in found) && found.unread.length === 0;
  ctx.reading.note({
    record: "park-answers",
    read: complete,
    ...(complete
      ? {}
      : { detail: "not every place an answer could be was read" }),
  });
  return found;
}

/** A classifier uses no partial answer history as proof of a settled item. */
export function parkReading(found: ParkAnswers | null): ParkReading {
  if (found === null) return { unreadable: "its parks" };
  if ("unreadable" in found) return found;
  if (found.unread.length > 0)
    return {
      unreadable: found.unread.map((p) => `${p.kind} ${p.key}`).join(", "),
    };
  return {
    answered: found.answered.length,
    waiting: found.waiting.map((p) => `${p.kind} ${p.key}`),
    disputed: found.disputed.map((d) => `${d.item.kind} ${d.item.key}`),
  };
}

/** A person's answer, including the shared parser's interpretation. */
export function answerText(answer: PendingAnswer): string {
  const choice = answer.choice;
  if (answer.stale === true)
    return `stale answer naming framing ${answer.digest ?? "unknown"}: ${answer.body}`;
  return choice === undefined
    ? `free answer: ${answer.body}`
    : `structured answer: chose ${choice.option}${choice.recommended ? " (recommended)" : ""}${choice.note === undefined ? "" : `; note: ${choice.note}`}`;
}

/** What an answer entry adds to its words: the item's key and what the answer chose, as every reader reads it (`shared/decision-card.ts`). */
export function answerFields(
  key: string,
  answer: PendingAnswer,
): Pick<ThreadEntry, "key" | "choice" | "note" | "free" | "stale"> {
  const { author: _a, at: _t, url: _u, ...chose } = answerView(answer);
  return { key, ...chose };
}

/** A parked item as a question entry: the decision as the drive framed it, with its key, digest and numbered options, as the tick's line carries them. */
export function questionEntry(
  p: ParkedItem,
  heartbeat: string,
  from: string,
  record: ThreadEntry["record"],
): ThreadEntry {
  const read = decisionOf({
    key: p.key,
    kind: p.kind,
    ...(p.digest === undefined ? {} : { digest: p.digest }),
    ...(p.decision === undefined ? {} : { decision: p.decision }),
    lines: framedDecisionLines(p),
  });
  return {
    at: p.at ?? heartbeat,
    kind: "question",
    from,
    to: "a person",
    // The decision's question, as the drive framed it.
    text:
      p.decision === undefined ? p.reason : renderParkedDecision(p.decision),
    record,
    key: p.key,
    ...(p.digest === undefined ? {} : { digest: p.digest }),
    ...((read.options ?? []).length === 0 ? {} : { options: read.options }),
  };
}

/** Review-thread replies are absent from the pull request's conversation. */
export function parkAnswerEntries(
  found: ParkAnswers | null,
  address: string,
): ThreadEntry[] {
  if (found === null || "unreadable" in found) return [];
  const answers = [
    ...found.answered.map((v) => ({
      key: v.key,
      answers: v.answers,
      disputed: false,
      partial: false,
    })),
    ...found.disputed.map((v) => ({
      key: v.item.key,
      answers: v.answers,
      disputed: true,
      partial: false,
    })),
    ...found.partial.map((v) => ({
      key: v.key,
      answers: v.answers,
      disputed: false,
      partial: true,
    })),
    // Every other item with answers, a stale one among them, with each person's latest.
    ...found.responses.map((v) => ({
      key: v.item.key,
      answers: v.answers,
      disputed: false,
      partial: false,
    })),
  ]
    .reduce<
      {
        key: string;
        answers: PendingAnswer[];
        disputed: boolean;
        partial: boolean;
      }[]
    >((entries, value) => {
      const existing = entries.find((entry) => entry.key === value.key);
      if (existing === undefined) entries.push(value);
      else {
        existing.disputed ||= value.disputed;
        existing.partial ||= value.partial;
      }
      return entries;
    }, [])
    .flatMap((v) =>
      v.answers.map((a) => ({
        at: a.at,
        kind: "answer" as const,
        from: a.author,
        to: address,
        text: `${v.disputed ? "disputed " : v.partial ? "partial " : ""}${v.key}: ${answerText(a)}`,
        record: { kind: "pull-request-comment", url: a.url },
        ...answerFields(v.key, a),
      })),
    );
  return [
    ...answers,
    ...found.notes.map((n) => ({
      at: n.at,
      kind: "answer" as const,
      from: n.author,
      to: address,
      text: `${n.item.key}: note with no answer: ${n.note}`,
      record: { kind: "pull-request-comment", url: n.url },
      key: n.item.key,
    })),
  ];
}

/** Classification is visible in the ordinary text answer as well as its thread. */
export function parkAnswerSummary(found: ParkAnswers | null): string[] {
  if (found === null || "unreadable" in found) return [];
  return [
    ...found.answered.map(
      (v) =>
        `${v.key}: ${v.answers.every((a) => a.choice === undefined) ? "free answer" : `structured answer choosing ${v.answers[0]?.choice?.option ?? ""}`}`,
    ),
    ...found.disputed.map((v) => `${v.item.key}: disputed answers`),
    ...found.stale.map(
      (v) => `${v.item.key}: stale answer naming an earlier framing`,
    ),
    ...found.notes.map((v) => `${v.item.key}: note with no answer`),
  ];
}
