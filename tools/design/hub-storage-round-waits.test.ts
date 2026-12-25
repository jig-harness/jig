// Scope: when a repair round's wait may reach a person, and what the storage
// keeps of a read that never came. SQLite and PostgreSQL decide the same.
import { expect, test } from "bun:test";
import type { PullReadinessFacts } from "../../packages/hub/src/core/pull-readiness.ts";
import { inspectChangedWork } from "../../packages/hub/src/push/events.ts";
import type { RecoveredHubStorage } from "../../packages/hub/src/storage/index.ts";
import { accepted } from "./hub-storage-fixture.ts";
import {
  approvedBy,
  pull,
  pullRead,
  readCommit,
} from "./hub-storage-read-fixture.ts";
import { open, recoveryFixture } from "./hub-storage-recovery-fixture.ts";

const MINUTE = 60_000;
const WORK = "pull:forge:repository:7";

/** A read that finds a required check still running. */
const pending: PullReadinessFacts = {
  headBranch: { name: "change", repositoryId: "repository" },
  points: [],
  policy: {
    revision: null,
    requiredChecks: ["gates"],
    reviewerApp: null,
    reviewerPattern: null,
    reviewWitness: null,
    holdLabels: [],
  },
  checks: [],
  mergeable: "MERGEABLE",
  mergeState: "CLEAN",
  threadsComplete: true,
  reviewedHead: false,
  earlierLine: {},
};

async function waitingPull(f: ReturnType<typeof recoveryFixture>) {
  let nowMs = MINUTE;
  const now = () => nowMs;
  let hub: RecoveredHubStorage = await open(f, { now });
  const read = async () =>
    expect(
      await hub.recordTrustedRead(
        readCommit(
          hub.captureSourceTarget(pull),
          [
            pullRead({
              observedAtMs: nowMs,
              isDraft: false,
              pullLabels: [],
              approvalEvidence: approvedBy([]),
            }),
          ],
          { pullReadiness: pending },
        ),
      ),
    ).toEqual(accepted);
  await read();
  expect(
    await hub.takeOverPull({
      forgeId: "forge",
      repositoryId: "repository",
      number: 7,
      repo: "owner/repository",
      baseBranch: "main",
      defaultBranch: "main",
      actor: "owner",
    }),
  ).toMatchObject({ ok: true });
  return {
    read,
    refuse: (holdUntilAtMs: number) =>
      hub.recordReadinessAttempt({
        ...hub.captureSourceTarget(pull),
        atMs: nowMs,
        sent: false,
        holdUntilAtMs,
      }),
    work: () => hub.workItem(WORK, ["repository"]),
    pushKeys() {
      const work = hub.workItem(WORK, ["repository"]);
      if (!work) throw new Error("no work");
      return inspectChangedWork({
        work,
        repoId: "owner/repository",
        serial: 1,
        nowMs,
        escalatedReservations: [],
      }).events.map(({ dedupKey }) => dedupKey);
    },
    pass(minutes: number) {
      nowMs += minutes * MINUTE;
      return nowMs;
    },
    async reopen(reason: "reconcile" | "restore") {
      hub[Symbol.dispose]();
      const fence = await f.anchor.readCoordinator("sample");
      if (!fence.ok) throw new Error("no fence");
      hub = await open(f, { now, reason, expectedFence: fence.value });
    },
    [Symbol.dispose]: () => hub[Symbol.dispose](),
  };
}

test("a wait without a read stays with the Hub across a restart and a restore", async () => {
  using f = recoveryFixture();
  using on = await waitingPull(f);
  const at = on.pass(1);
  const next = at + 60 * MINUTE;
  expect(await on.refuse(next)).toEqual(accepted);
  // The same refusal again keeps nothing new.
  expect(await on.refuse(next)).toEqual({ ok: true, changed: false });
  on.pass(120);
  const waits = {
    repair: { decision: { kind: "wait", reason: "evidence" } },
    pullJudgment: { notRead: { sinceMs: MINUTE, nextAtMs: next } },
  };
  expect(on.work()).toMatchObject(waits);
  for (const reason of ["reconcile", "restore"] as const) {
    await on.reopen(reason);
    expect(on.work()).toMatchObject(waits);
  }
  // The next full read finds the same check still missing after the hour.
  await on.read();
  expect(on.work()?.pullJudgment).not.toHaveProperty("notRead");
  expect(on.work()?.repair?.decision).toMatchObject({
    kind: "person",
    reason: "wait-expired",
    waitingFor: "checks",
  });
});

test("a wait that the Hub kept reading reaches a person after its hour", async () => {
  using f = recoveryFixture();
  using on = await waitingPull(f);
  on.pass(59);
  await on.read();
  expect(on.work()?.repair?.decision).toMatchObject({ kind: "wait" });
  on.pass(1);
  expect(on.work()?.repair?.decision).toMatchObject({
    kind: "person",
    reason: "wait-expired",
  });
});

test("an expired wait has one notice key however often it is read, also after a restart", async () => {
  using f = recoveryFixture();
  using on = await waitingPull(f);
  on.pass(59);
  await on.read();
  expect(on.pushKeys()).toEqual([]);
  on.pass(1);
  const told = on.pushKeys();
  expect(told).toEqual([
    `need-parked:repair:${WORK}:0:wait-expired:checks:${61 * MINUTE}`,
  ]);
  on.pass(1);
  expect(on.pushKeys()).toEqual(told);
  await on.read();
  expect(on.pushKeys()).toEqual(told);
  await on.reopen("reconcile");
  await on.read();
  expect(on.pushKeys()).toEqual(told);
});
