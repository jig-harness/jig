// Scope: what a review order assigns and whether a proposal answers exactly
// that. The targets are the order's threads, or those of its frozen snapshot;
// a page of a longer review takes them from the snapshot alone. A proposal
// must answer every target, in order, at the revision that was assigned, and
// may reply only in an assigned thread.
import { canonicalJson } from "./digest.ts";
import { ok, type Outcome, refuse } from "./refusal.ts";

export interface ThreadTarget {
  readonly threadId: string;
  readonly threadRevision: number;
}
export interface FindingTarget {
  readonly sourceKind: string;
  readonly sourceId: string;
  readonly sourceRevision: number;
  readonly findingId: string;
}
interface Page {
  readonly inventoryDigest: string;
  readonly offset: number;
  readonly total: number;
}

/** The parts of a review order that say what is assigned. */
export interface ReviewAssignment {
  readonly prNumber: number;
  readonly headSha: string;
  readonly threads: readonly ThreadTarget[];
  readonly threadsInSnapshot?: boolean;
  readonly reviewPage?: Page;
}
/** The parts of a snapshot a review reads. */
export interface ReviewEvidence {
  readonly pr?: { readonly prNumber: number; readonly headSha: string };
  readonly threads?: readonly ThreadTarget[];
  readonly summaryFindings?: readonly FindingTarget[];
  readonly reviewPage?: Page;
}

export interface ReviewTargets {
  readonly threads: readonly ThreadTarget[];
  readonly findings: readonly FindingTarget[];
}

const MOST_TARGETS = 200;

const threadKey = (t: ThreadTarget): string =>
  canonicalJson([t.threadId, t.threadRevision]);
const findingKey = (f: FindingTarget): string =>
  canonicalJson([f.sourceKind, f.sourceId, f.findingId, f.sourceRevision]);

const malformed = (problem: string) =>
  refuse("invalid-request", `the review order ${problem}`);

/** Whether one target is named twice, at whatever revision. */
function hasRepeats({ threads, findings }: ReviewTargets): boolean {
  const names = [
    ...threads.map((t) => canonicalJson([t.threadId])),
    ...findings.map((f) =>
      canonicalJson([f.sourceKind, f.sourceId, f.findingId]),
    ),
  ];
  return new Set(names).size !== names.length;
}

/** The targets of one page: everything the snapshot holds, which must be that page. */
function pagedTargets(
  order: ReviewAssignment,
  page: Page,
  evidence: ReviewEvidence,
): Outcome<ReviewTargets> {
  if (order.threads.length > 0 || order.threadsInSnapshot !== true)
    return malformed("has a page but takes threads from the order");
  const { pr, threads, summaryFindings: findings, reviewPage } = evidence;
  if (
    pr?.prNumber !== order.prNumber ||
    pr.headSha !== order.headSha ||
    canonicalJson(reviewPage ?? null) !== canonicalJson(page)
  )
    return malformed("and its snapshot are about another page or commit");
  if (threads === undefined || findings === undefined)
    return malformed("has a page whose snapshot lacks a target list");
  return page.offset + threads.length + findings.length > page.total
    ? malformed("has more targets than its page has room for")
    : ok({ threads, findings });
}

function wholeTargets(
  order: ReviewAssignment,
  evidence: ReviewEvidence,
): Outcome<ReviewTargets> {
  if ((evidence.summaryFindings ?? []).length > 0)
    return malformed("has summary findings but no page");
  if (order.threadsInSnapshot === true)
    return order.threads.length === 0
      ? ok({ threads: evidence.threads ?? [], findings: [] })
      : malformed("names its threads twice");
  const known = new Set((evidence.threads ?? order.threads).map(threadKey));
  return order.threads.every((t) => known.has(threadKey(t)))
    ? ok({ threads: order.threads, findings: [] })
    : malformed("names a thread its snapshot does not hold");
}

export function reviewTargets(
  order: ReviewAssignment,
  evidence: ReviewEvidence,
): Outcome<ReviewTargets> {
  const targets =
    order.reviewPage === undefined
      ? wholeTargets(order, evidence)
      : pagedTargets(order, order.reviewPage, evidence);
  if (!targets.ok) return targets;
  const count = targets.value.threads.length + targets.value.findings.length;
  if (count < 1 || count > MOST_TARGETS)
    return malformed(`assigns ${count} targets, not 1 to ${MOST_TARGETS}`);
  return hasRepeats(targets.value)
    ? malformed("assigns one target twice")
    : targets;
}

const isSame = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((key, index) => key === b[index]);

/** Why the outcomes do not answer the assigned targets one for one. */
export function outcomeProblem(
  targets: ReviewTargets,
  threads: readonly ThreadTarget[],
  findings: readonly FindingTarget[],
): string | undefined {
  return isSame(targets.threads.map(threadKey), threads.map(threadKey)) &&
    isSame(targets.findings.map(findingKey), findings.map(findingKey))
    ? undefined
    : "the outcomes are not the assigned targets, one for one and in order";
}

/** Why the replies are not one at most for each assigned thread, and one for each thread reported as replied. */
export function replyProblem(
  targets: ReviewTargets,
  outcomes: readonly (ThreadTarget & { readonly disposition: string })[],
  replies: readonly (ThreadTarget & { readonly body?: string })[],
): string | undefined {
  const assigned = new Set(targets.threads.map(threadKey));
  const replied = replies.map(threadKey);
  if (replied.some((key) => !assigned.has(key)))
    return "a reply names a thread that was not assigned";
  if (new Set(replied).size !== replied.length)
    return "two replies name one thread";
  if (
    outcomes.some(
      (o) => o.disposition === "replied" && !replied.includes(threadKey(o)),
    )
  )
    return "a thread is reported as replied without a reply";
  const byKey = new Map(replies.map((r) => [threadKey(r), r]));
  return outcomes.some((o) => {
    if (o.disposition !== "rejected") return false;
    const reply = byKey.get(threadKey(o));
    return (
      reply === undefined ||
      (reply.body !== undefined && reply.body.trim().length === 0)
    );
  })
    ? "a thread is reported as rejected without a reply"
    : undefined;
}
