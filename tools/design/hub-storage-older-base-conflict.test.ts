// Scope: part 1b of #5486 — older-base CONFLICTING rounds, conflict-gone memory
// for (head, comparedBase), mixed-version conflictPrecheck gating, tip
// conflict-gone 1-hour standing handoff, and MERGE invariance
// across SQLite and PostgreSQL 18.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import {
  canonicalDigest,
  journalGenesis,
} from "../../packages/protocol/src/effect-journal.ts";
import { createInboxItems } from "../../packages/hub/src/adapters/viewer/inbox-items.ts";
import type { ViewerAccess } from "../../packages/hub/src/core/viewer/ports.ts";
import { readinessOf } from "../../packages/hub/src/adapters/viewer/merge-facts.ts";
import { hostChoice } from "../../packages/hub/src/program/host-choice.ts";
import { oneMoreRoundId } from "../../packages/hub/src/storage/one-more-round.ts";
import {
  accepted,
  branch,
  grant,
  ownerEnrollment,
} from "./hub-storage-fixture.ts";
import {
  BASE_0,
  BASE_1,
  baseSha,
  CHECK_POLICY,
  checkNode,
  HEAD,
  MINUTE,
  openThread,
  OTHER_HEAD,
  REPO,
  setupPull,
  WORK,
} from "./hub-storage-older-base-fixture.ts";
import {
  chainLink,
  journal,
  recoveryFixture,
  runner,
  target,
} from "./hub-storage-recovery-fixture.ts";

const HOUR = 60 * MINUTE;
const SECOND_HOST = { hostId: "host-old", boot: "boot-old", grantRevision: 1 };

async function completeConflictGone(
  f: ReturnType<typeof recoveryFixture>,
  on: Awaited<ReturnType<typeof setupPull>>,
  id: string,
  extra: { readonly launched?: boolean } = {},
) {
  expect(await on.offer()).toMatchObject(accepted);
  expect(await on.claim()).toMatchObject(accepted);
  const attempt = on.attemptCount();
  const order = f.db
    .query<{ evidence: number }, [string]>(
      "SELECT evidence_rev AS evidence FROM work_order WHERE work_id=?",
    )
    .get(WORK);
  assert(order, "expected work order");
  const evidenceRevision = Number(order.evidence);
  const leaseId = `round-lease-${attempt}`;
  if (extra.launched) {
    const reservationId = "a".repeat(32);
    const invocationId = "b".repeat(32);
    const effect = {
      effectKind: "launch",
      workId: WORK,
      attempt,
      target: {
        ...target,
        workflow: "conflict.resolve",
        bindingAuthorityGeneration: 1,
      },
    } as const;
    expect(
      await on.hub().reserveEffect({
        ...runner,
        ...effect,
        leaseId,
        authorityGeneration: 1,
        expectedEvidenceRevision: evidenceRevision,
        id: `reserve-${id}`,
        idempotencyKey: `reserve-${id}`,
        reservationId,
        effectDigest: canonicalDigest(effect),
        exclusiveTargets: [{ ...branch, ref: "refs/heads/change" }],
        evidenceDeadlineAtMs: on.now() + 9 * MINUTE,
        nowMs: on.now(),
      }),
    ).toMatchObject(accepted);
    const link = chainLink(
      1,
      journalGenesis(journal),
      "consume-pending",
      reservationId,
      invocationId,
    );
    expect(
      await on.hub().consumeEffect({
        ...runner,
        workId: WORK,
        attempt,
        leaseId,
        authorityGeneration: 1,
        expectedEvidenceRevision: evidenceRevision,
        id: `consume-${id}`,
        reservationId,
        invocationId,
        journalTipSeq: link.seq,
        journalTipDigest: link.entryDigest,
        anchorExtension: [link],
        nowMs: on.now(),
      }),
    ).toMatchObject(accepted);
    expect(
      await on.hub().settleEffect(
        {
          ...runner,
          workId: WORK,
          attempt,
          authorityGeneration: 1,
          reservationId,
          invocationId,
          id: `start-${id}`,
          nowMs: on.now(),
        },
        {
          resolution: "confirmed-applied",
          appliedProof: {
            kind: "launch-started",
            workerRunId: `run-${attempt}`,
            startedAtMs: on.now(),
          },
        },
      ),
    ).toMatchObject({ ok: true, state: "running" });
    expect(
      await on.hub().settleEffect(
        {
          ...runner,
          workId: WORK,
          attempt,
          authorityGeneration: 1,
          reservationId,
          invocationId,
          id: `exit-${id}`,
          nowMs: on.now(),
        },
        {
          resolution: "confirmed-applied",
          appliedProof: {
            kind: "launch-exited",
            workerRunId: `run-${attempt}`,
            exitedAtMs: on.now(),
            exitCode: 1,
            zeroLiveProcesses: true,
          },
        },
      ),
    ).toMatchObject({ ok: true, state: "settled" });
  }
  expect(
    await on.hub().recordWorkResult({
      hostId: runner.hostId,
      authorityGeneration: 1,
      nowMs: on.now(),
      id,
      result: {
        idempotencyKey: id,
        workId: WORK,
        attempt,
        leaseId,
        resultKind: "terminal",
        outcome: "failed",
        roundConflictGone: true,
        evidenceRevision,
        summary:
          "The base branch now merges into the pull request without conflicts",
        completedAtMs: on.now(),
      },
    }),
  ).toMatchObject(accepted);
}

test("older-base CONFLICTING starts conflict.resolve with comparedBaseSha; conflictGone frees try, remembers (H, B0) across base moves, and unblocks threads/CI", async () => {
  using f = recoveryFixture();
  using on = await setupPull(f, {
    baseTip: baseSha(1),
    comparedBase: baseSha(0),
    includePotentialMerge: false,
    mergeable: "CONFLICTING",
    checks: [checkNode("SUCCESS")],
    threads: [openThread("thread-1", 1)],
  });

  on.hostLooks(true);
  // Row 8: Older-base CONFLICTING offers conflict.resolve against tip B1, noting B0.
  expect(on.roundsToOffer()).toEqual([WORK]);
  expect(on.work()?.repair?.decision).toEqual({
    kind: "round",
    round: {
      task: "conflict.resolve",
      repo: REPO,
      prNumber: 7,
      branch: "change",
      headSha: HEAD,
      baseSha: baseSha(1),
      baseBranch: "main",
      comparedBaseSha: baseSha(0),
      points: [],
      checks: [],
    },
  });
  // Merge judgment: MERGE stays blocked / evidence.
  const workBefore = on.work();
  expect(workBefore?.pullJudgment?.reasons).toContain("evidence");
  expect(workBefore && readinessOf(workBefore, on.now())).not.toBe("ready");

  // Row 9: Host precheck reports roundConflictGone: true (0 launches, 0 pushes).
  await completeConflictGone(f, on, "gone-b0");
  // 0 conflict tries counted, and changedSince excludes conflictGone so review.respond is due immediately.
  expect(on.work()?.repair?.newest).toBeUndefined();
  expect(on.roundsToOffer()).toEqual([WORK]);
  expect(on.work()?.repair?.decision).toEqual({
    kind: "round",
    round: {
      task: "review.respond",
      repo: REPO,
      prNumber: 7,
      branch: "change",
      headSha: HEAD,
      baseSha: baseSha(1),
      baseBranch: "main",
      points: [{ id: "thread-1", revision: 1 }],
      checks: [],
    },
  });

  // Hub restart preserves (H, B0) cleared state.
  await on.reopen();
  expect(on.work()?.repair?.decision).toMatchObject({
    kind: "round",
    round: { task: "review.respond" },
  });

  // Row 10: No threads + no failed CI -> none, and 5 base moves while GitHub still cites B0 start 0 extra conflict rounds.
  const firstWaitEvidence = on.latestPullReadinessBody().roundWait;
  for (let step = 2; step <= 6; step += 1) {
    on.advance(MINUTE);
    await on.baseMove(`b-${step}`);
    await on.ingest({
      baseTip: baseSha(step),
      comparedBase: baseSha(0),
      includePotentialMerge: false,
      mergeable: "CONFLICTING",
      checks: [checkNode("SUCCESS")],
      threads: [],
    });
    expect(on.roundsToOffer()).toEqual([]);
    expect(on.work()?.repair?.decision).toEqual({ kind: "none" });
    expect(on.work()?.pullJudgment?.reasons).toContain("evidence");
  }
  expect(on.attemptCount()).toBe(1);
  // The read kept a wait, which stands only where no host looks first.
  expect(firstWaitEvidence).toMatchObject({
    reason: "evidence",
    withLook: null,
  });

  // Failed CI with conflictCleared -> ci.repair starts cleanly.
  on.advance(MINUTE);
  await on.ingest({
    baseTip: baseSha(6),
    comparedBase: baseSha(0),
    includePotentialMerge: false,
    mergeable: "CONFLICTING",
    checks: [checkNode("FAILURE")],
    threads: [],
  });
  expect(on.work()?.repair?.decision).toMatchObject({
    kind: "round",
    round: { task: "ci.repair" },
  });

  // Wait evidence: pending checks after conflictCleared keep stable evidence hash across base moves.
  on.advance(MINUTE);
  await on.ingest({
    baseTip: baseSha(7),
    comparedBase: baseSha(0),
    includePotentialMerge: false,
    mergeable: "CONFLICTING",
    checks: [checkNode("PENDING")],
    threads: [],
  });
  const waitAt7 = on.latestPullReadinessBody().roundWait;
  expect(waitAt7?.reason).toBe("checks");
  on.advance(MINUTE);
  await on.ingest({
    baseTip: baseSha(8),
    comparedBase: baseSha(0),
    includePotentialMerge: false,
    mergeable: "CONFLICTING",
    checks: [checkNode("PENDING")],
    threads: [],
  });
  const waitAt8 = on.latestPullReadinessBody().roundWait;
  expect(waitAt8?.since).toBe(waitAt7?.since);
  expect(waitAt8?.evidence).toBe(waitAt7?.evidence);

  // Comparison key: A NEW comparedBase (B2 != B0, still behind tip B8) asks again!
  on.advance(MINUTE);
  await on.ingest({
    baseTip: baseSha(8),
    comparedBase: baseSha(2),
    includePotentialMerge: false,
    mergeable: "CONFLICTING",
    checks: [checkNode("SUCCESS")],
    threads: [],
  });
  expect(on.roundsToOffer()).toEqual([WORK]);
  expect(on.work()?.repair?.decision).toMatchObject({
    kind: "round",
    round: {
      task: "conflict.resolve",
      headSha: HEAD,
      baseSha: baseSha(8),
      comparedBaseSha: baseSha(2),
    },
  });
  await completeConflictGone(f, on, "gone-b2");
  expect(on.work()?.repair?.decision).toEqual({ kind: "none" });

  // A 3rd distinct comparedBase (B4) and 4th (B5) still spend 0 tries (never trip FREE_UNSTARTED_ROUNDS=3 or no-progress).
  for (const b of [4, 5]) {
    on.advance(MINUTE);
    await on.ingest({
      baseTip: baseSha(8),
      comparedBase: baseSha(b),
      includePotentialMerge: false,
      mergeable: "CONFLICTING",
      checks: [checkNode("SUCCESS")],
      threads: [],
    });
    expect(on.roundsToOffer()).toEqual([WORK]);
    await completeConflictGone(f, on, `gone-b${b}`);
    expect(on.work()?.repair?.newest).toBeUndefined();
    expect(on.work()?.repair?.decision).toEqual({ kind: "none" });
  }

  // Comparison key: A NEW head H' asks again even for the same comparedBase B5.
  on.advance(MINUTE);
  await on.ingest({
    head: OTHER_HEAD,
    baseTip: baseSha(8),
    comparedBase: baseSha(5),
    includePotentialMerge: false,
    mergeable: "CONFLICTING",
    checks: [checkNode("SUCCESS")],
    threads: [],
  });
  expect(on.roundsToOffer()).toEqual([WORK]);
  expect(on.work()?.repair?.decision).toMatchObject({
    kind: "round",
    round: {
      task: "conflict.resolve",
      headSha: OTHER_HEAD,
      baseSha: baseSha(8),
      comparedBaseSha: baseSha(5),
    },
  });
});

test("Rows 4 & 5: tip CONFLICTING + conflictGone unblocks threads, or waits 1h and reaches a person with that reason when nothing else to do", async () => {
  using f = recoveryFixture();
  using on = await setupPull(f, {
    baseTip: BASE_1,
    comparedBase: BASE_1,
    includePotentialMerge: false,
    mergeable: "CONFLICTING",
    checks: [checkNode("SUCCESS")],
    threads: [openThread("thread-1", 1)],
  });

  // Tip CONFLICTING offers conflict.resolve WITHOUT comparedBaseSha.
  expect(on.work()?.repair?.decision).toEqual({
    kind: "round",
    round: {
      task: "conflict.resolve",
      repo: REPO,
      prNumber: 7,
      branch: "change",
      headSha: HEAD,
      baseSha: BASE_1,
      baseBranch: "main",
      points: [],
      checks: [],
    },
  });

  // Row 4: conflictGone with open threads immediately queues review.respond with 0 conflict tries.
  await completeConflictGone(f, on, "tip-gone");
  expect(on.work()?.repair?.newest).toBeUndefined();
  expect(on.work()?.repair?.decision).toMatchObject({
    kind: "round",
    round: {
      task: "review.respond",
      points: [{ id: "thread-1", revision: 1 }],
    },
  });

  // Row 5: With no threads and passing checks, it is NOT silent: conflict-gone standing wait -> 1h person handoff.
  on.advance(MINUTE);
  await on.ingest({
    baseTip: BASE_1,
    comparedBase: BASE_1,
    includePotentialMerge: false,
    mergeable: "CONFLICTING",
    checks: [checkNode("SUCCESS")],
    threads: [],
  });
  const waitStart = on.now();
  expect(on.roundsToOffer()).toEqual([]);
  expect(on.work()?.repair?.decision).toEqual({
    kind: "wait",
    reason: "conflict-gone",
  });

  // Just before 1 hour: still waiting (read speaks across the 1-hour mark).
  on.advance(59 * MINUTE);
  await on.ingest({
    baseTip: BASE_1,
    comparedBase: BASE_1,
    includePotentialMerge: false,
    mergeable: "CONFLICTING",
    checks: [checkNode("SUCCESS")],
    threads: [],
  });
  expect(on.work()?.repair?.decision).toEqual({
    kind: "wait",
    reason: "conflict-gone",
  });

  // At 1 hour: reaches a person with waitingFor: "conflict-gone".
  on.advance(MINUTE);
  expect(on.work()?.repair?.decision).toMatchObject({
    kind: "person",
    reason: "wait-expired",
    waitingFor: "conflict-gone",
    deadlineAtMs: waitStart + HOUR,
  });
  const inbox = createInboxItems({
    storage: on.hub(),
    repositories: [{ repositoryId: "repository", repoId: REPO }],
  }).items(
    {
      repositories: [REPO],
      visibleHostIds: [runner.hostId],
      fleetScope: "all",
    } as unknown as ViewerAccess,
    ["repository"],
    on.now(),
  ).items;
  expect(inbox).toHaveLength(1);
  expect(inbox[0]?.summary).toContain("found none");

  // Base moves to B2: wait and card clear, fresh conflict round starts.
  on.advance(MINUTE);
  await on.ingest({
    baseTip: baseSha(2),
    comparedBase: baseSha(2),
    includePotentialMerge: false,
    mergeable: "CONFLICTING",
    checks: [checkNode("SUCCESS")],
    threads: [],
  });
  expect(on.work()?.repair?.decision).toMatchObject({
    kind: "round",
    round: { task: "conflict.resolve", baseSha: baseSha(2) },
  });
});

test("Rows 6 & 7: mixed-version gating withholds older-base conflict from hosts without conflictPrecheck, leaves tip conflict without preference", async () => {
  using f = recoveryFixture();
  using on = await setupPull(f, {
    baseTip: BASE_1,
    comparedBase: BASE_0,
    includePotentialMerge: false,
    mergeable: "CONFLICTING",
    checks: [checkNode("SUCCESS")],
    threads: [],
  });
  const hub = on.hub();

  // Before any feed poll after Hub restart, older-base conflict waits with grant-unavailable (not flashing hosts-outdated).
  expect(hub.roundNeedsPrecheck(WORK)).toBe(true);
  const beforePoll = hostChoice(hub, on.now()).pick(
    REPO,
    undefined,
    WORK,
    true,
    "repair",
    undefined,
    undefined,
    undefined,
    true,
  );
  expect(beforePoll).toEqual({ why: "grant-unavailable" });

  // Row 7: Host polls WITHOUT conflictPrecheck (42-44 host) -> hosts-outdated.
  hub.feedAsked(runner.hostId, true, false, runner.grantRevision, false, false);
  const outdated = hostChoice(hub, on.now()).pick(
    REPO,
    undefined,
    WORK,
    true,
    "repair",
    undefined,
    undefined,
    undefined,
    true,
  );
  expect(outdated).toEqual({ why: "hosts-outdated" });

  // Even if an older-base conflict offer already exists in storage, openOffers without conflictPrecheck withholds it ("waits").
  expect(await on.offer()).toMatchObject(accepted);
  const withheld = hub.openOffers({
    ...runner,
    after: 0,
    limit: 20,
    deferred: [],
    takesOver: true,
    conflictPrecheck: false,
  });
  expect(withheld.ready).toEqual([]);
  expect(withheld.deferred.length).toBeGreaterThan(0);

  // Once the host advertises conflictPrecheck: true, both hostChoice and openOffers serve it.
  hub.feedAsked(runner.hostId, true, false, runner.grantRevision, false, true);
  const chosen = hostChoice(hub, on.now()).pick(
    REPO,
    undefined,
    WORK,
    true,
    "repair",
    undefined,
    undefined,
    undefined,
    true,
  );
  expect(chosen.host?.hostId).toBe(runner.hostId);
  const delivered = hub.openOffers({
    ...runner,
    after: 0,
    limit: 20,
    deferred: [],
    takesOver: true,
    conflictPrecheck: true,
  });
  expect(delivered.ready.map((o) => o.workId)).toEqual([WORK]);

  // Tip conflict on mixed fleet: Tip CONFLICTING has NO preference for conflictPrecheck on a mixed fleet.
  const expiresAtMs = on.now() + 1_000 * MINUTE;
  ownerEnrollment(
    f.db,
    { ...grant, subject: SECOND_HOST.hostId, expiresAtMs },
    REPO,
  );
  expect(
    await hub.recordDirectoryGrant({
      ...grant,
      subject: SECOND_HOST.hostId,
      expiresAtMs,
    }),
  ).toEqual(accepted);
  expect(
    await hub.applyDirectoryGrant({
      subject: SECOND_HOST.hostId,
      revision: grant.revision,
      destination: "work",
    }),
  ).toEqual(accepted);
  on.advance(MINUTE);
  await on.ingest({
    baseTip: BASE_1,
    comparedBase: BASE_1,
    includePotentialMerge: false,
    mergeable: "CONFLICTING",
    checks: [checkNode("SUCCESS")],
    threads: [],
  });
  expect(hub.roundNeedsPrecheck(WORK)).toBe(false);
  hub.feedAsked(runner.hostId, true, false, runner.grantRevision, false, true);
  hub.feedAsked(
    SECOND_HOST.hostId,
    true,
    false,
    SECOND_HOST.grantRevision,
    false,
    false,
  );
  // Preferring the older host (without conflictPrecheck) for a tip conflict chooses it as on main.
  const tipChoice = hostChoice(hub, on.now()).pick(
    REPO,
    SECOND_HOST.hostId,
    WORK,
    true,
    "repair",
    undefined,
    undefined,
    undefined,
    false,
  );
  expect(tipChoice.host?.hostId).toBe(SECOND_HOST.hostId);
});

test("anti-bypass: a launched attempt reporting roundConflictGone counts as a try and does not clear the conflict", async () => {
  using f = recoveryFixture();
  using on = await setupPull(f, {
    baseTip: BASE_1,
    comparedBase: BASE_0,
    includePotentialMerge: false,
    mergeable: "CONFLICTING",
    checks: [checkNode("SUCCESS")],
    threads: [openThread("thread-1", 1)],
  });

  on.hostLooks(true);
  await completeConflictGone(f, on, "forged-after-launch", { launched: true });
  expect(on.work()?.repair?.newest).toEqual({
    task: "conflict.resolve",
    number: 1,
  });
  // Next read still sees the conflict as uncleared (not review.respond).
  on.advance(MINUTE);
  await on.ingest({
    baseTip: BASE_1,
    comparedBase: BASE_0,
    includePotentialMerge: false,
    mergeable: "CONFLICTING",
    checks: [checkNode("SUCCESS")],
    threads: [openThread("thread-1", 1)],
  });
  expect(on.work()?.repair?.decision).toMatchObject({
    kind: "round",
    round: { task: "conflict.resolve", comparedBaseSha: BASE_0 },
  });
});

test("roundConflictGone preserves a standing one-more-round request", async () => {
  using f = recoveryFixture();
  using on = await setupPull(
    f,
    {
      baseTip: baseSha(1),
      comparedBase: baseSha(1),
      includePotentialMerge: false,
      mergeable: "CONFLICTING",
      checks: [checkNode("SUCCESS")],
      threads: [openThread("thread-1", 1)],
    },
    CHECK_POLICY,
  );
  on.hostLooks(true);
  // Burn 2 idle rounds on the same (H, B1) so the PR hits no-progress.
  for (let i = 1; i <= 2; i += 1) {
    expect(await on.offer()).toMatchObject(accepted);
    expect(await on.claim()).toMatchObject(accepted);
    const order = f.db
      .query<{ evidence: number }, [string]>(
        "SELECT evidence_rev AS evidence FROM work_order WHERE work_id=?",
      )
      .get(WORK);
    assert(order, "expected work order");
    expect(
      await on.hub().recordWorkResult({
        hostId: runner.hostId,
        authorityGeneration: 1,
        nowMs: on.now(),
        id: `idle-${i}`,
        result: {
          idempotencyKey: `idle-${i}`,
          workId: WORK,
          attempt: i,
          leaseId: `round-lease-${i}`,
          resultKind: "terminal",
          outcome: "completed",
          evidenceRevision: Number(order.evidence),
          completedAtMs: on.now(),
        },
      }),
    ).toMatchObject(accepted);
    on.advance(MINUTE);
    await on.ingest({
      baseTip: baseSha(1),
      comparedBase: baseSha(1),
      includePotentialMerge: false,
      mergeable: "CONFLICTING",
      checks: [checkNode("SUCCESS")],
      threads: [openThread("thread-1", 1)],
    });
  }
  const stopped = on.work()?.repair;
  expect(stopped?.decision).toEqual({ kind: "person", reason: "no-progress" });
  assert(stopped?.oneMoreRound, "expected oneMoreRound token");

  // Person asks for one more round.
  const askedId = oneMoreRoundId(WORK, HEAD, 2);
  expect(stopped.oneMoreRound).toBe(askedId);
  expect(
    await on.hub().decideViewerWork("ask-one-more", (rows) => ({
      value: rows.record({
        action: "retry",
        principalId: "owner",
        principalKind: "human",
        key: "one-more-1",
        payloadDigest: "digest-1",
        requestId: "one-more-1",
        requestRevision: 1,
        workId: WORK,
        repoId: REPO,
        attempt: 2,
        arguments: { expectedInboxId: askedId },
        reason: null,
        outcome: {},
      }),
      keep: true,
    })),
  ).toEqual({ ok: true, value: undefined });

  // Fresh read shows older-base CONFLICTING (B0, tip B2) + open thread.
  on.advance(MINUTE);
  await on.ingest({
    baseTip: baseSha(2),
    comparedBase: baseSha(0),
    includePotentialMerge: false,
    mergeable: "CONFLICTING",
    checks: [checkNode("SUCCESS")],
    threads: [openThread("thread-1", 1)],
  });
  expect(on.work()?.repair?.decision).toMatchObject({
    kind: "round",
    round: { task: "conflict.resolve", comparedBaseSha: baseSha(0) },
  });

  // Precheck returns roundConflictGone -> must preserve the one-more-round request so review.respond runs!
  await completeConflictGone(f, on, "gone-under-onemore");
  expect(on.work()?.repair?.decision).toMatchObject({
    kind: "round",
    round: { task: "review.respond" },
  });
});

const OLDER = {
  baseTip: BASE_1,
  comparedBase: BASE_0,
  includePotentialMerge: false,
  mergeable: "CONFLICTING",
  checks: [checkNode("SUCCESS")],
  threads: [],
} as const;

/** Read the pull once a minute, as the Hub does. */
async function readFor(
  on: Awaited<ReturnType<typeof setupPull>>,
  minutes: number,
  read: Parameters<typeof on.ingest>[0] = OLDER,
) {
  for (let minute = 0; minute < minutes; minute += 1) {
    on.advance(MINUTE);
    await on.ingest(read);
  }
}

test("without a present host that looks first, an older-base conflict waits as before: its place ends after the hour and a person hears of it", async () => {
  using f = recoveryFixture();
  using on = await setupPull(f, OLDER);
  const places = () =>
    on
      .hub()
      .pullsHoldingPlaces("forge", "repository")
      .map(({ place }) => place);
  const startedAtMs = on.now();
  on.hostLooks(false);
  expect(on.work()?.repair).toMatchObject({
    decision: { kind: "wait", reason: "evidence" },
    place: "read",
  });
  await readFor(on, 59);
  expect(on.work()?.repair?.place).toBe("read");
  expect(places()).toEqual(["read"]);

  // GitHub's own UNKNOWN between two such answers starts no new hour.
  await readFor(on, 1, { ...OLDER, mergeable: "UNKNOWN" });
  await readFor(on, 1);
  const stopped = on.work()?.repair;
  expect(stopped?.decision).toEqual({
    kind: "person",
    reason: "wait-expired",
    waitingFor: "evidence",
    deadlineAtMs: startedAtMs + HOUR,
  });
  expect(stopped?.place).toBeUndefined();
  expect(places()).toEqual([]);

  // The person can ask for one more round, although no host here looks first.
  assert(stopped?.oneMoreRound, "expected a round to ask for");
  const expectedInboxId = stopped.oneMoreRound;
  expect(
    await on.hub().decideViewerWork("ask-unlooked", (rows) => {
      const refused = rows.record({
        action: "retry",
        principalId: "owner",
        principalKind: "human",
        key: "one-more-unlooked",
        payloadDigest: "digest-unlooked",
        requestId: "one-more-unlooked",
        requestRevision: 1,
        workId: WORK,
        repoId: REPO,
        attempt: 0,
        arguments: { expectedInboxId },
        reason: null,
        outcome: {},
      });
      return { value: refused, keep: refused === undefined };
    }),
  ).toEqual({ ok: true, value: undefined });
  expect(on.work()?.repair?.decision).toEqual({
    kind: "wait",
    reason: "evidence",
  });

  // An updated host brings the round and its place back.
  on.hostLooks(true);
  expect(on.work()?.repair).toMatchObject({
    decision: {
      kind: "round",
      round: { task: "conflict.resolve", comparedBaseSha: BASE_0 },
    },
    place: "round",
  });
  expect(places()).toEqual(["round"]);
});

test("where a host looks first, the time an older-base conflict stood counts for no later wait", async () => {
  using f = recoveryFixture();
  using on = await setupPull(f, OLDER);
  on.hostLooks(true);
  await readFor(on, 90);
  expect(on.work()?.repair?.decision.kind).toBe("round");
  const unknown = { ...OLDER, mergeable: "UNKNOWN" } as const;
  await readFor(on, 1, unknown);
  const unknownSinceMs = on.now();
  expect(on.work()?.repair?.decision).toEqual({
    kind: "wait",
    reason: "evidence",
  });
  await readFor(on, 61, unknown);
  expect(on.work()?.repair?.decision).toMatchObject({
    kind: "person",
    waitingFor: "evidence",
    deadlineAtMs: unknownSinceMs + HOUR,
  });
});

test("a host that begins or stops to look wakes the waiting offers and the open pages", async () => {
  using f = recoveryFixture();
  using on = await setupPull(f, OLDER);
  on.hostLooks(false);
  let woken = 0;
  const stop = on.hub().onRepairHostChange(() => {
    woken += 1;
  });
  const announced = on.hub().hostsAnnounced();
  on.hostLooks(false);
  expect([woken, on.hub().hostsAnnounced() - announced]).toEqual([0, 0]);
  on.advance(1);
  on.hostLooks(true);
  expect([woken, on.hub().hostsAnnounced() - announced]).toEqual([1, 1]);
  expect([...on.hub().repairHostsChanged(on.now(), on.now())]).toEqual([
    runner.hostId,
  ]);
  on.hostLooks(false);
  expect([woken, on.hub().hostsAnnounced() - announced]).toEqual([2, 2]);
  stop();
});

test("after a restart the only host counts for an older-base conflict once it asked for its feed", async () => {
  using f = recoveryFixture();
  using on = await setupPull(f, OLDER);
  const choose = (conflictPrecheck: boolean) =>
    hostChoice(on.hub(), on.now()).pick(
      REPO,
      undefined,
      WORK,
      false,
      "repair",
      undefined,
      undefined,
      undefined,
      conflictPrecheck,
    );
  expect(choose(true)).toEqual({ why: "grant-unavailable" });
  expect(choose(false).host?.hostId).toBe(runner.hostId);
});

test("a review round that claims a conflict gone counts as any failed round", async () => {
  using f = recoveryFixture();
  const review = {
    ...OLDER,
    mergeable: "MERGEABLE",
    includePotentialMerge: true,
    threads: [openThread("thread-1", 1)],
  } as const;
  using on = await setupPull(f, review);
  on.hostLooks(true);
  for (const number of [1, 2]) {
    expect(on.work()?.repair?.decision).toMatchObject({
      round: { task: "review.respond" },
    });
    await completeConflictGone(f, on, `false-claim-${number}`);
    // What was read before the round says nothing about after it.
    expect(on.work()?.repair).toMatchObject({
      decision: { kind: "wait", reason: "evidence" },
      newest: { task: "review.respond", number },
    });
    await readFor(on, 1, review);
  }
  expect(on.work()?.repair?.decision).toEqual({
    kind: "person",
    reason: "no-progress",
  });
  // Nor does the claim clear a conflict with the same base commit.
  await readFor(on, 1, { ...OLDER, comparedBase: BASE_1 });
  expect(on.hub().roundNeedsPrecheck(WORK)).toBe(false);
  expect(on.work()?.repair?.decision).not.toMatchObject({
    reason: "conflict-gone",
  });
});
