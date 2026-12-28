// Scope: a person's stop of an issue reaches the same work under another ID:
// the repair round and the follow-up of a pull request that was handed over for
// it. A stop of the pull request itself outlives a restore. SQLite and
// PostgreSQL decide the same.
import { expect, test } from "bun:test";
import { join } from "node:path";
import type { PullReadinessFacts } from "../../packages/hub/src/core/pull-readiness.ts";
import {
  type RecoveredHubStorage,
  trackerPartition,
} from "../../packages/hub/src/storage/index.ts";
import {
  accepted,
  assignment,
  branch,
  grant,
  ownerEnrollment,
} from "./hub-storage-fixture.ts";
import {
  approvedBy,
  issueRead,
  pull,
  pullRead,
  readCommit,
  sha,
} from "./hub-storage-read-fixture.ts";
import {
  type Fixture,
  offerToRunner,
  open,
  recoveryFixture,
  runner,
} from "./hub-storage-recovery-fixture.ts";

const MINUTE = 60_000;
const ISSUE = "issue:forge:repository:12";
const PULL = "pull:forge:repository:7";
const REPO = "owner/repository";
const refused = { ok: false, code: "stale-evidence" } as const;
const issue = {
  partition: trackerPartition("forge"),
  target: '["repository","12"]',
};

/** A pull request whose required check failed, or that was merged. */
const facts = (merged: boolean): PullReadinessFacts => ({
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
  checks: [
    {
      id: "gates-1",
      kind: "CheckRun",
      name: "gates",
      app: "github-actions",
      required: true,
      status: "failed",
      startedAtMs: 1,
      reviewSkipped: false,
    },
  ],
  mergeable: "MERGEABLE",
  mergeState: "BLOCKED",
  threadsComplete: true,
  reviewedHead: false,
  earlierLine: {},
  ...(merged ? { mergeSha: sha("c") } : {}),
});

/** An issue that a host was offered once, and a pull request handed over for
 * it. The offer of the issue is over. */
async function handedOver(f: Fixture) {
  let nowMs = 220;
  const now = () => nowMs;
  const expiresAtMs = 1_000 * MINUTE;
  ownerEnrollment(
    f.db,
    { ...grant, subject: runner.hostId, expiresAtMs },
    REPO,
  );
  const repositories = [{ repositoryId: "repository", repoId: REPO }];
  const configured = { ...f, config: { ...f.config, repositories } };
  let hub: RecoveredHubStorage = await open(configured, { now });
  // The grant of the host.
  await offerToRunner(hub, runner, expiresAtMs);
  const readPull = async (merged = false) => {
    nowMs += MINUTE;
    const read = pullRead({
      observedAtMs: nowMs,
      state: merged ? "merged" : "open",
      isDraft: false,
      pullLabels: [],
      approvalEvidence: approvedBy([]),
    });
    expect(
      await hub.recordTrustedRead(
        readCommit(hub.captureSourceTarget(pull), [read], {
          pullReadiness: facts(merged),
        }),
      ),
    ).toEqual(accepted);
  };
  expect(await hub.addPartition(issue.partition)).toMatchObject({ ok: true });
  const read = issueRead(
    {
      sourceInstanceId: "forge",
      namespace: "repository",
      itemId: "12",
      issueKey: "12",
      observedAtMs: nowMs,
      state: "open",
      issueLabels: [],
    },
    "repository",
  );
  expect(
    await hub.recordTrustedRead(
      readCommit(hub.captureSourceTarget(issue), [read]),
    ),
  ).toEqual(accepted);
  const input = hub.nextSourceInvalidation(issue.partition);
  if (!input) throw new TypeError("expected the recorded read");
  expect(await hub.applySourceInvalidation(input)).toEqual(accepted);
  expect(await hub.confirmSourceInvalidation(input, nowMs)).toEqual(accepted);
  expect(
    await hub.recordWorkOffer({
      ...runner,
      workId: ISSUE,
      offerId: "offer-of-the-issue",
      target: JSON.stringify([issue.partition, issue.target]),
      evidenceRevision: 1,
      evaluation: 1,
      remaining: 1,
      expiresAtMs: nowMs + 1,
      targets: [
        { ...branch, ref: "refs/heads/issue-1" },
        { ...assignment, itemId: "of-the-issue" },
      ],
      inputs: [input],
    }),
  ).toEqual(accepted);
  await readPull();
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
  ).toMatchObject({ ok: true, value: { taken: { issue: ISSUE } } });
  let requests = 0;
  let offers = 0;
  return {
    now,
    readPull,
    due: (kind: "round" | "followup") =>
      kind === "round"
        ? hub.roundsToOffer("forge", "repository")
        : hub.followupsToOffer("forge", "repository"),
    controls: () => hub.workItem(PULL, ["repository"])?.controls,
    holds: (workId = ISSUE) =>
      hub.workItem(workId, ["repository"])?.holds ?? [],
    async offer(kind: "round" | "followup") {
      offers += 1;
      const terms = {
        ...runner,
        workId: PULL,
        offerId: `offer-${offers}`,
        lifetimeMs: MINUTE,
      };
      return kind === "round"
        ? await hub.offerRound(terms)
        : await hub.offerFollowup(terms);
    },
    /** Claim the newest offer, as a host that has it in hand. */
    claim() {
      const order = f.db
        .query<{ evidence: number; evaluation: number }, [string]>(
          "SELECT evidence_rev AS evidence,evaluation FROM work_order WHERE work_id=?",
        )
        .get(PULL);
      if (!order) throw new TypeError("expected the offered work");
      return hub.claimWork({
        ...runner,
        workId: PULL,
        offerId: `offer-${offers}`,
        expectedEvidenceRevision: Number(order.evidence),
        evaluationGeneration: Number(order.evaluation),
        authorityGeneration: 1,
        id: `claim-${offers}`,
        idempotencyKey: `claim-${offers}`,
        leaseId: `lease-${offers}`,
        nowMs,
        expiresAtMs: nowMs + MINUTE,
      });
    },
    /** What a person asks for the issue, or for other work, in Work. */
    async ask(
      action: "hold" | "stop" | "release",
      args: Readonly<Record<string, unknown>>,
      workId = ISSUE,
    ) {
      requests += 1;
      const requestId = `request-${requests}`;
      expect(
        await hub.decideViewerWork(requestId, (rows) => ({
          value: rows.record({
            action,
            principalId: "alice",
            principalKind: "human",
            key: requestId,
            payloadDigest: "digest",
            requestId,
            requestRevision: 1,
            workId,
            repoId: REPO,
            attempt: null,
            arguments: args,
            reason: null,
            outcome: {},
          }),
          keep: true,
        })),
      ).toEqual({ ok: true, value: undefined });
    },
    async restart() {
      const { fence } = hub;
      hub[Symbol.dispose]();
      hub = await open(configured, { now, expectedFence: fence });
    },
    /** Take a backup, and go on with the Hub that is restored from it. */
    async restoreBackup() {
      const databasePath = join(f.dir, "backup.sqlite");
      f.db.query("VACUUM INTO ?").run(databasePath);
      const { fence } = hub;
      hub[Symbol.dispose]();
      hub = await open(
        { ...configured, config: { ...configured.config, databasePath } },
        { now, expectedFence: fence, reason: "restore" },
      );
      // Past the minutes in which a restored Hub offers nothing at all.
      nowMs += 10 * MINUTE;
    },
    [Symbol.dispose]: () => hub[Symbol.dispose](),
  };
}

test.each([
  ["round", "stale-evidence"],
  ["followup", "work-unavailable"],
] as const)(
  "a person's stop of the issue refuses the %s of its pull request until its release",
  async (kind, unclaimable) => {
    using f = recoveryFixture();
    using on = await handedOver(f);
    await on.readPull(kind === "followup");
    expect(on.due(kind)).toEqual([PULL]);
    expect(await on.offer(kind)).toMatchObject({ ok: true });

    await on.ask("stop", { scope: "drive" });
    // The host has this offer in hand from before the stop.
    expect(await on.claim()).toMatchObject({ ok: false, code: unclaimable });
    for (const restarted of [false, true]) {
      if (restarted) await on.restart();
      expect(on.controls()).toEqual(["stop"]);
      expect(on.due(kind)).toEqual([]);
      expect(await on.offer(kind)).toEqual(refused);
    }
    // Another read of the pull request does not clear it either.
    await on.readPull(kind === "followup");
    expect(on.due(kind)).toEqual([]);
    expect(await on.offer(kind)).toEqual(refused);

    const [stop] = on.holds();
    await on.ask("release", { holdId: stop?.holdId });
    expect(on.controls()).toEqual([]);
    expect(on.due(kind)).toEqual([PULL]);
    expect(await on.offer(kind)).toMatchObject({ ok: true });
    expect(await on.claim()).toMatchObject({ ok: true });
  },
);

test("a person's stop of a pull request is in its backup, and stands after the restore until its release", async () => {
  using f = recoveryFixture();
  using on = await handedOver(f);
  expect(on.due("round")).toEqual([PULL]);
  await on.ask("stop", { scope: "drive" }, PULL);
  const placed = on.holds(PULL);
  expect(placed).toMatchObject([{ kind: "stop", placedBy: "viewer" }]);

  await on.restoreBackup();
  await on.readPull();
  expect(on.holds(PULL)).toEqual(placed);
  expect(on.controls()).toEqual(["stop"]);
  expect(on.due("round")).toEqual([]);
  expect(await on.offer("round")).toEqual(refused);

  await on.ask("release", { holdId: placed[0]?.holdId }, PULL);
  expect(on.holds(PULL)).toEqual([]);
  expect(on.controls()).toEqual([]);
  // Nothing but the stop held the round back.
  expect(on.due("round")).toEqual([PULL]);
  expect(await on.offer("round")).toMatchObject({ ok: true, changed: true });
});

test("Work can show since when a hold and a stop stand, and when the hold ends", async () => {
  using f = recoveryFixture();
  using on = await handedOver(f);
  const untilAtMs = on.now() + MINUTE;
  await on.ask("hold", { holdUntilAtMs: untilAtMs });
  await on.ask("stop", { scope: "drive" });
  const placed = { placedBy: "viewer", placedAtMs: on.now() };
  for (const restarted of [false, true]) {
    if (restarted) await on.restart();
    // The page gets them as JSON, which has no bigint.
    const shown = JSON.parse(JSON.stringify(on.holds()));
    expect(shown).toEqual([
      { holdId: expect.any(String), kind: "hold", ...placed, untilAtMs },
      { holdId: expect.any(String), kind: "stop", ...placed },
    ]);
  }
});
