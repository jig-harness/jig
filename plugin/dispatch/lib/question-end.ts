/**
 * How each question of a need ended, from that question's own evidence: the
 * answer its station took, the receipt of its park, or the answers this tick
 * read for it. A need can ask several questions, so an answer to one is never
 * read as an answer to another: each is matched by its key, its framing's
 * digest and when it was parked.
 *
 * | What the tick holds of the question | Sent | Receipt |
 * | --- | --- | --- |
 * | an answer its station carried out, or took and has not settled | that answer | `acted`, or none yet |
 * | its park's receipt | the answer the receipt names | `acted` |
 * | the answers read for its park, before the re-arm carries them out | the first of them | none yet |
 * | its park handed on, withdrawn or resolved, or nothing | what was sent before, if anything | `expired` for that answer |
 */
import type { ShownAnswer } from "../../shared/decision-card.ts";
import type { LineDecision, LineNeed } from "./dashboard-contract.ts";
import type {
  AnswerReceipt,
  AnswerSent,
  QuestionRecord,
} from "./line-evidence-contract.ts";
import type { ParkLeft } from "./park-events.ts";
import type { AnsweredPark } from "./types.ts";

/** A person's answer a station took, as `station_answers` holds it. */
export interface AnswerSeen {
  /** The decision it answers. */
  key: string;
  /** The framing it answers: a key can be framed again with another digest. */
  digest: string;
  author: string;
  /** The system that named `author`, when the dashboard's own send vouched for it. */
  authenticatedBy?: AnswerSent["authenticatedBy"];
  option: string;
  answer: string;
  claimedAt: string;
  outcome: "done" | "refused" | "held" | null;
  detail: string | null;
}

/** The answers read this tick for a park that waits for its re-arm. */
export type ParkAnswered = AnsweredPark & { repo: string; target: string };

/** What the tick holds that says how a question ended. */
export interface AnswerEvidence {
  /** The answers taken for a target since a time, newest first. */
  answers: (repo: string, target: string, since: string) => AnswerSeen[];
  /** The parks that left the ledgers this tick. */
  parks: readonly ParkLeft[];
  /** The parks whose answers this tick read; their re-arm is still to come. */
  answered: readonly ParkAnswered[];
}

/** The two stages of an answer. */
export type Stages = Pick<QuestionRecord, "sent" | "receipt">;

/** The system whose comment an answer to this decision is. */
export const answeredOn = (decision: LineDecision): "forge" | "tracker" =>
  decision.answer?.on === "tracker" ? "tracker" : "forge";

/** What the station did with an answer it took; `null` while it has not written it. */
export function stationReceipt(
  outcome: AnswerSeen["outcome"],
  detail: string | null,
): AnswerReceipt | null {
  if (outcome === null) return null;
  // The station's record keeps no time of its outcome.
  return {
    outcome: outcome === "done" ? "acted" : outcome,
    at: null,
    detail,
  };
}

/** One person's answer as a comment gave it. */
export const sentAs = (
  answer: ShownAnswer,
  authenticatedBy: AnswerSent["authenticatedBy"],
): AnswerSent => ({
  actor: answer.author,
  authenticatedBy,
  at: answer.at,
  option: answer.choice?.option ?? null,
  url: answer.url,
});

/** Whether the answer is to this occurrence of the decision: its key, and its digest when the framing carries one. */
export function answersDecision(
  a: { key: string; digest: string },
  d: LineDecision,
): boolean {
  return d.key === a.key && (d.digest === undefined || d.digest === a.digest);
}

const agrees = (
  a: string | null | undefined,
  b: string | null | undefined,
): boolean => a == null || b == null || a === b;

/** Whether `park` is the park of decision `d` of `need`: its key, its framing and when it was parked, where both name them. */
export function parksDecision(
  park: {
    repo: string;
    target: string;
    key: string;
    digest?: string | null;
    parkedAt?: string | null;
  },
  need: Pick<LineNeed, "repo" | "target" | "cause">,
  d: LineDecision,
): boolean {
  return (
    need.cause === "parked" &&
    park.repo === need.repo &&
    park.target === need.target &&
    park.key === d.key &&
    agrees(park.digest, d.digest) &&
    agrees(park.parkedAt, d.parkedAt)
  );
}

/** How a park no person's answer settled left. */
export function unansweredPark(outcome: ParkLeft["outcome"]): string {
  if (outcome === "provisional")
    return "handed on unanswered, to be decided provisionally";
  return outcome === "resolved-thread"
    ? "the thread was already resolved on the forge, without a human answer"
    : "the park left its ledger: it was withdrawn or framed again";
}

/** The stages of a question nothing answered: an answer still waiting then answers nothing any more. */
const overtaken = (
  { sent, receipt }: Stages,
  at: string,
  detail: string,
): Stages =>
  sent === null || receipt !== null
    ? { sent, receipt }
    : { sent, receipt: { outcome: "expired", at, detail } };

/** The answer already recorded as sent, as `answers` now gives it, else the first of them. */
const namedIn = (
  answers: readonly ShownAnswer[],
  sent: AnswerSent | null,
): ShownAnswer | undefined =>
  answers.find((a) => a.url === sent?.url) ?? answers[0];

/** The stages of a question once its park left the ledger. */
export function parkStages(before: Stages, park: ParkLeft): Stages {
  const { outcome, at } = park;
  if (outcome !== "answered")
    return overtaken(before, at, unansweredPark(outcome));
  const answer = namedIn(park.answers, before.sent);
  const sent = answer === undefined ? before.sent : sentAs(answer, "forge");
  // With no identified answer, a station receipt would be attributed to none: keep it unclaimed.
  if (sent === null) return { sent: null, receipt: null };
  return {
    sent,
    receipt: {
      outcome: "acted",
      at,
      detail: park.words.join("; ") || "answered",
    },
  };
}

/** The stages of an answer a station took. */
export function stationStages(a: AnswerSeen, decision: LineDecision): Stages {
  // A counted answer is named by its comment's link and the time it counts from.
  const [url, at] = a.answer.split(" ");
  return {
    sent: {
      actor: a.author,
      authenticatedBy: a.authenticatedBy ?? answeredOn(decision),
      at: at || null,
      option: a.option,
      url: url || null,
    },
    receipt: stationReceipt(a.outcome, a.detail),
  };
}

/** The stages `decision`'s own evidence gives its answer; `null` where the tick holds none for it. */
export function endOf(
  need: LineNeed,
  decision: LineDecision,
  before: Stages,
  ev: AnswerEvidence,
): Stages | null {
  const taken = ev
    .answers(need.repo, need.target, need.since)
    .filter((a) => answersDecision(a, decision));
  const counted =
    taken.find((a) => a.outcome === "done") ??
    taken.find((a) => a.outcome === null);
  if (counted !== undefined) return stationStages(counted, decision);
  const park = ev.parks.find((p) => parksDecision(p, need, decision));
  if (park !== undefined) return parkStages(before, park);
  const read = ev.answered.find((p) => parksDecision(p, need, decision));
  const answer = namedIn(read?.answers ?? [], before.sent);
  return answer === undefined
    ? null
    : { sent: sentAs(answer, "forge"), receipt: null };
}

/** The records of the questions `need` asked once it left at `at` for the reason `how`. */
export function settledQuestions(
  need: LineNeed,
  ev: AnswerEvidence,
  at: string,
  how: string,
): QuestionRecord[] {
  return need.decisions.flatMap((decision): QuestionRecord[] => {
    const record = decision.questionRecord;
    return record === undefined
      ? []
      : [
          {
            ...record,
            ...(endOf(need, decision, record, ev) ??
              overtaken(record, at, how)),
          },
        ];
  });
}
