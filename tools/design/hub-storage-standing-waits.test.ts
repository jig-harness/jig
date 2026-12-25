// Scope: a wait that only a change from outside ends: what counts as the same
// wait, what ends it, and the one card of all pull requests that wait for one
// check of a base branch. SQLite and PostgreSQL decide the same.
import { expect, test } from "bun:test";
import { createInboxItems } from "../../packages/hub/src/adapters/viewer/inbox-items.ts";
import type {
  PullCheck,
  PullReadinessFacts,
} from "../../packages/hub/src/core/pull-readiness.ts";
import type { ViewerAccess } from "../../packages/hub/src/core/viewer/ports.ts";
import { inspectChangedWork } from "../../packages/hub/src/push/events.ts";
import {
  type RecoveredHubStorage,
  trackerPartition,
} from "../../packages/hub/src/storage/index.ts";
import { accepted } from "./hub-storage-fixture.ts";
import {
  approvedBy,
  issueRead,
  pull,
  pullRead,
  readCommit,
  sha,
} from "./hub-storage-read-fixture.ts";
import { open, recoveryFixture } from "./hub-storage-recovery-fixture.ts";

const MINUTE = 60_000;
const POLICY = {
  revision: null,
  requiredChecks: [],
  reviewerApp: null,
  reviewerPattern: null,
  reviewWitness: null,
  holdLabels: [],
};
const issue12 = {
  partition: trackerPartition("forge"),
  target: '["repository","12"]',
};
const REPO = "owner/repository";

const run = (
  name: string,
  status: PullCheck["status"] = "failed",
  id = `${name}-1`,
): PullCheck => ({
  id,
  kind: "CheckRun",
  name,
  app: "github-actions",
  required: true,
  status,
  startedAtMs: 1,
  reviewSkipped: false,
});

/** What a read of a pull request finds. */
interface Found {
  readonly checks?: readonly PullCheck[];
  /** The checks that fail on the base branch. */
  readonly red?: readonly string[];
  readonly head?: string;
  readonly base?: string;
  readonly state?: "open" | "closed";
  readonly points?: PullReadinessFacts["points"];
  readonly mergeable?: PullReadinessFacts["mergeable"];
}

async function openPulls(f: ReturnType<typeof recoveryFixture>) {
  let nowMs = MINUTE;
  const now = () => nowMs;
  let hub: RecoveredHubStorage = await open(f, { now });
  const known = new Set<number>();
  const workId = (number: number) => `pull:forge:repository:${number}`;
  const work = (number = 7) => hub.workItem(workId(number), ["repository"]);
  return {
    work,
    now,
    async read(number = 7, found: Found = {}) {
      const { checks = [run("gates")], red = ["gates"], points = [] } = found;
      const target = {
        partition: pull.partition,
        target: `["pull",${number}]`,
      };
      expect(
        await hub.recordTrustedRead(
          readCommit(
            hub.captureSourceTarget(target),
            [
              pullRead({
                prNumber: number,
                observedAtMs: nowMs,
                headSha: found.head ?? sha("a"),
                baseSha: found.base ?? sha("b"),
                state: found.state ?? "open",
                isDraft: false,
                pullLabels: [],
                approvalEvidence: approvedBy([]),
              }),
            ],
            {
              pullReadiness: {
                headBranch: {
                  name: `change-${number}`,
                  repositoryId: "repository",
                },
                points,
                policy: POLICY,
                checks,
                baseChecks: ["gates", "types"].map((name) => ({
                  kind: "CheckRun",
                  name,
                  app: "github-actions",
                  startedAtMs: 1,
                  status: red.includes(name) ? "failed" : "passed",
                })),
                mergeable: found.mergeable ?? "MERGEABLE",
                mergeState: "BLOCKED",
                threadsComplete: true,
                reviewedHead: false,
                earlierLine: {},
              },
            },
          ),
        ),
      ).toEqual(accepted);
      if (known.has(number)) return;
      known.add(number);
      expect(
        await hub.takeOverPull({
          forgeId: "forge",
          repositoryId: "repository",
          number,
          repo: REPO,
          baseBranch: "main",
          defaultBranch: "main",
          actor: "owner",
        }),
      ).toMatchObject({ ok: true });
      // The Hub looks after it only now, so its next read begins the wait.
      await this.read(number, found);
    },
    pass(minutes: number) {
      nowMs += minutes * MINUTE;
    },
    cards: () =>
      createInboxItems({
        storage: hub,
        repositories: [{ repositoryId: "repository", repoId: REPO }],
      }).items(
        {
          repositories: [REPO],
          visibleHostIds: [],
          fleetScope: "all",
        } as unknown as ViewerAccess,
        ["repository"],
        nowMs,
      ).items,
    pushKeys(number: number) {
      const item = work(number);
      if (!item) throw new Error("no work");
      return inspectChangedWork({
        work: item,
        repoId: REPO,
        serial: 1,
        nowMs,
        escalatedReservations: [],
      }).events.map(({ dedupKey }) => dedupKey);
    },
    /** Whether a page that was current until now learns of the pull request. */
    async wakes(minutes: number) {
      const place = hub.feedPosition(nowMs);
      expect(hub.dashboardDeadline(nowMs)).toBeLessThanOrEqual(
        nowMs + minutes * MINUTE,
      );
      nowMs += minutes * MINUTE;
      return hub.feedChanges(place, nowMs, ["repository"])?.work.has(workId(7));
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

test("one check that is red on the base gets one card for every pull request that waits for it", async () => {
  using f = recoveryFixture();
  using on = await openPulls(f);
  await on.read(8);
  on.pass(30);
  await on.read(7);
  await on.read(9);
  on.pass(30);
  for (const number of [7, 8, 9]) await on.read(number);
  const [first, ...none] = on.cards();
  expect(none).toEqual([]);
  expect(first).toMatchObject({
    workId: "pull:forge:repository:8",
    summary: expect.stringMatching(/“gates” also fails on main .*PR #8/),
  });
  const told = on.pushKeys(8);
  expect(told).toHaveLength(1);

  on.pass(30);
  for (const number of [7, 8, 9]) await on.read(number);
  const all = on.cards();
  expect(all).toEqual([
    expect.objectContaining({
      inboxId: first?.inboxId,
      createdAtMs: first?.createdAtMs,
      summary: expect.stringContaining(
        "3 pull requests wait, the oldest is PR #7",
      ),
    }),
  ]);
  expect(on.pushKeys(7)).toEqual(told);

  // The first one is closed. The others keep the card.
  await on.read(8, { state: "closed" });
  on.pass(1);
  await on.read(10);
  on.pass(60);
  for (const number of [7, 9, 10]) await on.read(number);
  expect(on.cards()).toEqual([
    expect.objectContaining({
      inboxId: first?.inboxId,
      summary: expect.stringContaining("3 pull requests wait"),
    }),
  ]);
  expect(on.pushKeys(10)).toEqual(told);

  // It passes on the base, and later fails again: that is another card.
  for (const number of [7, 9, 10]) await on.read(number, { red: [] });
  expect(on.cards()).toEqual([]);
  await on.read(7);
  on.pass(60);
  await on.read(7);
  const [again] = on.cards();
  expect(again).toBeDefined();
  expect(again?.inboxId).not.toBe(first?.inboxId as string);
  expect(on.pushKeys(7)).not.toEqual(told);
});

test("two checks that are red on the base get a card each", async () => {
  using f = recoveryFixture();
  using on = await openPulls(f);
  const checks = [run("gates"), run("types")];
  await on.read(7, { checks, red: ["gates", "types"] });
  await on.read(8);
  on.pass(60);
  await on.read(7, { checks, red: ["gates", "types"] });
  await on.read(8);
  expect(
    on
      .cards()
      .map(({ summary }) => summary)
      .sort(),
  ).toEqual([
    expect.stringMatching(/“gates”.*2 pull requests wait/),
    expect.stringMatching(/“types”.*PR #7/),
  ]);
});

test("two runs of one check on a pull request count as one pull request", async () => {
  using f = recoveryFixture();
  using on = await openPulls(f);
  // Without a start time neither run replaces the other.
  const checks = ["gates-1", "gates-2"].map((id) => ({
    ...run("gates", "failed", id),
    startedAtMs: null,
  }));
  await on.read(7, { checks });
  on.pass(60);
  await on.read(7, { checks });
  expect(on.cards()).toEqual([
    expect.objectContaining({
      summary: expect.stringMatching(/“gates” also fails on main .*PR #7/),
    }),
  ]);
  expect(on.cards()[0]?.summary).not.toContain("pull requests wait");
  await on.read(8);
  on.pass(60);
  await on.read(7, { checks });
  await on.read(8);
  expect(on.cards().map(({ summary }) => summary)).toEqual([
    expect.stringContaining("2 pull requests wait, the oldest is PR #7"),
  ]);
});

test.each<[string, Found]>([
  ["a new head", { head: sha("d") }],
  ["another base commit", { base: sha("e") }],
  ["a new run of the check", { checks: [run("gates", "failed", "gates-2")] }],
  ["a check that passes on the base", { red: [] }],
  ["a check that passes", { checks: [run("gates", "passed")] }],
])("%s ends the wait and its card", async (_, change) => {
  using f = recoveryFixture();
  using on = await openPulls(f);
  await on.read();
  on.pass(60);
  await on.read();
  expect(on.cards()).toHaveLength(1);
  await on.read(7, change);
  expect(on.cards()).toEqual([]);
  // What still waits has its whole hour again.
  on.pass(59);
  await on.read(7, change);
  expect(on.cards()).toEqual([]);
});

test("a wait that no round can end reaches a person without the offer of one more", async () => {
  using f = recoveryFixture();
  using on = await openPulls(f);
  await on.read();
  on.pass(60);
  await on.read();
  // Also while an answer lacks evidence, which alone would offer one.
  for (const mergeable of ["MERGEABLE", "UNKNOWN"] as const) {
    await on.read(7, { mergeable });
    const repair = on.work()?.repair;
    expect(repair?.decision).toMatchObject({
      kind: "person",
      reason: "wait-expired",
      waitingFor: "base-red",
    });
    expect(repair?.oneMoreRound).toBeUndefined();
    expect(on.cards()).toHaveLength(1);
  }
});

test("a review to answer or an unknown mergeability does not start the hour again", async () => {
  using f = recoveryFixture();
  using on = await openPulls(f);
  await on.read();
  on.pass(30);
  await on.read(7, { points: [{ id: "thread-1", revision: 1 }] });
  expect(on.work()?.repair?.decision).toMatchObject({ kind: "round" });
  await on.read(7, { mergeable: "UNKNOWN" });
  on.pass(30);
  await on.read();
  const cards = on.cards();
  expect(cards).toHaveLength(1);
  await on.read(7, { mergeable: "UNKNOWN" });
  expect(on.cards()).toEqual(cards);
});

test("the hour goes on across a restart and a restore", async () => {
  using f = recoveryFixture();
  using on = await openPulls(f);
  await on.read();
  const endsAtMs = on.now() + 60 * MINUTE;
  on.pass(59);
  await on.read();
  for (const reason of ["reconcile", "restore"] as const)
    await on.reopen(reason);
  await on.read();
  expect(on.work()?.repair?.decision).toEqual({
    kind: "wait",
    reason: "base-red",
  });
  expect(await on.wakes(1)).toBe(true);
  expect(on.work()?.repair?.decision).toMatchObject({
    kind: "person",
    waitingFor: "base-red",
    deadlineAtMs: endsAtMs,
  });
});

test("nobody is told while the Hub does not read the pull request", async () => {
  using f = recoveryFixture();
  using on = await openPulls(f);
  await on.read();
  on.pass(300);
  expect(on.cards()).toEqual([]);
  await on.read();
  expect(on.cards()).toHaveLength(1);
});

test("machines that find the issue of a follow-up held reach a person until a read shows the hold", async () => {
  using f = recoveryFixture();
  let nowMs = MINUTE;
  using hub = await open(f, { now: () => nowMs });
  const readIssue = async (issueLabels: readonly string[]) => {
    nowMs += MINUTE;
    expect(
      await hub.recordTrustedRead(
        readCommit(hub.captureSourceTarget(issue12), [
          issueRead(
            {
              sourceInstanceId: "forge",
              namespace: "repository",
              itemId: "12",
              issueKey: "12",
              observedAtMs: nowMs,
              state: "open",
              issueLabels: [...issueLabels],
            },
            "repository",
          ),
        ]),
      ),
    ).toEqual(accepted);
  };
  const readPull = async (merged: boolean) =>
    expect(
      await hub.recordTrustedRead(
        readCommit(
          hub.captureSourceTarget(pull),
          [
            pullRead({
              observedAtMs: nowMs,
              state: merged ? "merged" : "open",
              isDraft: false,
              pullLabels: [],
              approvalEvidence: approvedBy([]),
            }),
          ],
          {
            pullReadiness: {
              headBranch: { name: "change", repositoryId: "repository" },
              points: [],
              policy: POLICY,
              checks: [],
              mergeable: "MERGEABLE",
              mergeState: "CLEAN",
              threadsComplete: true,
              reviewedHead: false,
              earlierLine: {},
              ...(merged ? { mergeSha: sha("c") } : {}),
            },
          },
        ),
      ),
    ).toEqual(accepted);
  expect(await hub.addPartition(issue12.partition)).toMatchObject({ ok: true });
  await readIssue([]);
  await readPull(false);
  expect(
    await hub.takeOverPull({
      forgeId: "forge",
      repositoryId: "repository",
      number: 7,
      repo: REPO,
      baseBranch: "main",
      defaultBranch: "main",
      actor: "owner",
      issue: "12",
    }),
  ).toMatchObject({
    ok: true,
    value: { taken: { issue: "issue:forge:repository:12" } },
  });
  nowMs += MINUTE;
  await readPull(true);
  const WORK = "pull:forge:repository:7";
  const settled = () => hub.workItem(WORK, ["repository"])?.settled;
  expect(hub.workItem(WORK, ["repository"])).toMatchObject({
    settled: { followup: "due" },
  });
  const followup = JSON.stringify({
    followup: {
      mergeSha: sha("c"),
      prNumber: 7,
      issue: "issue:forge:repository:12",
    },
  });
  f.db.run("INSERT INTO work_order VALUES ('work',?,?,1,1,NULL,1,'{}')", [
    WORK,
    WORK,
  ]);
  for (const attempt of [1, 2, 3]) {
    nowMs += MINUTE;
    f.db.run(
      "INSERT INTO offer VALUES ('work',?,?,'boot',?,1,1,'claimed',1,?)",
      [`offer-${attempt}`, "host", WORK, followup],
    );
    f.db.run(
      "INSERT INTO attempt VALUES ('work',?,?,?,'boot',1,?,?,NULL,NULL,'released:source-ineligible',?)",
      [WORK, attempt, "host", `lease-${attempt}`, nowMs, nowMs],
    );
    f.db.run("INSERT INTO attempt_recovery VALUES ('work',?,?,?,1)", [
      WORK,
      attempt,
      `offer-${attempt}`,
    ]);
  }
  expect(settled()).toMatchObject({
    followup: "person",
    followupRefused: true,
  });
  await readIssue([]);
  expect(settled()?.followup).toBe("person");
  await readIssue(["other", "jig:hold"]);
  expect(settled()?.followup).toBe("held");
  await readIssue([]);
  expect(settled()?.followup).toBe("due");
});
