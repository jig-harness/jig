/**
 * The conditions the review cases must show between them. Each is read from a
 * case's steps and its handwritten expectation, never from its title, so a
 * case that stops showing its condition no longer counts.
 */
import { type Finding, expand } from "./review-inventory.ts";
import type { Change, Result, ReviewCase, Step } from "./review-types.ts";

type Condition = (c: ReviewCase) => boolean;
type StepOf<K extends Step["do"]> = Extract<Step, { do: K }>;

function steps<K extends Step["do"]>(c: ReviewCase, kind: K): StepOf<K>[] {
  return c.steps.filter((s): s is StepOf<K> => s.do === kind);
}

const refusedWith = (c: ReviewCase, at: number, code: string) =>
  c.expect.refusals.some((r) => r.at === at && r.code === code);

/** Some step of this kind is refused with this code. */
const refuses = (c: ReviewCase, kind: Step["do"], code: string) =>
  c.steps.some((s) => s.do === kind && refusedWith(c, s.at, code));

const isThread = (f: Finding) => f.kind === "thread";
const source = (c: ReviewCase) => expand(c.inventory.findings);
const completes = (c: ReviewCase) =>
  c.expect.covered && c.expect.admittedWrites.length > 0;

/** A merge is refused and no write is admitted, so nothing rests on the evidence. */
const admitsNothing = (c: ReviewCase) =>
  c.expect.admittedWrites.length === 0 &&
  steps(c, "write").some((w) => c.expect.refusals.some((r) => r.at === w.at));

function mixedPage(c: ReviewCase): boolean {
  const all = source(c);
  return (
    c.inventory.pages.length === 1 &&
    all.some(isThread) &&
    !all.every(isThread) &&
    completes(c)
  );
}

function overflow(c: ReviewCase): boolean {
  const all = source(c);
  const threads = all.filter(isThread).length;
  return (
    threads >= 200 &&
    threads < all.length &&
    c.expect.assignments.length > 1 &&
    completes(c)
  );
}

/** A read whose reply failed is sent again at the same offset and the walk completes. */
function readResumed(c: ReviewCase): boolean {
  const reads = steps(c, "read");
  const resumed = (reply: "lost" | "truncated") =>
    reads.some(
      (r) =>
        r.reply === reply &&
        (r.offset ?? 0) > 0 &&
        reads.some((n) => n.at > r.at && n.offset === r.offset && !n.reply),
    );
  return resumed("lost") && resumed("truncated") && completes(c);
}

/** One order's lost proposal arrives later, then arrives once more. */
function proposalReplayed(c: ReviewCase): boolean {
  const proposals = steps(c, "propose");
  return (
    completes(c) &&
    proposals.some(
      (p) =>
        p.reply === "lost" &&
        proposals.filter((n) => n.order === p.order && !n.reply).length > 1,
    )
  );
}

function stoppedBetweenPages(c: ReviewCase): boolean {
  const { assignments, refusals, findings } = c.expect;
  return (
    admitsNothing(c) &&
    !c.expect.covered &&
    findings.length > 0 &&
    assignments.length < c.inventory.pages.length &&
    refusals.every((r) => r.code === "review-incomplete")
  );
}

const firstAt = (list: { at: number }[]) => list[0]?.at ?? Infinity;

/** Findings change between two page reads of one attempt, before any handoff. */
function changedBetweenReads(c: ReviewCase): boolean {
  const edit = steps(c, "change").find((s) => s.findings);
  return (
    edit !== undefined &&
    edit.at < firstAt(steps(c, "handoff")) &&
    refuses(c, "read", "invalid-request") &&
    completes(c)
  );
}

function changedAfterHandoff(c: ReviewCase): boolean {
  return (
    steps(c, "change").some((s) => s.findings) &&
    refuses(c, "handoff", "stale-revision") &&
    refuses(c, "read", "attempt-spent") &&
    completes(c)
  );
}

/** A walk that covered everything loses its writes when this one fact changes. */
const obsolete =
  (field: keyof Change, code: string, reviewSatisfied: boolean): Condition =>
  (c) =>
    steps(c, "change").some((s) => field in s) &&
    admitsNothing(c) &&
    !c.expect.covered &&
    c.expect.findings.length === source(c).length &&
    c.expect.reviewSatisfied === reviewSatisfied &&
    refuses(c, "write", code);

/** A complete review result for another value of this field leaves the merge refused. */
const superseded =
  (field: keyof Result): Condition =>
  (c) =>
    steps(c, "result").some((r) => r.coverage === "complete" && field in r) &&
    !c.expect.reviewSatisfied &&
    refuses(c, "write", "review-required") &&
    admitsNothing(c);

export const REVIEW_CONDITIONS: Record<string, Condition> = {
  "summary-only response": (c) =>
    completes(c) &&
    source(c).length > 0 &&
    !source(c).some(isThread) &&
    refuses(c, "write", "effect-forbidden"),
  "thread and summary on one page": mixedPage,
  "overflow past two hundred threads": overflow,
  "deterministic shorter pages": (c) =>
    c.expect.assignments.length > 2 &&
    refuses(c, "read", "invalid-request") &&
    completes(c),
  "inventory past the walk limit": (c) =>
    refuses(c, "read", "inventory-over-limit") && admitsNothing(c),
  "interrupted read resumed at its offset": readResumed,
  "lost proposal replayed once": proposalReplayed,
  "walk stopped between pages": stoppedBetweenPages,
  "inventory changed between page reads": changedBetweenReads,
  "inventory changed after a handoff": changedAfterHandoff,
  "stale continuation": (c) =>
    refuses(c, "read", "not-found") && admitsNothing(c),
  "grant changed between pages": (c) =>
    refuses(c, "read", "grant-stale") && refuses(c, "read", "outside-scope"),
  "obsolete head": obsolete("headSha", "stale-revision", false),
  "obsolete base": obsolete("baseSha", "stale-revision", false),
  "obsolete policy": obsolete("policyRevision", "stale-revision", false),
  "obsolete evidence revision": obsolete(
    "evidenceRevision",
    "stale-revision",
    true,
  ),
  "obsolete authority generation": obsolete(
    "authorityGeneration",
    "stale-generation",
    true,
  ),
  "obsolete grant": obsolete("grantRevision", "grant-stale", true),
  "revoked scope": obsolete("inScope", "outside-scope", true),
  "confirmed empty inventory": (c) => source(c).length === 0 && completes(c),
  "unproved empty thread list": (c) =>
    steps(c, "read").every((r) => r.projection === "threads") &&
    source(c).length > 0 &&
    admitsNothing(c),
  "partial review result at the current revision": (c) =>
    steps(c, "result").every((r) => r.coverage === "partial") &&
    steps(c, "result").length > 0 &&
    !c.expect.reviewSatisfied &&
    refuses(c, "write", "review-required"),
  "complete review result at a superseded head": superseded("headSha"),
  "complete review result at a superseded base": superseded("baseSha"),
  "complete review result at a superseded policy": superseded("policyRevision"),
  "complete review result from a superseded reviewer profile": (c) =>
    steps(c, "change").some((s) => s.reviewerProfileRevision !== undefined) &&
    steps(c, "result").some((r) => r.coverage === "complete") &&
    c.expect.covered &&
    !c.expect.reviewSatisfied &&
    refuses(c, "write", "review-required"),
  "next page before the previous one settles": (c) =>
    refuses(c, "handoff", "previous-page-open") &&
    refuses(c, "handoff", "page-out-of-order") &&
    completes(c),
  "partial proposal": (c) =>
    refuses(c, "propose", "partial-page") && admitsNothing(c),
  "proposal for an older revision": (c) =>
    refuses(c, "propose", "stale-revision") && admitsNothing(c),
  "conflicting retry": (c) =>
    refuses(c, "propose", "conflicting-retry") && admitsNothing(c),
  "thread reply to a summary": (c) =>
    refuses(c, "propose", "invalid-request") && admitsNothing(c),
  "thread reply outside the assigned page": (c) =>
    refuses(c, "propose", "effect-forbidden") &&
    refuses(c, "handoff", "round-incomplete"),
  "worker refusal": (c) =>
    steps(c, "refuse").length > 0 &&
    refuses(c, "handoff", "round-incomplete") &&
    admitsNothing(c),
  "worker timeout and a later attempt": (c) =>
    refuses(c, "timeout", "deadline-passed") &&
    steps(c, "restart").length > 0 &&
    completes(c),
};
