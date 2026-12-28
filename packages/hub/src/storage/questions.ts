// Scope: the questions that agents ask people through the Hub
// (docs/adr/ADR-0036): the hold that waits for an answer, the answer a person
// gives, the change of the issue that ends a question, and what the next
// attempt is told. An agent's text is kept and served, and decides nothing.
import type {
  AnsweredQuestion,
  ParkedDecision,
  WorkAnswerRequest,
} from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import type { ViewerAccess } from "../core/viewer/ports.ts";
import {
  changed,
  type Queries,
  readQuery,
  refuse,
  storedInteger,
  unchanged,
} from "./connection.ts";
import { finishedAttempt } from "./finished-attempt.ts";
import { followupOfAttempt } from "./followup.ts";
import { endHeldWishes } from "./merge-wish-rows.ts";
import {
  isolationVerified,
  proposalRecord,
  publicationStarted,
} from "./publication-record.ts";
import { settlementOf } from "./pull-settlement.ts";
import { questionEvidence } from "./question-evidence.ts";
import { ASKED, questionDigest } from "./question-record.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { canonicalJson, decidedNow } from "./records.ts";
import {
  checkReplay,
  conflict,
  instanceGenerationMatches,
  replayIdentity,
  saveReplay,
} from "./replay.ts";
import { closedSinceDispatch } from "./source.ts";
import { decodeOffer } from "./work.ts";
import { sourceItemOf } from "./work-id.ts";

/** After so many questions in a row the work is handed to a person. The
 * follow-up of a merge asks no more than that in all. */
const MAX_IN_A_ROW = 2;

/** A question as its attempt keeps it, in `attempt.proposal`. */
export interface StoredQuestion {
  readonly record: ParkedDecision;
  readonly digest: string;
  readonly askedAtMs: number;
  /** Absent while nobody answered. */
  readonly answer?: {
    readonly requestId: string;
    readonly option: string;
    readonly note?: string;
    readonly actor: string;
    readonly answeredAtMs: number;
  };
}

/** What the name of a question's hold, and of its Inbox item, starts with. */
export const QUESTION_PREFIX = "question:";

const isWaiting = sql`c.p='work' AND c.actor='hub' AND c.action='hold'
  AND c.request_id LIKE 'question:%' AND c.disposition IS NULL`;

const REFUSED = {
  "may-not-ask": "only work on an issue or the follow-up of a merge may ask",
  published: "its result was already being published",
  "not-verified": "its host is not verified to carry questions",
  limit: `the work had already asked ${MAX_IN_A_ROW} times in a row`,
} as const;

/** Of a pull request only the follow-up of its merge asks. */
const isPull = (workId: string) => workId.startsWith("pull:");

/** The questions that the work's newest attempts ended with, oldest first. An
 * attempt that its host gave back without a result does not end the row. A
 * follow-up's row does not end: a failed try leaves its answers in force, so
 * the next one does not ask the same person again. */
function askedInARow(tx: Queries, workId: string): readonly StoredQuestion[] {
  const ends = tx.all<{ terminal: string; proposal: string | null }>(
    sql`SELECT terminal,proposal FROM attempt WHERE p='work' AND work_id=${workId}
      AND terminal IS NOT NULL
      AND (${finishedAttempt("terminal")} OR terminal NOT LIKE 'released:%')
      ${isPull(workId) ? sql`AND terminal=${ASKED}` : sql``}
      ORDER BY attempt_no DESC LIMIT ${MAX_IN_A_ROW}`,
  );
  const other = ends.findIndex(({ terminal }) => terminal !== ASKED);
  return (other < 0 ? ends : ends.slice(0, other))
    .map(({ proposal }) => proposalRecord(proposal)?.question)
    .filter((question) => question !== undefined)
    .toReversed();
}

/** Why the Hub does not put this question to a person. The attempt then ends as
 * any other that failed. */
export function questionRefusal(
  tx: Queries,
  { workId, attempt }: { readonly workId: string; readonly attempt: number },
  hostId: string,
  verifiedHosts: readonly string[],
): string | undefined {
  if (!workId.startsWith("issue:") && !followupOfAttempt(tx, workId, attempt))
    return REFUSED["may-not-ask"];
  if (publicationStarted(tx, workId, attempt)) return REFUSED.published;
  if (!isolationVerified(tx, hostId, verifiedHosts))
    return REFUSED["not-verified"];
  return askedInARow(tx, workId).length >= MAX_IN_A_ROW
    ? REFUSED.limit
    : undefined;
}

export const storedQuestion = (
  record: ParkedDecision,
  askedAtMs: number,
): StoredQuestion => ({ record, digest: questionDigest(record), askedAtMs });

/** Hold the work for an answer and give back the try. The hold's name is the
 * occurrence that an answer has to name. */
export function holdForAnswer(
  tx: Queries,
  opId: string,
  { workId, attempt }: { readonly workId: string; readonly attempt: number },
  nowMs: number,
) {
  tx.run(
    sql`UPDATE work_order SET remaining=remaining+1 WHERE p='work' AND work_id=${workId}`,
  );
  tx.run(sql`INSERT INTO control_request(p,request_id,target,action,actor,revision,arguments)
    VALUES ('work',${`${QUESTION_PREFIX}${opId}`},${workId},'hold','hub',1,
      ${canonicalJson({ attempt, recordedAtMs: nowMs })})`);
}

interface Waiting {
  readonly occurrenceId: string;
  readonly workId: string;
  readonly attempt: number;
  readonly hostId: string;
  readonly proposal: ReturnType<typeof proposalRecord>;
  readonly question: StoredQuestion;
  readonly offer: ReturnType<typeof decodeOffer>;
}

/** The questions that wait for an answer, or only that of one piece of work. */
function waitingQuestions(tx: Queries, workId?: string): readonly Waiting[] {
  return tx
    .all<{
      request_id: string;
      work_id: string;
      attempt_no: bigint;
      host_id: string;
      proposal: string | null;
      payload: string;
    }>(
      sql`SELECT c.request_id,a.work_id,a.attempt_no,a.host_id,a.proposal,o.payload
        FROM control_request AS c
        JOIN attempt AS a ON a.p=c.p AND a.work_id=c.target
          AND a.attempt_no=json_extract(c.arguments,'$.attempt')
        JOIN attempt_recovery AS r ON r.p=a.p AND r.work_id=a.work_id AND r.attempt_no=a.attempt_no
        JOIN offer AS o ON o.p=r.p AND o.offer_id=r.offer_id
        WHERE ${isWaiting} AND a.terminal=${ASKED}
          AND (${workId ?? null} IS NULL OR c.target=${workId ?? null})
        ORDER BY c.request_id`,
    )
    .flatMap((row) => {
      const proposal = proposalRecord(row.proposal);
      const question = proposal?.question;
      return question
        ? [
            {
              occurrenceId: row.request_id,
              workId: row.work_id,
              attempt: storedInteger(row.attempt_no, "attempt number", 1),
              hostId: row.host_id,
              proposal,
              question,
              offer: decodeOffer(row.payload),
            },
          ]
        : [];
    });
}

/** Whether the issue is still the one that the agent asked about. A follow-up
 * asks about a merge, which is final whatever happens to its issue. */
function standing(
  tx: Queries,
  { offer, workId }: Waiting,
): "waits" | "unread" | "changed" | "closed" {
  const { inputs, followup } = offer;
  if (followup) {
    const ref = sourceItemOf(workId);
    const settled = ref && settlementOf(tx, ref);
    return settled?.outcome === "merged" &&
      settled.mergeSha === followup.mergeSha
      ? "waits"
      : "changed";
  }
  if (inputs.some((position) => closedSinceDispatch(tx, position)))
    return "closed";
  const found = inputs.map((position) => questionEvidence(tx, position));
  if (found.includes("changed")) return "changed";
  return found.includes("unknown") ? "unread" : "waits";
}

/** Lift the question's own hold, and no other, and let the work be considered
 * again. The empty prefix keeps the JSON function's subtype out of the row
 * capture. */
function endQuestion(
  tx: Queries,
  { workId, occurrenceId }: Waiting,
  ended: "answered" | "changed" | "closed",
  nowMs: number,
) {
  tx.run(sql`UPDATE control_request SET disposition='superseded',revision=revision+1,
    arguments='' || json_set(arguments,'$.updatedAtMs',${nowMs},'$.ended',${ended})
    WHERE p='work' AND request_id=${occurrenceId}`);
  tx.run(sql`UPDATE work_order SET evaluation=evaluation+1,next_due=${nowMs}
    WHERE p='work' AND work_id=${workId}`);
}

/** The question that a card shows, while it waits. */
export function openQuestion(tx: Queries, workId: string) {
  const [found] = waitingQuestions(tx, workId);
  return (
    found && { occurrenceId: found.occurrenceId, question: found.question }
  );
}

/** What follows the answer that a person gave, or undefined without one. */
export function answeredNext({
  record,
  answer,
}: StoredQuestion): "pass" | "hold" | "person" | undefined {
  const chosen = record.call.options.find(({ id }) => id === answer?.option);
  return chosen && (chosen.next ?? "pass");
}

/** What the offer of an issue or a follow-up tells its host of questions: the
 * ones a person answered, and whether its agent may ask another. */
export function questionsForOffer(tx: Queries, workId: string) {
  const asked = askedInARow(tx, workId);
  return {
    mayAsk: asked.length < MAX_IN_A_ROW,
    answers: asked.flatMap(({ record, digest, answer }): AnsweredQuestion[] =>
      answer
        ? [
            {
              question: record,
              questionDigest: digest,
              decidedBy: "person",
              withinOrder: true,
              option: answer.option,
              ...(answer.note ? { note: answer.note } : {}),
              answeredAtMs: answer.answeredAtMs,
            },
          ]
        : [],
    ),
  };
}

type Intent = WorkAnswerRequest["payload"];

export interface AnswerInput {
  readonly id: string;
  readonly intent: Intent;
  readonly access: ViewerAccess;
  readonly repoId: string;
  readonly generation: number;
  readonly nowMs: number;
  readonly verifiedHosts: readonly string[];
  /** Runs while the same coordinator holds the directory and work locks. */
  readonly verify: () => boolean;
}

interface Receipt {
  readonly requestId: string;
  readonly requestRevision: number;
  readonly recordedAtMs: number;
  readonly state: "recorded";
}

/** The question that this answer names, if it still waits. */
function answered(tx: Queries, { intent, verifiedHosts }: AnswerInput) {
  const waiting = waitingQuestions(tx, intent.workId).find(
    ({ occurrenceId, question }) =>
      occurrenceId === intent.expectedOccurrenceId &&
      question.digest === intent.questionDigest,
  );
  if (!waiting) return conflict("stale-revision");
  const state = standing(tx, waiting);
  if (state === "unread") return refuse("evidence-unread");
  if (state !== "waits") return conflict("stale-revision");
  if (!isolationVerified(tx, waiting.hostId, verifiedHosts))
    return refuse("effect-forbidden");
  const chosen = waiting.question.record.call.options.find(
    ({ id }) => id === intent.option,
  );
  return chosen
    ? ({ ok: true, waiting, chosen } as const)
    : refuse("proposal-mismatch");
}

/** An option can say that no attempt follows until a person releases the work.
 * Who chooses it places that hold, as with the Hold button. */
function holdAsChosen(
  tx: Queries,
  { workId }: Waiting,
  { access, repoId, nowMs }: AnswerInput,
  requestId: string,
) {
  const body = canonicalJson({
    args: {},
    attempt: null,
    reasonDigest: null,
    recordedAtMs: nowMs,
    repoId,
    updatedAtMs: nowMs,
  });
  tx.run(sql`INSERT INTO control_request(p,request_id,target,action,actor,revision,arguments)
    VALUES ('work',${requestId},${workId},'hold',${access.principalId},1,${body})`);
  endHeldWishes(tx, workId, "hold");
}

function answer(
  tx: Queries,
  opId: string,
  input: AnswerInput,
  identity: ReturnType<typeof replayIdentity>,
) {
  const { intent, access, nowMs, generation } = input;
  if (
    !input.verify() ||
    access.grantExpiresAtMs <= nowMs ||
    !instanceGenerationMatches(tx, generation)
  )
    return refuse("grant-stale");
  const prior = checkReplay(tx, identity, "work");
  if (prior.kind === "conflict") return conflict("key-reused");
  if (prior.kind === "prior")
    return { ...unchanged, value: prior.outcome as Receipt };
  const found = answered(tx, input);
  if (!found.ok) return found;
  const { waiting, chosen } = found;
  const requestId = crypto.randomUUID();
  const question: StoredQuestion = {
    ...waiting.question,
    answer: {
      requestId,
      option: intent.option,
      ...(intent.note ? { note: intent.note } : {}),
      actor: access.principalId,
      answeredAtMs: nowMs,
    },
  };
  tx.run(sql`UPDATE attempt SET proposal=${canonicalJson({ ...waiting.proposal, question })}
    WHERE p='work' AND work_id=${waiting.workId} AND attempt_no=${waiting.attempt}`);
  endQuestion(tx, waiting, "answered", nowMs);
  if ((chosen.next ?? "pass") !== "pass")
    holdAsChosen(tx, waiting, input, requestId);
  const value: Receipt = {
    requestId,
    requestRevision: 1,
    state: "recorded",
    recordedAtMs: nowMs,
  };
  saveReplay(tx, identity, "work", opId, value);
  return { ...changed, value };
}

export function questionOperations(
  mutate: RecoveryMutation,
  read: Queries,
  now: () => number,
) {
  const sourcesOf = (found: readonly Waiting[]) => [
    ...new Set(
      found.flatMap(({ offer }) => offer.inputs.map((one) => one.partition)),
    ),
  ];
  return {
    /** Record a person's answer. It lifts the question's own hold. */
    answerQuestion(request: AnswerInput) {
      const { access, intent, id, nowMs } = request;
      const identity = {
        ...replayIdentity(
          access.principalId,
          "OP-VIEW-22",
          { id, idempotencyKey: intent.idempotencyKey },
          intent,
          nowMs,
        ),
        messageId: null,
      };
      const sources = sourcesOf(
        readQuery(() => waitingQuestions(read, intent.workId)),
      );
      return mutate(
        "work",
        ["directory", ...sources],
        (tx, opId) => answer(tx, opId, decidedNow(request, now), identity),
        { retryKey: identity.key },
      );
    },

    /** End the questions whose issue was changed or closed since. */
    async endQuestions(): Promise<void> {
      const ended = readQuery(() =>
        waitingQuestions(read).filter((one) =>
          ["changed", "closed"].includes(standing(read, one)),
        ),
      );
      for (const one of ended)
        await mutate("work", sourcesOf([one]), (tx) => {
          const [found] = waitingQuestions(tx, one.workId);
          const state = found && standing(tx, found);
          if (!found || (state !== "changed" && state !== "closed"))
            return unchanged;
          endQuestion(tx, found, state, decidedNow({ nowMs: 0 }, now).nowMs);
          return changed;
        });
    },

    /** Whether the next attempt has to be told of a person's answer. */
    hasAnswers: (workId: string): boolean =>
      readQuery(() => questionsForOffer(read, workId).answers.length > 0),
  };
}
