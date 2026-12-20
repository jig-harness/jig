import { expect, test } from "bun:test";
import { type DriveFacts, nextDriveRound } from "./round.ts";

const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
const pr = {
  prNumber: 23,
  branch: "work/23",
  headSha,
  baseSha,
  mergeableState: "clean" as const,
};
const snapshot = {
  snapshotId: "c".repeat(32),
  workId: "pull:23",
  repo: "example/project",
  evidenceRevision: 7,
  authorityGeneration: 1,
  observedAtMs: 42,
  pr,
  threads: [],
};
const publication = { repo: snapshot.repo, prNumber: 23, branch: pr.branch };
const withoutPublication: DriveFacts = {
  snapshot,
  state: "open",
  isDraft: true,
  reviews: "complete",
  checks: { headSha, state: "green" },
  rounds: [],
};
const facts: DriveFacts = { ...withoutPublication, publication };
const thread = { threadId: "RT_1", threadRevision: 2, resolved: false };
const failedCheck = {
  provider: "github-actions" as const,
  runId: "42",
  runAttempt: 1,
  checkName: "test",
  logExcerpt: "1 assertion failed",
};

test("only the open pull and branch confirmed by publication can be driven", () => {
  expect(nextDriveRound(withoutPublication)).toEqual({
    kind: "wait",
    reason: "unpublished-pull",
  });
  expect(nextDriveRound({ ...facts, state: "closed" }).kind).toBe("wait");
  expect(
    nextDriveRound({
      ...facts,
      publication: { ...publication, branch: "some-other-branch" },
    }).kind,
  ).toBe("wait");
});

test("conflict repair precedes review and CI, and review precedes CI", () => {
  const reviewAndCi: DriveFacts = {
    ...facts,
    snapshot: { ...snapshot, threads: [thread], failedChecks: [failedCheck] },
    checks: { headSha, state: "red" },
  };
  expect(
    nextDriveRound({
      ...reviewAndCi,
      snapshot: {
        ...reviewAndCi.snapshot,
        pr: { ...pr, mergeableState: "dirty" },
      },
    }).kind,
  ).toBe("conflict.resolve");
  expect(nextDriveRound(reviewAndCi).kind).toBe("review.respond");
  const repair = nextDriveRound({
    ...reviewAndCi,
    snapshot: {
      ...reviewAndCi.snapshot,
      threads: [{ ...thread, resolved: true }],
    },
  });
  expect(repair).toMatchObject({
    kind: "ci.repair",
    headSha,
    evidenceRevision: 7,
    round: 1,
  });
});

test("an active round blocks a successor even after the head changes", () => {
  expect(
    nextDriveRound({
      ...facts,
      rounds: [{ headSha: baseSha, kind: "review.respond", state: "active" }],
    }),
  ).toEqual({ kind: "wait", reason: "active-round" });
});

test("waits for complete review, mergeability and check evidence on the current head", () => {
  expect(nextDriveRound({ ...facts, reviews: "pending" }).kind).toBe("wait");
  expect(
    nextDriveRound({ ...facts, checks: { headSha, state: "pending" } }).kind,
  ).toBe("wait");
  expect(
    nextDriveRound({ ...facts, checks: { headSha: baseSha, state: "green" } })
      .kind,
  ).toBe("wait");
  expect(
    nextDriveRound({ ...facts, checks: { headSha, state: "red" } }).kind,
  ).toBe("wait");
  expect(
    nextDriveRound({
      ...facts,
      snapshot: { ...snapshot, pr: { ...pr, mergeableState: "unknown" } },
    }).kind,
  ).toBe("wait");
});

test("mark ready only at convergence and hand a ready pull request to the owner", () => {
  expect(nextDriveRound(facts)).toMatchObject({ kind: "mark-ready", headSha });
  expect(nextDriveRound({ ...facts, isDraft: false })).toMatchObject({
    kind: "owner",
    reason: "ready",
    headSha,
  });
  expect(nextDriveRound({ ...facts, held: true })).toMatchObject({
    kind: "owner",
    reason: "held",
    headSha,
  });
});

test("total rounds persist across heads and pending checks spend no rounds", () => {
  const rounds = Array.from({ length: 10 }, () => ({
    headSha: baseSha,
    kind: "review.respond" as const,
    state: "ended" as const,
  }));
  expect(
    nextDriveRound({
      ...facts,
      rounds,
      snapshot: { ...snapshot, threads: [thread] },
    }),
  ).toMatchObject({ kind: "owner", reason: "round-limit", headSha });
  expect(
    nextDriveRound({ ...facts, rounds, checks: { headSha, state: "pending" } })
      .kind,
  ).toBe("wait");
});

test("the local repair limits apply on the failed head", () => {
  const rounds = [
    { headSha, kind: "ci.repair" as const, state: "ended" as const },
    { headSha, kind: "ci.repair" as const, state: "ended" as const },
  ];
  const red: DriveFacts = {
    ...facts,
    snapshot: { ...snapshot, failedChecks: [failedCheck] },
    checks: { headSha, state: "red" },
    rounds,
  };
  expect(nextDriveRound(red)).toMatchObject({
    kind: "owner",
    reason: "round-limit",
  });
  expect(nextDriveRound({ ...red, rounds: rounds.slice(1) })).toMatchObject({
    kind: "ci.repair",
    round: 2,
  });
});
