import { expect, test } from "bun:test";
import last from "../../design/hub-protocol/fixtures/accepted/review-last.json";
import summary from "../../design/hub-protocol/fixtures/accepted/review-summary.json";
import { checkSharedRuntimeSemantics } from "./hub-protocol-semantics.ts";
import { coversReview } from "./hub-review-evidence.ts";

const threads = Array.from({ length: 200 }, (_, i) => ({
  threadId: String(1000 + i),
  threadRevision: 1,
}));
const first = {
  ...summary.payload,
  reviewPage: { ...last.payload.reviewPage, offset: 0 },
  threadOutcomes: threads.map((t) => ({ ...t, disposition: "deferred" })),
  summaryOutcomes: undefined,
};
const final = { ...summary.payload, reviewPage: last.payload.reviewPage };
const inventory = {
  ...last.payload,
  threads,
  attempt: 4,
  assignments: [
    { orderId: "order-a", offset: 0, count: 200 },
    { orderId: "order-b", offset: 200, count: 1 },
  ],
};

const firstReply = { replyTo: "order-a", payload: first };
const lastReply = { replyTo: "order-b", payload: final };

test("a 201st summary completes a frozen 200-thread review only in sequence", () => {
  expect(coversReview(inventory, [firstReply, lastReply])).toBe(true);
  expect(coversReview(inventory, [firstReply])).toBe(false);
  expect(coversReview(inventory, [lastReply, firstReply])).toBe(false);
  expect(coversReview(inventory, [firstReply, firstReply, lastReply])).toBe(
    false,
  );
  const partial = { ...first, threadOutcomes: first.threadOutcomes.slice(1) };
  expect(
    coversReview(inventory, [{ ...firstReply, payload: partial }, lastReply]),
  ).toBe(false);
});

test("reject an edited source, changed grant binding or stale evidence", () => {
  const edited = final.summaryOutcomes.map((item) => ({
    ...item,
    sourceRevision: 4,
  }));
  const changed = {
    ...final.reviewPage,
    inventoryDigest: `sha256:${"1".repeat(64)}`,
  };
  for (const mutation of [
    { summaryOutcomes: edited },
    { reviewPage: changed },
    { evidenceRevision: 81 },
  ]) {
    const forged = { ...lastReply, payload: { ...final, ...mutation } };
    expect(coversReview(inventory, [firstReply, forged])).toBe(false);
  }
});

test("enforce aggregate bounds and real thread authority after schema validation", () => {
  const rules = (data: unknown) =>
    checkSharedRuntimeSemantics(data).map((v) => v.rule);
  expect(rules({ ...summary, payload: first })).toEqual([]);
  expect(
    rules({
      ...summary,
      payload: { ...first, summaryOutcomes: final.summaryOutcomes },
    }),
  ).toContain("review-outcome-count");
  expect(
    rules({
      ...summary,
      payload: { ...final, artifacts: [{ kind: "review-reply" }] },
    }),
  ).toContain("review-no-thread");
  expect(
    rules({
      ...last,
      payload: { ...last.payload, threads: [], summaryFindings: [] },
    }),
  ).toContain("review-page-range");
});

test("replies cannot redistribute outcomes across frozen page boundaries", () => {
  const shortened = {
    ...first,
    threadOutcomes: first.threadOutcomes.slice(0, 199),
  };
  const extended = {
    ...final,
    reviewPage: { ...final.reviewPage, offset: 199 },
    threadOutcomes: first.threadOutcomes.slice(199),
  };
  expect(
    coversReview(inventory, [
      { ...firstReply, payload: shortened },
      { ...lastReply, payload: extended },
    ]),
  ).toBe(false);
});

test("a frozen inventory cannot repeat an identity across page assignments", () => {
  for (const threadRevision of [1, 2]) {
    const repeated = { threadId: "1000", threadRevision };
    const duplicate = {
      ...inventory,
      threads: [...threads, repeated],
      summaryFindings: [],
    };
    const repeatedPage = {
      ...final,
      threadOutcomes: [{ ...repeated, disposition: "deferred" }],
      summaryOutcomes: undefined,
    };
    expect(
      coversReview(duplicate, [
        firstReply,
        { ...lastReply, payload: repeatedPage },
      ]),
    ).toBe(false);
  }
});

test("each reply must belong to this attempt and order", () => {
  expect(
    coversReview(inventory, [
      firstReply,
      { ...lastReply, payload: { ...final, attempt: 5 } },
    ]),
  ).toBe(false);
  expect(
    coversReview(inventory, [firstReply, { ...lastReply, replyTo: "order-a" }]),
  ).toBe(false);
});

test("a walk covers at most 256 pages", () => {
  const walk = (pages: number) => {
    const all = Array.from({ length: pages }, (_, i) => ({
      threadId: String(1000 + i),
      threadRevision: 1,
    }));
    const reviewPage = { ...final.reviewPage, total: pages };
    return coversReview(
      {
        ...inventory,
        reviewPage,
        threads: all,
        summaryFindings: [],
        assignments: all.map((t, offset) => ({
          orderId: t.threadId,
          offset,
          count: 1,
        })),
      },
      all.map((t, offset) => ({
        replyTo: t.threadId,
        payload: {
          ...final,
          reviewPage: { ...reviewPage, offset },
          threadOutcomes: [{ ...t, disposition: "deferred" }],
          summaryOutcomes: undefined,
        },
      })),
    );
  };
  expect(walk(256)).toBe(true);
  expect(walk(257)).toBe(false);
});

test("the walk limit also applies to a single valid slice", () => {
  const checkTotal = (total: number) =>
    checkSharedRuntimeSemantics({
      ...last,
      payload: {
        ...last.payload,
        reviewPage: { ...last.payload.reviewPage, total },
      },
    }).map((v) => v.rule);
  expect(checkTotal(10_000)).toEqual([]);
  expect(checkTotal(10_001)).toContain("review-page-range");
});
