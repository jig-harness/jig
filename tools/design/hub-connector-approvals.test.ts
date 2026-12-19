import { expect, test } from "bun:test";
import type {
  ApprovalEvidence,
  ApprovalReviewEvent,
  ForgeObservation,
} from "../../packages/protocol/src/contract/entry.ts";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { recordConnectorApprovals } from "../../packages/hub/src/storage/connector-approvals.ts";
import { repoPartition } from "../../packages/hub/src/storage/index.ts";
import { fixture } from "./hub-storage-fixture.ts";

const approval: ApprovalReviewEvent = {
  eventId: "submit",
  reviewId: "review",
  actorId: "reader",
  actorKind: "human",
  reviewerId: "reader",
  reviewerKind: "human",
  action: "approved",
  revision: 1,
  occurredAtMs: 10,
  reviewedHeadSha: "a".repeat(40),
};
const dismissal: ApprovalReviewEvent = {
  ...approval,
  eventId: "withdraw",
  action: "dismissed",
  actorId: "maintainer",
  occurredAtMs: 12,
};

function report(
  events: ApprovalEvidence["events"],
  overrides: Partial<ApprovalEvidence> = {},
): ForgeObservation {
  return {
    sourceInstanceId: "forge",
    repo: "group/project",
    prNumber: 1,
    sourceRevision: 1,
    observedAtMs: 20,
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    mergeableState: "clean",
    unresolvedThreadCount: 0,
    approvalEvidence: {
      baseRef: "main",
      coverage: "complete",
      forgeDecision: "review-required",
      events,
      ...overrides,
    },
  };
}

test("connector approval corrections preserve the event identity within a pull", () => {
  using f = fixture();
  const tx = drizzle(f.db);
  const save = (o: ForgeObservation) =>
    recordConnectorApprovals(tx, repoPartition("forge", "repository"), o);
  expect(save(report([approval]))).toBe(true);
  expect(save(report([approval, dismissal]))).toBe(true);
  expect(save(report([{ ...approval, occurredAtMs: 9 }]))).toBe(false);
  const corrected = { ...approval, revision: 2, occurredAtMs: 9 };
  expect(save(report([corrected]))).toBe(true);
  const reassigned = report([{ ...corrected, revision: 3, reviewId: "other" }]);
  expect(save(reassigned)).toBe(false);
  expect(save({ ...reassigned, prNumber: 2 })).toBe(true);
  expect(save(report([approval]))).toBe(true);
  expect(f.db.query("SELECT COUNT(*) FROM event_record").values()).toEqual([
    [4],
  ]);
});

test("connector history rejects ambiguous events and false completion", () => {
  using f = fixture();
  const tx = drizzle(f.db);
  for (const input of [
    report([approval, approval]),
    report([dismissal]),
    report([approval, { ...dismissal, occurredAtMs: 8 }]),
    report([{ ...approval, actorId: "other" }]),
    report([approval], { decisionChangedAtMs: 21 }),
    report([{ ...approval, occurredAtMs: 21 }]),
    report([approval], {
      coverage: "partial",
      historySnapshot: {
        snapshotDigest: `sha256:${"a".repeat(64)}`,
        page: 0,
        totalPages: 2,
        complete: true,
      },
    }),
  ])
    expect(recordConnectorApprovals(tx, "repo:sample", input)).toBe(false);
  expect(
    recordConnectorApprovals(
      tx,
      "repo:sample",
      report([dismissal], { coverage: "partial" }),
    ),
  ).toBe(true);
});
