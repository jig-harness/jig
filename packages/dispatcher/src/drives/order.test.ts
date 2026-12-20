import { expect, test } from "bun:test";
import { worker } from "@jig/protocol/bindings/worker";
import type { CiRepairOrder, WorkOfferedEvent } from "@jig/protocol/contract";
import {
  isWorkerSnapshotFile,
  type WorkerSnapshotFile,
} from "@jig/protocol/worker-files";
import { driveOrder } from "./order.ts";

const pr = {
  prNumber: 23,
  branch: "work/23",
  headSha: "a".repeat(40),
  baseSha: "b".repeat(40),
  mergeableState: "clean" as const,
};
const frozen: WorkerSnapshotFile = {
  snapshotId: "c".repeat(32),
  workId: "pull:23",
  repo: "example/project",
  evidenceRevision: 7,
  authorityGeneration: 1,
  observedAtMs: 42,
  pr,
  threads: [
    { threadId: "RT_open", threadRevision: 2, resolved: false },
    { threadId: "RT_closed", threadRevision: 3, resolved: true },
  ],
  failedChecks: [
    {
      provider: "github-actions",
      runId: "42",
      runAttempt: 1,
      checkName: "test",
      logExcerpt: "1 assertion failed",
    },
  ],
};
const offer = {
  actionKind: "ci.repair",
  target: {
    targetKind: "pr-branch",
    prNumber: pr.prNumber,
    branch: pr.branch,
    headSha: pr.headSha,
    baseSha: pr.baseSha,
    failedCheckCount: 1,
  },
  workId: frozen.workId,
  repo: frozen.repo,
  evidenceRevision: frozen.evidenceRevision,
} satisfies Pick<
  WorkOfferedEvent["payload"],
  "actionKind" | "target" | "workId" | "repo" | "evidenceRevision"
>;
const claim = {
  attempt: 2,
  authorityGeneration: 1,
  snapshot: {
    mode: "file-ref",
    snapshotDigest: `sha256:${"d".repeat(64)}`,
    snapshotRef: "snapshot.json",
    evidenceRevision: 7,
  },
  execution: {
    workspaceRef: "drive",
    outputDir: "out",
    procedure: "ci.repair",
    model: "test",
    deadlineAtMs: 60000,
  },
} satisfies Pick<
  CiRepairOrder["payload"],
  "attempt" | "snapshot" | "execution" | "authorityGeneration"
>;

test("CI repair pins the same branch and head and references the snapshot with the log", () => {
  expect(isWorkerSnapshotFile(frozen)).toBe(true);
  const order = driveOrder("work-23", offer, claim, frozen);
  expect(worker.routes["ci.repair"]?.request?.check(order)).toBe(true);
  expect(order).toMatchObject({
    kind: "ci.repair",
    payload: {
      branch: pr.branch,
      headSha: pr.headSha,
      failedChecks: ["test"],
      snapshot: claim.snapshot,
      publicationMode: "proposal-only",
    },
  });
});

test("review carries only unresolved thread identities and conflict repair carries the base", () => {
  expect(
    driveOrder(
      "work-23",
      { ...offer, actionKind: "review.respond" },
      claim,
      frozen,
    ),
  ).toMatchObject({
    kind: "review.respond",
    payload: {
      headSha: pr.headSha,
      threads: [{ threadId: "RT_open", threadRevision: 2 }],
    },
  });
  expect(
    driveOrder(
      "work-23",
      { ...offer, actionKind: "conflict.resolve" },
      claim,
      frozen,
    ),
  ).toMatchObject({
    kind: "conflict.resolve",
    payload: { baseSha: pr.baseSha, branch: pr.branch },
  });
});

test("old decisions cannot launch work on a changed head, comparison or evidence revision", () => {
  expect(
    driveOrder("work-23", offer, claim, {
      ...frozen,
      pr: { ...pr, headSha: "e".repeat(40) },
    }),
  ).toBeUndefined();
  expect(
    driveOrder("work-23", offer, claim, {
      ...frozen,
      pr: { ...pr, baseSha: "e".repeat(40) },
    }),
  ).toBeUndefined();
  expect(
    driveOrder("work-23", offer, claim, { ...frozen, evidenceRevision: 8 }),
  ).toBeUndefined();
});
