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

test("CI repair allowances belong to an exact head and check name", () => {
  const prior = {
    headSha,
    kind: "ci.repair" as const,
    state: "ended" as const,
    checkNames: ["test"],
  };
  const red: DriveFacts = {
    ...facts,
    snapshot: { ...snapshot, failedChecks: [failedCheck] },
    checks: { headSha, state: "red" },
    rounds: [prior, prior],
  };
  expect(nextDriveRound(red)).toMatchObject({
    kind: "owner",
    reason: "round-limit",
  });
  expect(nextDriveRound({ ...red, rounds: [prior] })).toMatchObject({
    kind: "ci.repair",
    round: 2,
  });
  const newCheck = { ...failedCheck, checkName: "lint" };
  expect(
    nextDriveRound({
      ...red,
      snapshot: { ...red.snapshot, failedChecks: [failedCheck, newCheck] },
    }),
  ).toMatchObject({ kind: "ci.repair", round: 3, failedChecks: [newCheck] });
});

test("one conflict repair exhausts the drive's conflict allowance across heads", () => {
  expect(
    nextDriveRound({
      ...facts,
      snapshot: { ...snapshot, pr: { ...pr, mergeableState: "dirty" } },
      rounds: [{ headSha: baseSha, kind: "conflict.resolve", state: "ended" }],
    }),
  ).toMatchObject({ kind: "owner", reason: "round-limit" });
});

test("an unsettled existing drive waits and a parked decision goes to the owner", () => {
  for (const state of ["driven", "refused", "silent", "unplaced"] as const) {
    expect(nextDriveRound({ ...facts, drive: { state } }).kind).toBe("wait");
  }
  expect(
    nextDriveRound({ ...facts, drive: { state: "needs-person" } }).kind,
  ).toBe("owner");
});

test("allows a draft-skipping reviewer to start when the other facts are green", () => {
  expect(nextDriveRound({ ...facts, reviews: "draft-skipped" }).kind).toBe(
    "mark-ready",
  );
  expect(
    nextDriveRound({
      ...facts,
      reviews: "draft-skipped",
      isDraft: false,
    }).kind,
  ).toBe("wait");
});

test("red repair waits for a check log excerpt in its frozen snapshot", () => {
  const { logExcerpt: _excerpt, ...withoutLog } = failedCheck;
  expect(
    nextDriveRound({
      ...facts,
      checks: { headSha, state: "red" },
      snapshot: { ...snapshot, failedChecks: [withoutLog] },
    }),
  ).toEqual({ kind: "wait", reason: "check-details-pending" });
});

test("a check without an excerpt is left out when another check can be repaired", () => {
  const { logExcerpt: _excerpt, ...withoutLog } = failedCheck;
  expect(
    nextDriveRound({
      ...facts,
      checks: { headSha, state: "red" },
      snapshot: {
        ...snapshot,
        failedChecks: [failedCheck, { ...withoutLog, checkName: "lint" }],
      },
    }),
  ).toMatchObject({ kind: "ci.repair", failedChecks: [failedCheck] });
});

test("a check whose repairs are spent goes to the owner though another has no log", () => {
  const { logExcerpt: _excerpt, ...withoutLog } = failedCheck;
  const prior = {
    headSha,
    kind: "ci.repair" as const,
    state: "ended" as const,
    checkNames: ["test"],
  };
  expect(
    nextDriveRound({
      ...facts,
      checks: { headSha, state: "red" },
      snapshot: {
        ...snapshot,
        failedChecks: [failedCheck, { ...withoutLog, checkName: "lint" }],
      },
      rounds: [prior, prior],
    }),
  ).toMatchObject({ kind: "owner", reason: "round-limit" });
});
