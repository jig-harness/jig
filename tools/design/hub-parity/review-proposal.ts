/** Whether a worker's proposal answers exactly the page its order was handed. */
import { isRecord } from "../../../lib/record.ts";
import type { Fault } from "./review-faults.ts";
import { findingsIn, frameIssues } from "./review-frames.ts";
import { type Finding, nameOf } from "./review-inventory.ts";
import type { ReviewPage } from "./review-orders.ts";
import type { Proposal } from "./review-worker.ts";

type Fields = Record<string, unknown>;

/** What the dispatcher recorded before it handed the page off. */
export interface Handed {
  order: string;
  workId: string;
  attempt: number;
  evidenceRevision: number;
  page: ReviewPage;
  findings: Finding[];
}

export interface Refusal {
  code: string;
  /** Why the protocol rejects the frame, when it does. */
  issues?: string[];
}

export const outcomesOf = (payload: Fields): Finding[] =>
  findingsIn(payload.threadOutcomes, payload.summaryOutcomes);

/** The threads a proposal answers `needs-human`: only a person may settle them. */
export const awaitingPerson = (payload: Fields): Finding[] =>
  findingsIn(
    Array.isArray(payload.threadOutcomes)
      ? payload.threadOutcomes.filter(
          (t) => isRecord(t) && t.disposition === "needs-human",
        )
      : [],
    [],
  );

const isThread = (f: Finding) => f.kind === "thread";
const ids = (findings: readonly Finding[]) =>
  findings.map((f) => nameOf({ ...f, revision: 0 }));
const equal = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((name, i) => name === b[i]);

/** What the reply must repeat, as it was handed out and as it came back. */
function bindings(
  { frame }: Proposal,
  handed: Handed,
): [Fault, unknown, unknown][] {
  const { workId, attempt, reviewPage } = frame.payload;
  const page = reviewPage as ReviewPage;
  return [
    ["accept-other-order", handed.order, frame.replyTo],
    ["accept-other-work", handed.workId, workId],
    ["accept-other-attempt", handed.attempt, attempt],
    ["accept-other-offset", handed.page.offset, page.offset],
    ["accept-other-total", handed.page.total, page.total],
    [
      "accept-other-inventory",
      handed.page.inventoryDigest,
      page.inventoryDigest,
    ],
  ];
}

/** Each weaker comparison of a page with its outcomes that a candidate could make. */
const WEAKER: Partial<
  Record<Fault, (got: Finding[], want: Finding[]) => boolean>
> = {
  "accept-missing-outcome": (got, want) =>
    got.every((f) => names(want).includes(nameOf(f))),
  "accept-extra-outcome": (got, want) =>
    want.every((f) => names(got).includes(nameOf(f))),
  "accept-reordered-outcomes": (got, want) =>
    equal(
      names(got).toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
      names(want).toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    ),
  "accept-outcome-revision": (got, want) => equal(ids(got), ids(want)),
  "accept-swapped-outcome": (got, want) => got.length === want.length,
  "accept-any-summary": (got, want) =>
    got.length === want.length &&
    equal(names(got.filter(isThread)), names(want.filter(isThread))),
};

const names = (findings: readonly Finding[]) => findings.map(nameOf);

/** Outcomes answer a page one for one: the same findings and revisions, in its order. */
const answersPage = (
  got: Finding[],
  want: Finding[],
  fault: Fault | undefined,
): boolean =>
  equal(names(got), names(want)) ||
  (fault !== undefined && WEAKER[fault]?.(got, want) === true);

/** Why a write to this target is refused, given the threads that were answered. */
export function threadIssue(
  target: Finding,
  answered: readonly Finding[],
): "stale-revision" | "effect-forbidden" | null {
  if (target.kind !== "thread") return "effect-forbidden";
  if (names(answered).includes(nameOf(target))) return null;
  return ids(answered).includes(nameOf({ ...target, revision: 0 }))
    ? "stale-revision"
    : "effect-forbidden";
}

function replyIssue(
  { replies }: Proposal,
  handed: Handed,
  fault: Fault | undefined,
): string | null {
  const dropped =
    fault === "allow-unassigned-reply"
      ? "effect-forbidden"
      : fault === "reply-ignores-revision" && "stale-revision";
  const issues = replies.map((r) => threadIssue(r, handed.findings));
  return issues.find((issue) => issue !== null && issue !== dropped) ?? null;
}

/** The first thing wrong with a whole proposal, or null to accept it. */
export function proposalIssue(
  proposal: Proposal,
  handed: Handed,
  fault: Fault | undefined,
): Refusal | null {
  const { payload } = proposal.frame;
  const issues = frameIssues("review.proposed", proposal.frame);
  if (issues.length > 0 && fault !== "accept-invalid-frame")
    return { code: "invalid-request", issues };
  const other = bindings(proposal, handed).some(
    ([skipped, want, got]) => want !== got && fault !== skipped,
  );
  if (other) return { code: "binding-mismatch" };
  if (
    payload.evidenceRevision !== handed.evidenceRevision &&
    fault !== "accept-stale-proposal"
  )
    return { code: "stale-revision" };
  if (!answersPage(outcomesOf(payload), handed.findings, fault))
    return { code: "page-mismatch" };
  const reply = replyIssue(proposal, handed, fault);
  return reply ? { code: reply } : null;
}
