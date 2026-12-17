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
const inventory = { ...last.payload, threads };

test("a 201st summary completes a frozen 200-thread review only in sequence", () => {
  expect(coversReview(inventory, [first, final])).toBe(true);
  expect(coversReview(inventory, [first])).toBe(false);
  expect(coversReview(inventory, [final, first])).toBe(false);
  expect(coversReview(inventory, [first, first, final])).toBe(false);
  expect(
    coversReview(inventory, [
      { ...first, threadOutcomes: first.threadOutcomes.slice(1) },
      final,
    ]),
  ).toBe(false);
});

test("reject an edited source, changed grant binding or stale evidence", () => {
  expect(
    coversReview(inventory, [
      first,
      {
        ...final,
        summaryOutcomes: final.summaryOutcomes.map((item) => ({
          ...item,
          sourceRevision: 4,
        })),
      },
    ]),
  ).toBe(false);
  expect(
    coversReview(inventory, [
      first,
      {
        ...final,
        reviewPage: {
          ...final.reviewPage,
          inventoryDigest: `sha256:${"1".repeat(64)}`,
        },
      },
    ]),
  ).toBe(false);
  expect(
    coversReview(inventory, [first, { ...final, evidenceRevision: 81 }]),
  ).toBe(false);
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
