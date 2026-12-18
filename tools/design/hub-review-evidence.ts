import { isRecord } from "../../lib/record.ts";
import type { SemanticViolation } from "./hub-protocol-semantics.ts";

type Fields = Record<string, unknown>;

function entries(value: unknown): Fields[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function hasRoom(page: unknown, count: number): boolean {
  return (
    isRecord(page) &&
    typeof page.offset === "number" &&
    typeof page.total === "number" &&
    page.total <= 10_000 &&
    page.offset <= page.total - count
  );
}

function hasDuplicateTargets(
  threads: readonly Fields[],
  findings: readonly Fields[],
): boolean {
  const keys = [
    ...threads.map(({ threadId }) => JSON.stringify([threadId])),
    ...findings.map(({ sourceKind, sourceId, findingId }) =>
      JSON.stringify([sourceKind, sourceId, findingId]),
    ),
  ];
  return new Set(keys).size !== keys.length;
}

function checkTargets(
  threads: Fields[],
  findings: Fields[],
  out: SemanticViolation[],
): void {
  if (hasDuplicateTargets(threads, findings)) {
    out.push({
      rule: "review-duplicate",
      message: "Review page repeats a target identity",
    });
  }
}

function validCount(page: unknown, count: number, file: boolean): boolean {
  if (count === 0)
    return !file && isRecord(page) && page.total === 0 && page.offset === 0;
  return count <= 200 && hasRoom(page, count);
}

function checkInventory(
  payload: Fields,
  file: boolean,
  out: SemanticViolation[],
): void {
  const { reviewPage: page, summaryFindings, threads } = payload;
  if (page === undefined && summaryFindings === undefined) return;
  const inline = entries(threads);
  const findings = entries(summaryFindings);
  const count = inline.length + findings.length;
  const bound = file
    ? isRecord(payload.pr)
    : Boolean(payload.headSha && payload.baseSha);
  if (
    !bound ||
    !Array.isArray(threads) ||
    !Array.isArray(summaryFindings) ||
    !validCount(page, count, file)
  ) {
    out.push({
      rule: "review-page-range",
      message:
        "Review snapshot needs a bounded page, both target lists and a pull revision",
    });
  }
  checkTargets(inline, findings, out);
}

function checkOutcomes(payload: Fields, out: SemanticViolation[]): void {
  const threads = entries(payload.threadOutcomes);
  const findings = entries(payload.summaryOutcomes);
  const count = threads.length + findings.length;
  if (
    !count ||
    count > 200 ||
    ((findings.length || payload.reviewPage !== undefined) &&
      !hasRoom(payload.reviewPage, count))
  ) {
    out.push({
      rule: "review-outcome-count",
      message: "Expected 1..200 outcomes within the assigned review page",
    });
  }
  if (
    !threads.length &&
    entries(payload.artifacts).some((item) => item.kind === "review-reply")
  ) {
    out.push({
      rule: "review-no-thread",
      message: "A summary finding cannot authorize a thread reply",
    });
  }
  checkTargets(threads, findings, out);
}

function checkContinuation(payload: Fields, out: SemanticViolation[]): void {
  const { reviewContinuation, include } = payload;
  const review = Array.isArray(include) && include.includes("review");
  if (
    (review && include.length !== 1) ||
    (reviewContinuation !== undefined &&
      (!review ||
        !isRecord(reviewContinuation) ||
        reviewContinuation.offset === 0 ||
        !hasRoom(reviewContinuation, 1)))
  ) {
    out.push({
      rule: "review-continuation",
      message:
        "Review reads stand alone and resume strictly inside the inventory",
    });
  }
}
function checkReserveAssignment(
  payload: Fields,
  out: SemanticViolation[],
): void {
  const target = payload.target;
  if (!isRecord(target) || !isRecord(target.reviewAssignment)) return;
  const { offset, count, total } = target.reviewAssignment;
  if (
    typeof offset === "number" &&
    typeof count === "number" &&
    typeof total === "number" &&
    (offset < 0 || count < 1 || offset + count > total)
  ) {
    out.push({
      rule: "review-assignment-range",
      message: "A review page must lie within its inventory total",
    });
  }
}

function checkPageResultExit(payload: Fields, out: SemanticViolation[]): void {
  const proof = payload.appliedProof;
  if (
    isRecord(proof) &&
    proof.kind === "launch-exited" &&
    proof.reviewPageResult !== undefined &&
    proof.exitCode !== 0
  ) {
    out.push({
      rule: "review-page-result-exit",
      message: "A page result is recorded only on a zero exit",
    });
  }
}

function checkOrder(payload: Fields, out: SemanticViolation[]): void {
  const { reviewPage } = payload;
  if (
    reviewPage !== undefined &&
    (!hasRoom(reviewPage, 1) ||
      payload.threadsInSnapshot !== true ||
      entries(payload.threads).length ||
      !isRecord(payload.snapshot) ||
      payload.snapshot.mode !== "file-ref")
  ) {
    out.push({
      rule: "review-order-binding",
      message: "Paged review targets must come exclusively from a frozen file",
    });
  }
}

// Frame-local checks after schema validation. Matching an entire walk also
// requires the dispatcher's authenticated grant and frozen inventory.
export function checkReviewPage(data: unknown, out: SemanticViolation[]): void {
  if (!isRecord(data)) return;
  if (data.kind === undefined && data.snapshotId !== undefined) {
    checkInventory(data, true, out);
    return;
  }
  const payload = data.payload;
  if (!isRecord(payload)) return;
  switch (data.kind) {
    case "world.read":
      checkContinuation(payload, out);
      break;
    case "review.respond":
      checkOrder(payload, out);
      break;
    case "world.snapshot":
      checkInventory(payload, false, out);
      break;
    case "review.proposed":
      checkOutcomes(payload, out);
      break;
    case "effect.reserve":
      checkReserveAssignment(payload, out);
      break;
    case "effect.reconcile":
      checkPageResultExit(payload, out);
      break;
  }
}

function identities(threads: unknown, summaries: unknown): string[] {
  return [
    ...entries(threads).map((t) =>
      JSON.stringify([t.threadId, t.threadRevision]),
    ),
    ...entries(summaries).map((s) =>
      JSON.stringify([s.sourceKind, s.sourceId, s.findingId, s.sourceRevision]),
    ),
  ];
}

interface Assignment {
  readonly orderId: string;
  readonly offset: number;
  readonly count: number;
}

interface FrozenReview {
  readonly workId: string;
  readonly attempt: number;
  readonly evidenceRevision: number;
  readonly reviewPage: { inventoryDigest: string; total: number };
  readonly threads: readonly Fields[];
  readonly summaryFindings: readonly Fields[];
  readonly assignments: readonly Assignment[];
}

function matchesAssignment(
  inventory: FrozenReview,
  reply: Fields,
  assignment: Assignment,
): boolean {
  const page = reply.reviewPage;
  return (
    isRecord(page) &&
    page.offset === assignment.offset &&
    page.total === inventory.reviewPage.total &&
    page.inventoryDigest === inventory.reviewPage.inventoryDigest &&
    reply.workId === inventory.workId &&
    reply.attempt === inventory.attempt &&
    reply.evidenceRevision === inventory.evidenceRevision
  );
}

function matchesSlice(
  expected: readonly string[],
  assignment: Assignment,
  reply: Fields,
): boolean {
  const actual = identities(reply.threadOutcomes, reply.summaryOutcomes);
  return (
    actual.length > 0 &&
    actual.length <= 200 &&
    actual.length === assignment.count &&
    actual.every((id, i) => expected[assignment.offset + i] === id)
  );
}

// Compare validated, deduplicated proposal frames to the dispatcher's
// authorized inventory and page assignments recorded before each handoff.
export function coversReview(
  inventory: FrozenReview,
  replies: readonly { replyTo: string; payload: Fields }[],
): boolean {
  const expected = identities(inventory.threads, inventory.summaryFindings);
  if (
    inventory.reviewPage.total !== expected.length ||
    hasDuplicateTargets(inventory.threads, inventory.summaryFindings) ||
    expected.length > 10_000 ||
    replies.length > 256 ||
    replies.length !== inventory.assignments.length
  )
    return false;
  let offset = 0;
  for (const [index, assignment] of inventory.assignments.entries()) {
    const reply = replies[index];
    if (
      assignment.offset !== offset ||
      reply?.replyTo !== assignment.orderId ||
      !matchesAssignment(inventory, reply.payload, assignment) ||
      !matchesSlice(expected, assignment, reply.payload)
    )
      return false;
    offset += assignment.count;
  }
  return offset === expected.length;
}
