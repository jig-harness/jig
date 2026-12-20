import { expect, test } from "bun:test";
import { type DriveOfferStore, offerDriveRound } from "./offer.ts";
import type { DriveFacts } from "./round.ts";

const pr = {
  prNumber: 23,
  branch: "work/23",
  headSha: "a".repeat(40),
  baseSha: "b".repeat(40),
  mergeableState: "clean" as const,
};
const facts: DriveFacts = {
  publication: { repo: "example/project", prNumber: 23, branch: pr.branch },
  snapshot: {
    snapshotId: "c".repeat(32),
    workId: "pull:23",
    repo: "example/project",
    evidenceRevision: 7,
    authorityGeneration: 1,
    observedAtMs: 42,
    pr,
    failedChecks: [
      {
        provider: "github-actions",
        runId: "42",
        runAttempt: 1,
        checkName: "test",
        logExcerpt: "1 assertion failed",
      },
    ],
    threads: [],
  },
  state: "open",
  isDraft: true,
  reviews: "complete",
  checks: { headSha: pr.headSha, state: "red" },
  rounds: [],
};
const placement = {
  offerId: "d".repeat(32),
  hostId: "host",
  boot: "boot",
  grantRevision: 1,
  lifetimeMs: 5000,
  target: "gh:repo:pull:23",
  sourceInstanceId: "github",
  repositoryId: "repo",
  inputs: [{ partition: "source:repo", target: "pull:23", watermark: 7 }],
};

function fakeStore() {
  let headSha = pr.headSha;
  let rounds = 0;
  const accepted: Parameters<DriveOfferStore["offerWork"]>[] = [];
  const store: DriveOfferStore = {
    async offerWork(terms, guard) {
      if (guard.headSha !== headSha || guard.expectedPriorRounds !== rounds)
        return false;
      rounds++;
      accepted.push([terms, guard]);
      return true;
    },
  };
  return {
    store,
    accepted,
    moveHead: () => {
      headSha = "e".repeat(40);
    },
  };
}

test("offers existing branches with the frozen check evidence and branch exclusivity", async () => {
  const { store, accepted } = fakeStore();
  expect(await offerDriveRound(facts, placement, store)).toMatchObject({
    kind: "offered",
  });
  expect(accepted).toMatchObject([
    [
      {
        workId: "pull:23",
        evidenceRevision: 7,
        actionKind: "ci.repair",
        offered: {
          targetKind: "pr-branch",
          prNumber: 23,
          branch: pr.branch,
          headSha: pr.headSha,
          baseSha: pr.baseSha,
          failedCheckCount: 1,
        },
        targets: [
          {
            kind: "branch",
            sourceInstanceId: "github",
            repositoryId: "repo",
            ref: "refs/heads/work/23",
          },
        ],
        inputs: placement.inputs,
      },
      { headSha: pr.headSha, expectedPriorRounds: 0, snapshot: facts.snapshot },
    ],
  ]);
});

test("one concurrent writer wins and an old head loses the offer", async () => {
  const { store, accepted, moveHead } = fakeStore();
  const results = await Promise.all([
    offerDriveRound(facts, placement, store),
    offerDriveRound(facts, placement, store),
  ]);
  expect(results.map(({ kind }) => kind)).toEqual(["offered", "refused"]);
  moveHead();
  expect(
    await offerDriveRound(
      {
        ...facts,
        rounds: [
          {
            headSha: pr.headSha,
            state: "ended",
            kind: "ci.repair",
            checkNames: ["test"],
          },
        ],
      },
      placement,
      store,
    ),
  ).toEqual({ kind: "refused" });
  expect(accepted).toHaveLength(1);
});

test("a draft promotion is not offered as worker work", async () => {
  const { store, accepted } = fakeStore();
  expect(
    await offerDriveRound(
      { ...facts, checks: { headSha: pr.headSha, state: "green" } },
      placement,
      store,
    ),
  ).toMatchObject({ kind: "mark-ready" });
  expect(accepted).toHaveLength(0);
});
