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
    page.offset <= page.total - count
  );
}

function checkTargets(
  threads: Fields[],
  findings: Fields[],
  out: SemanticViolation[],
): void {
  const keys = [
    ...threads.map(({ threadId }) => JSON.stringify([threadId])),
    ...findings.map(({ sourceKind, sourceId, findingId }) =>
      JSON.stringify([sourceKind, sourceId, findingId]),
    ),
  ];
  if (new Set(keys).size !== keys.length) {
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

function matchesAssignment(
  inventory: Fields,
  reply: Fields,
  offset: number,
): boolean {
  const page = reply.reviewPage;
  return (
    isRecord(page) &&
    isRecord(inventory.reviewPage) &&
    page.offset === offset &&
    page.total === inventory.reviewPage.total &&
    page.inventoryDigest === inventory.reviewPage.inventoryDigest &&
    reply.workId === inventory.workId &&
    reply.evidenceRevision === inventory.evidenceRevision
  );
}

// Reference check on ordered, individually validated and deduplicated
// proposal payloads against a complete, currently authorized inventory.
export function coversReview(
  inventory: Fields,
  replies: readonly Fields[],
): boolean {
  const expected = identities(inventory.threads, inventory.summaryFindings);
  if (
    !isRecord(inventory.reviewPage) ||
    inventory.reviewPage.total !== expected.length ||
    expected.length > 10_000 ||
    replies.length > 256
  )
    return false;
  let offset = 0;
  for (const reply of replies) {
    if (!matchesAssignment(inventory, reply, offset)) return false;
    const actual = identities(reply.threadOutcomes, reply.summaryOutcomes);
    if (!actual.length || actual.some((id, i) => expected[offset + i] !== id))
      return false;
    offset += actual.length;
  }
  return offset === expected.length;
}
