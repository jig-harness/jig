/**
 * A question's durable record (`QuestionRecord`): one identity for one
 * occurrence of a question, whatever tick or framing shows it, the station
 * that receives its answer, and the answer's two separate stages. An answer
 * that was sent is never read as carried out: only the station's own word on
 * it (`station_answers`, or a park's receipt) is a receipt. How a question
 * that left the line ended is `question-end.ts`.
 *
 * The identity is a digest of the repository, the target, the decision's kind
 * and key, and when this occurrence began: the park's own time, which the
 * drive ledger records and every host reads alike, else when the need began.
 * The framing's digest is no part of it: it is the record's `version`. A
 * question the line before already held keeps its identity, also where the
 * need is a group of releases whose target moved on (`need-identity.ts`).
 */
import { createHash } from "node:crypto";
import type { LineDecision, LineNeed } from "./dashboard-contract.ts";
import type {
  AnswerReceipt,
  QuestionRecord,
} from "./line-evidence-contract.ts";
import { continues, sameTarget } from "./need-identity.ts";
import {
  answeredOn,
  sentAs,
  type Stages,
  stationReceipt,
} from "./question-end.ts";

/** The identity of the question `kind` and `key` ask about `target`, in the occurrence that began at `began`. */
export function questionId(
  { repo, target }: Pick<LineNeed, "repo" | "target">,
  { kind, key }: Pick<LineDecision, "kind" | "key">,
  began: string,
): string {
  const occurrence = [repo, target, kind, key, began];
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
function countedAnswer(decision: LineDecision): Stages | null {
  const { acted } = decision;
  if (acted === undefined) return null;
  // A counted answer is named by its comment's link and the time it counts from, when known.
  const [url, at] = (acted.answer ?? "").split(" ");
  if (!url) return null;
  return {
    sent: {
      actor: acted.author,
      authenticatedBy: acted.authenticatedBy ?? answeredOn(decision),
      at: at || null,
      option: acted.option,
      url,
    },
    receipt: stationReceipt(acted.outcome, acted.detail),
  };
}

/** The newest answer a person posted that no station has counted. */
function postedAnswer(decision: LineDecision): Stages {
  const newest = [...(decision.answers ?? [])].sort((a, b) =>
    b.at.localeCompare(a.at),
  )[0];
  if (newest === undefined) return { sent: null, receipt: null };
  const receipt: AnswerReceipt | null =
    newest.stale === undefined
      ? null
      : {
          outcome: "expired",
          at: null,
          detail: "the question was framed again after this answer",
        };
  return {
    sent: sentAs(newest, newest.authenticatedBy ?? answeredOn(decision)),
    receipt,
  };
}

/** One decision's record; `known` is the identity the line before gave it. */
function recordOf(
  need: LineNeed,
  decision: LineDecision,
  known: string | undefined,
): QuestionRecord {
  return {
    id: known ?? questionId(need, decision, decision.parkedAt ?? need.since),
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

/**
 * The needs of the line before that `need` goes on with, its own target's
 * first. One whose target another need of this line still has is that need's.
 */
function earlierOf(
  need: LineNeed,
  needs: readonly LineNeed[],
  before: readonly LineNeed[],
): LineNeed[] {
  const own = before.filter((b) => sameTarget(b, need));
  const moved = before.filter(
    (b) => continues(b, need) && !needs.some((n) => sameTarget(b, n)),
  );
  return [...own, ...moved];
}

/** The identity the line before gave the same occurrence of the question: the same key and park time, on a need this one goes on with. */
function knownIdentity(
  decision: LineDecision,
  earlier: readonly LineNeed[],
  given: ReadonlySet<string>,
): string | undefined {
  return earlier
    .flatMap((n) => n.decisions)
    .flatMap((d) =>
      d.key === decision.key &&
      d.kind === decision.kind &&
      d.parkedAt === decision.parkedAt
        ? (d.questionRecord?.id ?? [])
        : [],
    )
    .find((id) => !given.has(id));
}

/** `needs` with each decision's durable record. An identity of the line before goes to one question only: where a group of releases split, the other part asks a question of its own. */
export function questionRecords(
  needs: readonly LineNeed[],
  before: readonly LineNeed[],
): LineNeed[] {
  const given = new Set<string>();
  return needs.map((need) => {
    if (need.decisions.length === 0) return need;
    const earlier = earlierOf(need, needs, before);
    const decisions = need.decisions.map((decision) => {
      const known = knownIdentity(decision, earlier, given);
      const questionRecord = recordOf(need, decision, known);
      given.add(questionRecord.id);
      return { ...decision, questionRecord };
    });
    return { ...need, decisions };
  });
}
