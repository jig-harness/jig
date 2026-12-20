import { approvalHistorySnapshotDigest } from "./hub-approval-evidence.ts";
import { expect, test } from "bun:test";
import type {
  ApprovalEvidence,
  ApprovalReviewEvent,
  ForgeObservation,
} from "../../packages/protocol/src/contract/entry.ts";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { recordConnectorApprovals } from "../../packages/hub/src/storage/connector-approvals.ts";
import {
  openHubStorage,
  repoPartition,
} from "../../packages/hub/src/storage/index.ts";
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

const reporter = { credentialId: "reader", recordedAtMs: 20 };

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

test("a correction cannot move an approval after a dismissal in a prior slice", () => {
  using f = fixture();
  const tx = drizzle(f.db);
  const save = (events: ApprovalEvidence["events"]) =>
    recordConnectorApprovals(
      tx,
      "repo:sample",
      report(events, { coverage: "partial" }),
    );
  expect(save([approval, dismissal])).toBe(true);
  expect(save([{ ...approval, revision: 2, occurredAtMs: 13 }])).toBe(false);
  expect(save([{ ...approval, revision: 2, occurredAtMs: 11 }])).toBe(true);
});

test.each([false, true])(
  "approval pages assemble final page first, superseded=%s",
  (superseded) => {
    using f = fixture();
    using store = openHubStorage(f.config);
    const first = report([approval], { coverage: "partial" });
    const last = report([dismissal], { coverage: "partial" });
    const snapshotDigest = approvalHistorySnapshotDigest(
      { forgeId: "forge", repoId: "repository", pullId: "1" },
      [first.approvalEvidence, last.approvalEvidence].filter(
        (e) => e !== undefined,
      ),
    );
    if (!snapshotDigest) throw new TypeError("no digest");
    function save(o: ForgeObservation, page: number, digest = snapshotDigest) {
      const evidence = o.approvalEvidence;
      if (!evidence || !digest) throw new TypeError("no approval");
      return store.recordConnectorBatch(
        [
          {
            kind: "forge",
            repositoryId: "repository",
            trust: "connector",
            coverage: "partial",
            observation: {
              ...o,
              sourceRevision: page + 11,
              approvalEvidence: {
                ...evidence,
                historySnapshot: {
                  snapshotDigest: digest,
                  page,
                  totalPages: 2,
                  complete: page === 1,
                },
              },
            },
          },
        ],
        () => undefined,
        reporter,
      );
    }
    const events = () =>
      f.db
        .query(
          "SELECT occurred_ms FROM event_record WHERE family='connector-approval' ORDER BY occurred_ms",
        )
        .values();
    expect(save(last, 1).ok).toBe(true);
    expect(events()).toEqual([]);
    if (superseded) {
      expect(
        store.recordConnectorBatch(
          [
            {
              kind: "forge",
              repositoryId: "repository",
              trust: "connector",
              coverage: "partial",
              observation: {
                ...report([], { coverage: "partial" }),
                sourceRevision: 20,
              },
            },
          ],
          () => undefined,
          reporter,
        ).ok,
      ).toBe(true);
    }
    expect(save(first, 0)).toMatchObject({
      ok: true,
      payload: { ignoredStaleCount: 1 },
    });
    expect(events()).toEqual(superseded ? [] : [[10], [12]]);
    expect(save(first, 0).ok).toBe(true);
    expect(save(last, 0)).toMatchObject({ ok: false, code: "invalid-input" });
    const bad = `sha256:${"f".repeat(64)}`;
    expect(save(first, 0, bad).ok).toBe(true);
    expect(save(last, 1, bad)).toMatchObject({
      ok: false,
      code: "invalid-input",
    });
    expect(events()).toEqual(superseded ? [] : [[10], [12]]);
  },
);

test("a delayed page cannot complete a snapshot after an intervening observation", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  const first = report([approval], { coverage: "partial" });
  const last = report([dismissal], { coverage: "partial" });
  const digest = approvalHistorySnapshotDigest(
    { forgeId: "forge", repoId: "repository", pullId: "1" },
    [first.approvalEvidence, last.approvalEvidence].filter(
      (e) => e !== undefined,
    ),
  );
  if (!digest) throw new TypeError("no digest");
  const snapshotDigest: string = digest;
  function save(o: ForgeObservation, page: number, revision: number) {
    const evidence = o.approvalEvidence;
    if (!evidence) throw new TypeError("no approval");
    return store.recordConnectorBatch(
      [
        {
          kind: "forge",
          repositoryId: "repository",
          trust: "connector",
          coverage: "partial",
          observation: {
            ...o,
            sourceRevision: revision,
            approvalEvidence: {
              ...evidence,
              historySnapshot: {
                snapshotDigest,
                page,
                totalPages: 2,
                complete: page === 1,
              },
            },
          },
        },
      ],
      () => undefined,
      reporter,
    );
  }
  const events = () =>
    f.db
      .query(
        "SELECT occurred_ms FROM event_record WHERE family='connector-approval' ORDER BY occurred_ms",
      )
      .values();
  expect(save(first, 0, 11).ok).toBe(true);
  expect(
    store.recordConnectorBatch(
      [
        {
          kind: "forge",
          repositoryId: "repository",
          trust: "connector",
          coverage: "partial",
          observation: {
            ...report([], { coverage: "partial" }),
            sourceRevision: 12,
          },
        },
      ],
      () => undefined,
      reporter,
    ).ok,
  ).toBe(true);
  expect(save(last, 1, 13)).toMatchObject({ ok: true });
  expect(events()).toEqual([]);
});
