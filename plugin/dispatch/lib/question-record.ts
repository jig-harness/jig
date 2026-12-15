/**
 * A question's durable record (`QuestionRecord`): one identity for one
 * occurrence of a question, whatever tick or framing shows it, the station
 * that receives its answer, and the answer's two separate stages. An answer
 * that was sent is never read as carried out: only the station's own word on
 * it (`station_answers`, or a park's receipt) is a receipt.
 *
 * The identity is a digest of the repository, the target, the decision's kind
 * and key, and when this occurrence began: the park's own time, which the
 * drive ledger records and every host reads alike, else when the need began.
 * The framing's digest is no part of it: it is the record's `version`. A
 * question the line before already held keeps its identity.
 */
import { createHash } from "node:crypto";
import type {
  LineDecision,
  LineNeed,
  LineSettled,
} from "./dashboard-contract.ts";
import type {
  AnswerReceipt,
  AnswerSent,
  QuestionRecord,
} from "./line-evidence-contract.ts";

const RECEIPTS = { done: "acted", held: "held", refused: "refused" } as const;

/** The system whose comment an answer to this need is. */
const answeredOn = (decision: LineDecision): "forge" | "tracker" =>
  decision.answer?.on === "tracker" ? "tracker" : "forge";

function identity(need: LineNeed, decision: LineDecision): string {
  const occurrence = [
    need.repo,
    need.target,
    decision.kind,
    decision.key,
    decision.parkedAt ?? need.since,
  ];
  const digest = createHash("sha256").update(JSON.stringify(occurrence));
  return `question-${digest.digest("hex").slice(0, 24)}`;
}

/** The address an answer is sent to: the station's own, or the drive for its park. */
function receiverOf(need: LineNeed, decision: LineDecision): string | null {
  if (decision.answer !== undefined) return decision.answer.address;
  return need.cause === "parked" && need.pr !== null
    ? `drive@${need.repo}#${need.pr}`
    : null;
}

/** The answer a station counted, and its word on it. */
function countedAnswer(
  decision: LineDecision,
): Pick<QuestionRecord, "sent" | "receipt"> | null {
  const { acted } = decision;
  if (acted === undefined) return null;
  // A counted answer is named by its comment's link and the time it counts from.
  const [url, at] = (acted.answer ?? "").split(" ");
  if (!url || !at) return null;
  return {
    sent: {
      actor: acted.author,
      authenticatedBy: answeredOn(decision),
      at,
      option: acted.option,
      url,
    },
    receipt:
      acted.outcome === null
        ? null
        : { outcome: RECEIPTS[acted.outcome], at: null, detail: acted.detail },
  };
}

/** The newest answer a person posted that no station has counted. */
function postedAnswer(
  decision: LineDecision,
): Pick<QuestionRecord, "sent" | "receipt"> {
  const newest = [...(decision.answers ?? [])].sort((a, b) =>
    b.at.localeCompare(a.at),
  )[0];
  if (newest === undefined) return { sent: null, receipt: null };
  const sent: AnswerSent = {
    actor: newest.author,
    authenticatedBy: answeredOn(decision),
    at: newest.at,
    option: newest.choice?.option ?? null,
    url: newest.url,
  };
  const receipt: AnswerReceipt | null =
    newest.stale === undefined
      ? null
      : {
          outcome: "expired",
          at: null,
          detail: "the question was framed again after this answer",
        };
  return { sent, receipt };
}

/** One decision's record; `known` is the identity the line before gave it. */
function recordOf(
  need: LineNeed,
  decision: LineDecision,
  known: string | undefined,
): QuestionRecord {
  return {
    id: known ?? identity(need, decision),
    version: decision.digest ?? null,
    receiver: receiverOf(need, decision),
    evidence:
      need.url === null
        ? []
        : [
            {
              kind: need.pr === null ? "item" : "pull-request",
              label: need.target,
              url: need.url,
            },
          ],
    ...(countedAnswer(decision) ?? postedAnswer(decision)),
  };
}

/** The identity an earlier line gave the same occurrence: the same need, key and park time. */
function knownIdentity(
  need: LineNeed,
  decision: LineDecision,
  before: readonly LineNeed[],
): string | undefined {
  return before
    .find(
      (n) =>
        n.repo === need.repo &&
        n.target === need.target &&
        n.cause === need.cause,
    )
    ?.decisions.find(
      (d) =>
        d.key === decision.key &&
        d.kind === decision.kind &&
        d.parkedAt === decision.parkedAt,
    )?.questionRecord?.id;
}

/** `needs` with each decision's durable record. */
export function questionRecords(
  needs: readonly LineNeed[],
  before: readonly LineNeed[],
): LineNeed[] {
  return needs.map((need) =>
    need.decisions.length === 0
      ? need
      : {
          ...need,
          decisions: need.decisions.map((decision) => ({
            ...decision,
            questionRecord: recordOf(
              need,
              decision,
              knownIdentity(need, decision, before),
            ),
          })),
        },
  );
}

/** What settled a need, as its questions' records need it. */
type Settlement = Pick<
  LineSettled,
  "by" | "who" | "at" | "option" | "answer" | "how" | "outcome"
>;

/** A question whose answer settled the need: the station's word is what became of it. */
function answered(
  record: QuestionRecord,
  decision: LineDecision,
  settled: Settlement & { who: string },
): QuestionRecord {
  const { outcome, at, how: detail } = settled;
  return {
    ...record,
    sent: {
      actor: settled.who,
      authenticatedBy: answeredOn(decision),
      at:
        record.sent !== null && record.sent.url === settled.answer
          ? record.sent.at
          : settled.at,
      option: settled.option,
      url: settled.answer,
    },
    receipt:
      outcome === "left"
        ? { outcome: "acted", at, detail }
        : { outcome, at: null, detail },
  };
}

/** A question whose need left for another reason: an answer still waiting then answers nothing any more. */
const overtaken = (
  record: QuestionRecord,
  { at, how }: Settlement,
): QuestionRecord =>
  record.sent === null || record.receipt !== null
    ? record
    : { ...record, receipt: { outcome: "expired", at, detail: how } };

/** The records of the questions `need` asked once it was settled: the answer that settled it was acted on, held or refused, and one still waiting when the need left for another reason has expired. */
export function settledQuestions(
  need: LineNeed,
  settled: Settlement,
): Pick<LineSettled, "questions"> {
  const { who } = settled;
  const person = settled.by === "person" && who !== null;
  const questions = need.decisions.flatMap((decision): QuestionRecord[] => {
    const record = decision.questionRecord;
    if (record === undefined) return [];
    return [
      person
        ? answered(record, decision, { ...settled, who })
        : overtaken(record, settled),
    ];
  });
  return questions.length === 0 ? {} : { questions };
}
