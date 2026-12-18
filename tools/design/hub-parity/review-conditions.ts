/**
 * The conditions the review cases must show between them. Each is read from a
 * case's steps and its handwritten expectation, never from its title, so a
 * case that stops showing its condition no longer counts.
 */
import {
  admitted,
  altered,
  type Deviation,
  deviation,
  pageOf,
  refusedSteps,
  refusedWith,
  shortfalls,
  sourceAt,
  stateAt,
  type StepOf,
  steps,
} from "./review-case-facts.ts";
import { expand, nameOf } from "./review-inventory.ts";
import type { Change, Echo, ReviewCase, Step, Write } from "./review-types.ts";
import { asksForAnother } from "./review-worker.ts";

type Condition = (c: ReviewCase) => boolean;

/** Some step of this kind is refused with this code. */
const refuses = (c: ReviewCase, kind: Step["do"], code: string) =>
  refusedSteps(c, kind, code).length > 0;

const isThread = (name: string) => name.startsWith("thread ");
const source = (c: ReviewCase) => sourceAt(c, 0).findings;
const completes = (c: ReviewCase) =>
  c.expect.covered && c.expect.admittedWrites.length > 0;
const only = (facts: string[], fact: string) =>
  facts.length === 1 && facts[0] === fact;

/** A write is refused and none is admitted, so nothing rests on the evidence. */
const admitsNothing = (c: ReviewCase) =>
  c.expect.admittedWrites.length === 0 &&
  steps(c, "write").some((w) => c.expect.refusals.some((r) => r.at === w.at));

const answered = (c: ReviewCase, { target }: Write) =>
  target !== undefined && c.expect.findings.includes(target);

/** Each kind of write is refused with this code, the thread writes on an answered thread. */
const refusesEveryWrite = (c: ReviewCase, writes: Write[], code: string) =>
  writes.every((w) => refusedWith(c, w.at, code)) &&
  (["push", "merge"] as const).every((kind) =>
    writes.some((w) => w.kind === kind),
  ) &&
  (["reply", "resolve"] as const).every((kind) =>
    writes.some((w) => w.kind === kind && answered(c, w)),
  );

function mixedPage(c: ReviewCase): boolean {
  const all = source(c);
  return (
    c.inventory.pages.length === 1 &&
    all.some(isThread) &&
    !all.every(isThread) &&
    completes(c)
  );
}

/** A merge the review allows is refused until each answered thread is resolved. */
function mergeAwaitsThreads(c: ReviewCase): boolean {
  const writes = steps(c, "write");
  const merge = writes.find((w) => w.kind === "merge" && admitted(c, w));
  if (!merge) return false;
  const resolved = (before: number) =>
    writes
      .filter((w) => w.kind === "resolve" && admitted(c, w) && w.at < before)
      .map((w) => w.target ?? "");
  const threads = c.expect.findings.filter(isThread);
  const refused = refusedSteps(c, "write", "effect-forbidden").filter(
    (w) =>
      w.kind === "merge" &&
      steps(c, "result").some(
        (r) => r.at < w.at && shortfalls(c, r, w.at).length === 0,
      ),
  );
  const open = refused.map(
    (w) => threads.filter((t) => !resolved(w.at).includes(t)).length,
  );
  return (
    open.includes(threads.length) &&
    open.includes(1) &&
    threads.length > 1 &&
    threads.every((t) => resolved(merge.at).includes(t))
  );
}

/** One thread still open on neither the first nor the last page holds the merge. */
const middlePageHoldsMerge: Condition = (c) => {
  const pages = c.expect.assignments.map((a) => pageOf(c, a.order));
  const resolved = (before: number) =>
    steps(c, "write")
      .filter((w) => w.kind === "resolve" && admitted(c, w) && w.at < before)
      .map((w) => w.target);
  return (
    completes(c) &&
    refusedSteps(c, "write", "effect-forbidden").some((w) => {
      const open = pages.map((page) =>
        page.some((f) => isThread(f) && !resolved(w.at).includes(f)),
      );
      return (
        w.kind === "merge" &&
        open.slice(1, -1).includes(true) &&
        !open[0] &&
        !open.at(-1)
      );
    })
  );
};

/** A push is refused in an attempt without a patch, though an earlier one had it accepted. */
const earlierPatch: Condition = (c) => {
  const restart = steps(c, "restart").at(-1);
  const patches = steps(c, "propose").filter((p) => p.disposition === "fixed");
  return (
    restart !== undefined &&
    patches.every((p) => p.at < restart.at) &&
    patches.some(
      (p) => !p.reply && c.expect.refusals.every((r) => r.at !== p.at),
    ) &&
    refusedSteps(c, "write", "proposal-mismatch").some(
      (w) => w.kind === "push" && w.at > restart.at,
    )
  );
};

/** An answered thread gets no reply that no proposal drafted. */
const undraftedReply: Condition = (c) =>
  refusedSteps(c, "write", "proposal-mismatch").some(
    (w) =>
      w.kind === "reply" &&
      answered(c, w) &&
      !steps(c, "propose").some((p) => p.replies?.includes(w.target ?? "")),
  ) && steps(c, "write").some((w) => w.kind === "reply" && admitted(c, w));

const BEFORE_HANDOFF: (keyof Change)[] = [
  "headSha",
  "baseSha",
  "policyRevision",
  "evidenceRevision",
  "authorityGeneration",
];

/**
 * Each fact, changed alone after a fresh read, stops the old continuation and
 * the first handoff. A new authority stops it even after another fresh read,
 * until a later attempt.
 */
const changedBeforeHandoff: Condition = (c) =>
  completes(c) &&
  BEFORE_HANDOFF.every((field) =>
    steps(c, "change").some((s, i, all) => {
      const authority = field === "authorityGeneration";
      const until = all[i + 1]?.at ?? firstAt(steps(c, "restart"));
      const stale = authority ? "stale-generation" : "stale-revision";
      const fresh = (after: number, before: number) =>
        steps(c, "read").find(
          (r) =>
            r.offset === undefined &&
            !r.reply &&
            r.at > after &&
            r.at < before &&
            c.expect.refusals.every((n) => n.at !== r.at),
        );
      const stopped = (kind: "read" | "handoff", code: string, after: number) =>
        refusedSteps(c, kind, code).some((n) => n.at > after && n.at < until);
      const again = fresh(s.at, until)?.at ?? Infinity;
      return (
        only(altered(c, s), field) &&
        fresh(all[i - 1]?.at ?? -1, s.at) !== undefined &&
        stopped("read", "invalid-request", s.at) &&
        stopped("handoff", stale, s.at) &&
        (!authority || stopped("handoff", stale, again))
      );
    }),
  );

/** A new authority refuses a write that an earlier one admitted, though the source was read again. */
const writeAfterNewAuthority: Condition = (c) =>
  steps(c, "change").some(
    (s) =>
      only(altered(c, s), "authorityGeneration") &&
      steps(c, "write").some((w) => admitted(c, w) && w.at < s.at) &&
      refusedSteps(c, "write", "stale-generation").some((w) =>
        steps(c, "read").some(
          (r) =>
            r.offset === undefined && !r.reply && r.at > s.at && r.at < w.at,
        ),
      ),
  );

/** A thread resolved once holds the merge again under its new revision. */
const resolvedThenReopened: Condition = (c) =>
  completes(c) &&
  steps(c, "write").some(
    (w) =>
      w.kind === "resolve" &&
      admitted(c, w) &&
      refusedSteps(c, "write", "stale-revision").some(
        (again) => again.target === w.target && again.at > w.at,
      ),
  ) &&
  refusedSteps(c, "write", "effect-forbidden").some((w) => w.kind === "merge");

/** The threads an admitted resolve names between two seconds. */
const resolvedBetween = (c: ReviewCase, after: number, before: number) =>
  steps(c, "write")
    .filter(
      (w) =>
        w.kind === "resolve" && admitted(c, w) && w.at > after && w.at < before,
    )
    .map((w) => w.target);

/**
 * The threads resolved before a second (`at` unless `before` is earlier) at
 * the evidence revision in force at `at`, since a resolution counts only at
 * the revision it was made at.
 */
const resolvedInForce = (c: ReviewCase, at: number, before = at) => {
  const evidence = stateAt(c, at).evidenceRevision;
  return steps(c, "write")
    .filter(
      (w) =>
        w.kind === "resolve" &&
        admitted(c, w) &&
        w.at < before &&
        stateAt(c, w.at).evidenceRevision === evidence,
    )
    .map((w) => w.target);
};

/** A proposal that reached the hub and no refusal names, so the hub accepted it. */
const accepted = (c: ReviewCase, p: StepOf<"propose">) =>
  p.reply !== "lost" && c.expect.refusals.every((r) => r.at !== p.at);

/**
 * The disposition a proposal carried: a step that asks for nothing new resends
 * the order's earlier result, as the worker does.
 */
const sentDisposition = (c: ReviewCase, p: StepOf<"propose">) =>
  steps(c, "propose")
    .filter((q) => q.order === p.order && q.at <= p.at && asksForAnother(q))
    .at(-1)?.disposition ?? "deferred";

/** An accepted proposal answered its page `needs-human`. */
const leftForPerson = (c: ReviewCase, p: StepOf<"propose">) =>
  sentDisposition(c, p) === "needs-human" && accepted(c, p);

/** The threads an accepted proposal answered `needs-human` before a second. */
const awaitingBefore = (c: ReviewCase, at: number) =>
  steps(c, "propose")
    .filter((p) => leftForPerson(c, p) && p.at < at)
    .flatMap((p) => pageOf(c, p.order));

/**
 * Nothing but this thread can hold the merge: a complete review result covers
 * it, the thread is in the source, and every other thread there is resolved
 * and not left for a person.
 */
const onlyThreadLeft = (c: ReviewCase, merge: Write, thread: string) => {
  const threads = sourceAt(c, merge.at).findings.filter(isThread);
  const resolved = resolvedInForce(c, merge.at);
  const awaiting = awaitingBefore(c, merge.at);
  return (
    threads.includes(thread) &&
    threads.every(
      (t) => t === thread || (resolved.includes(t) && !awaiting.includes(t)),
    ) &&
    steps(c, "result").some(
      (r) => r.at < merge.at && shortfalls(c, r, merge.at).length === 0,
    )
  );
};

/**
 * A thread resolved before the evidence moved, keeping its own revision and
 * not resolved since, alone holds the merge until it is resolved again.
 */
const reopenedAtSameRevision: Condition = (c) => {
  const merge = refusedSteps(c, "write", "effect-forbidden").find(
    (w) => w.kind === "merge",
  );
  const change = steps(c, "change").find(
    (s) => only(altered(c, s), "evidenceRevision") && s.at < (merge?.at ?? -1),
  );
  if (!merge || !change || !completes(c)) return false;
  const before = resolvedBetween(c, -1, change.at);
  const since = resolvedBetween(c, change.at, merge.at);
  return resolvedBetween(c, merge.at, Infinity).some(
    (t) =>
      t !== undefined &&
      before.includes(t) &&
      !since.includes(t) &&
      onlyThreadLeft(c, merge, t),
  );
};

/** The writes of a kind refused as `effect-forbidden` after a second. */
const forbiddenAfter = (c: ReviewCase, kind: Write["kind"], after: number) =>
  refusedSteps(c, "write", "effect-forbidden").filter(
    (w) => w.kind === kind && w.at > after,
  );

/**
 * A thread a worker answered `needs-human` alone holds the merge though its
 * earlier resolution is still in force, and a later accepted answer to that
 * same thread revision does not let it be resolved.
 */
const awaitsPerson: Condition = (c) =>
  completes(c) &&
  steps(c, "propose").some(
    (p) =>
      leftForPerson(c, p) &&
      pageOf(c, p.order).some((thread) => {
        const answeredAgain = steps(c, "propose").some(
          (n) =>
            n.at > p.at &&
            sentDisposition(c, n) !== "needs-human" &&
            accepted(c, n) &&
            pageOf(c, n.order).includes(thread) &&
            forbiddenAfter(c, "resolve", n.at).some((w) => w.target === thread),
        );
        return (
          isThread(thread) &&
          answeredAgain &&
          forbiddenAfter(c, "merge", p.at).some(
            (m) =>
              resolvedInForce(c, m.at, p.at).includes(thread) &&
              onlyThreadLeft(c, m, thread),
          )
        );
      }),
  );

/** The first page ends among the threads, and the summaries still follow. */
function overflow(c: ReviewCase): boolean {
  const all = source(c);
  const threads = all.filter(isThread).length;
  const [first = 0] = c.inventory.pages;
  return (
    threads > 200 && first < threads && threads < all.length && completes(c)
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

const stoppedBetweenPages: Condition = (c) =>
  admitsNothing(c) &&
  !c.expect.covered &&
  c.expect.assignments.length < c.inventory.pages.length &&
  refusesEveryWrite(c, steps(c, "write"), "review-incomplete");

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

/** The new inventory is read in the spent attempt, but only a later one is handed a page of it. */
const changedAfterHandoff: Condition = (c) =>
  steps(c, "change").some((s) => s.findings) &&
  refuses(c, "handoff", "stale-revision") &&
  refuses(c, "handoff", "attempt-spent") &&
  completes(c);

/** The one change of a case, when this fact is all it alters. */
function soleChange(c: ReviewCase, field: keyof Change): Change | null {
  const [change, ...more] = steps(c, "change");
  return change && more.length === 0 && only(altered(c, change), field)
    ? change
    : null;
}

/** A walk that covered everything loses its writes when this one fact changes. */
const obsolete =
  (field: keyof Change, code: string, reviewSatisfied: boolean): Condition =>
  (c) => {
    const change = soleChange(c, field);
    if (!change) return false;
    const writes = steps(c, "write");
    const before = writes.filter((w) => w.at < change.at);
    const after = writes.filter((w) => w.at > change.at);
    return (
      before.some((w) => admitted(c, w)) &&
      !c.expect.covered &&
      c.expect.reviewSatisfied === reviewSatisfied &&
      refusesEveryWrite(c, after, code)
    );
  };

/** A second page already read is not handed off once this one fact changes. */
const nextPageStopped =
  (field: keyof Change, code: string): Condition =>
  (c) => {
    const change = soleChange(c, field);
    const held = steps(c, "read").filter((r) => r.at < (change?.at ?? 0));
    return (
      change !== null &&
      c.expect.findings.length > 0 &&
      c.expect.assignments.length === 1 &&
      refusedSteps(c, "handoff", code).some(
        (h) => h.at > change.at && held.some((r) => r.offset === h.offset),
      )
    );
  };

/** A review result that misses the requirement in this one way leaves the merge refused. */
const insufficient =
  (shortfall: string): Condition =>
  (c) =>
    steps(c, "result").some((r) => {
      const merge = steps(c, "write").find(
        (w) => w.kind === "merge" && w.at > r.at && !admitted(c, w),
      );
      return (
        merge !== undefined &&
        refusedWith(c, merge.at, "review-required") &&
        only(shortfalls(c, r, merge.at), shortfall)
      );
    });

/** Outcomes that differ from the page in this one way, on these findings alone, stop the walk. */
const misanswered =
  (kind: Deviation, about: "threads" | "summaries"): Condition =>
  (c) =>
    refusedSteps(c, "propose", "page-mismatch").some((p) => {
      const part = (names: string[], threads: boolean) =>
        names.filter((name) => isThread(name) === threads).join();
      const got = expand(p.findings ?? []).map(nameOf);
      const same = (threads: boolean) =>
        part(got, threads) === part(pageOf(c, p.order), threads);
      return deviation(c, p) === kind && same(about === "summaries");
    }) &&
    refuses(c, "handoff", "round-incomplete") &&
    admitsNothing(c);

/** A later page is read under a grant or scope that a change withdrew. */
const withdrawnBetweenPages =
  (field: keyof Change, code: string): Condition =>
  (c) =>
    c.inventory.pages.length > 1 &&
    refusedSteps(c, "read", code).some((r) =>
      steps(c, "change").some((s) => s.at < r.at && only(altered(c, s), field)),
    ) &&
    refuses(c, "handoff", code);

/** The drafted reply names a summary of a page that holds no thread. */
const summaryReply: Condition = (c) =>
  refusedSteps(c, "propose", "invalid-request").some((p) => {
    const page = pageOf(c, p.order);
    const replies = expand(p.replies ?? []).map(nameOf);
    return (
      !page.some(isThread) &&
      replies.length > 0 &&
      replies.every((name) => page.includes(name))
    );
  }) && admitsNothing(c);

/** A drafted reply to a thread that is not on the page, or is there at another revision. */
const strayReply =
  (code: string, sameThread: boolean): Condition =>
  (c) =>
    refusedSteps(c, "propose", code).some((p) => {
      const ids = pageOf(c, p.order).map((name) => name.split("@")[0]);
      return (p.replies ?? []).some(
        (reply) => ids.includes(reply.split("@")[0]) === sameThread,
      );
    }) && refuses(c, "handoff", "round-incomplete");

const misreports =
  (field: keyof Echo): Condition =>
  (c) =>
    refusedSteps(c, "propose", "binding-mismatch").some((p) =>
      only(Object.keys(p.echo ?? {}), field),
    ) && admitsNothing(c);

const FACTS: [string, keyof Change, string, boolean][] = [
  ["head", "headSha", "stale-revision", false],
  ["base", "baseSha", "stale-revision", false],
  ["policy", "policyRevision", "stale-revision", false],
  ["evidence revision", "evidenceRevision", "stale-revision", true],
  ["authority generation", "authorityGeneration", "stale-generation", true],
  ["grant", "grantRevision", "grant-stale", true],
  ["scope", "inScope", "outside-scope", true],
];

const named = <T>(list: T[], entry: (item: T) => [string, Condition]) =>
  Object.fromEntries(list.map(entry));

const ECHOES: (keyof Echo)[] = [
  "order",
  "workId",
  "attempt",
  "offset",
  "total",
  "inventoryDigest",
];

export const REVIEW_CONDITIONS: Record<string, Condition> = {
  "summary-only response": (c) =>
    completes(c) &&
    source(c).length > 0 &&
    !source(c).some(isThread) &&
    refuses(c, "write", "effect-forbidden"),
  "thread and summary on one page": mixedPage,
  "merge refused until every thread is resolved": mergeAwaitsThreads,
  "resolved thread reopened at a new revision": resolvedThenReopened,
  "resolved thread reopened at the same revision": reopenedAtSameRevision,
  "thread answered needs-human waits for a person": awaitsPerson,
  "merge held by a thread on a middle page": middlePageHoldsMerge,
  "push on an earlier attempt's patch": earlierPatch,
  "reply no proposal drafted": undraftedReply,
  "facts changed before the first handoff": changedBeforeHandoff,
  "one identity at two revisions": (c) => {
    const ids = source(c).map((name) => name.split("@")[0]);
    return (
      refuses(c, "read", "identity-repeated") &&
      new Set(source(c)).size === ids.length &&
      new Set(ids).size < ids.length &&
      admitsNothing(c)
    );
  },
  "push without a patch": (c) =>
    refuses(c, "write", "proposal-mismatch") &&
    c.expect.findings.length > 0 &&
    c.expect.covered,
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
  "grant changed between pages": withdrawnBetweenPages(
    "grantRevision",
    "grant-stale",
  ),
  "scope withdrawn between pages": withdrawnBetweenPages(
    "inScope",
    "outside-scope",
  ),
  ...named(FACTS, ([name, field, code, holds]) => [
    `obsolete ${name}`,
    obsolete(field, code, holds),
  ]),
  ...named(FACTS, ([name, field, code]) => [
    `next page after a changed ${name}`,
    nextPageStopped(field, code),
  ]),
  "confirmed empty inventory": (c) => source(c).length === 0 && completes(c),
  "write under a new authority after a fresh read": writeAfterNewAuthority,
  "unproved empty thread list": (c) =>
    steps(c, "read").every((r) => r.projection === "threads") &&
    source(c).length > 0 &&
    admitsNothing(c),
  "partial review result at the current revision": insufficient("coverage"),
  "complete review result at a superseded head": insufficient("headSha"),
  "complete review result at a superseded base": insufficient("baseSha"),
  "complete review result at a superseded policy":
    insufficient("policyRevision"),
  "complete review result from a superseded reviewer profile": insufficient(
    "reviewerProfileRevision",
  ),
  "complete review result for another purpose": insufficient("purpose"),
  "next page before the previous one settles": (c) =>
    refuses(c, "handoff", "previous-page-open") &&
    refuses(c, "handoff", "page-out-of-order") &&
    completes(c),
  "order ID used twice": (c) =>
    refuses(c, "handoff", "key-reused") && completes(c),
  "summary left out of a proposal": misanswered("missing", "summaries"),
  ...named(["threads", "summaries"] as const, (about) => [
    `${about} answered in another order`,
    misanswered("reordered", about),
  ]),
  ...named(["threads", "summaries"] as const, (about) => [
    `${about} answered at another source revision`,
    misanswered("revision", about),
  ]),
  ...named(["threads", "summaries"] as const, (about) => [
    `${about} answered from outside the page`,
    misanswered("extra", about),
  ]),
  ...named(["threads", "summaries"] as const, (about) => [
    `${about} answered in place of others`,
    misanswered("swapped", about),
  ]),
  ...named(ECHOES, (field) => [
    `proposal naming another ${field}`,
    misreports(field),
  ]),
  "proposal for an older revision": (c) =>
    refusedSteps(c, "propose", "stale-revision").some(
      (p) =>
        (p.evidenceRevision ?? Infinity) < stateAt(c, p.at).evidenceRevision,
    ) && admitsNothing(c),
  "conflicting retry": (c) =>
    refuses(c, "propose", "conflicting-retry") &&
    refusesEveryWrite(c, steps(c, "write"), "review-incomplete"),
  "thread reply to a summary": summaryReply,
  "thread reply outside the assigned page": strayReply(
    "effect-forbidden",
    false,
  ),
  "thread reply to another revision": strayReply("stale-revision", true),
  "worker refusal": (c) =>
    steps(c, "refuse").length > 0 &&
    refuses(c, "handoff", "round-incomplete") &&
    admitsNothing(c),
  "worker timeout and a later attempt": (c) =>
    refuses(c, "timeout", "deadline-passed") &&
    steps(c, "restart").length > 0 &&
    completes(c),
};
