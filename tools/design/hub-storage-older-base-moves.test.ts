// Scope: part 1a of #5486 — ten base moves and back to tip give no second round,
// spend no try, and preserve wait evidence across tip and older bases (SQLite & PG 18).
import { expect, test } from "bun:test";
import { accepted } from "./hub-storage-fixture.ts";
import { recoveryFixture, runner } from "./hub-storage-recovery-fixture.ts";
import {
  baseSha,
  checkNode,
  MINUTE,
  openThread,
  REVIEWER_POLICY,
  setupPull,
  WORK,
} from "./hub-storage-older-base-fixture.ts";

test("base moving ten times and back to tip gives no second round, spends no try, and never resets wait evidence", async () => {
  // Part A: After one ci.repair round completes declaring the check unrelated on
  // head H, moving the base ten times (older base -> intermediate -> tip) starts
  // no second round and spends no try.
  {
    using f = recoveryFixture();
    using on = await setupPull(f, {
      baseTip: baseSha(1),
      comparedBase: baseSha(0),
      mergeable: "MERGEABLE",
      checks: [checkNode("FAILURE")],
    });
    expect(on.roundsToOffer()).toEqual([WORK]);
    expect(await on.offer()).toMatchObject(accepted);
    expect(await on.claim()).toMatchObject(accepted);
    expect(
      await on.hub().recordWorkResult({
        hostId: runner.hostId,
        authorityGeneration: 1,
        nowMs: on.now(),
        id: "unrelated-proposal",
        result: {
          idempotencyKey: "unrelated-proposal",
          workId: WORK,
          attempt: 1,
          leaseId: "round-lease-1",
          resultKind: "proposal",
          outcome: "proposed",
          evidenceRevision: 1,
          unrelatedChecks: ["gates"],
          completedAtMs: on.now(),
        },
      }),
    ).toMatchObject(accepted);
    expect(
      await on.hub().recordWorkResult({
        hostId: runner.hostId,
        authorityGeneration: 1,
        nowMs: on.now(),
        id: "unrelated-terminal",
        result: {
          idempotencyKey: "unrelated-terminal",
          workId: WORK,
          attempt: 1,
          leaseId: "round-lease-1",
          resultKind: "terminal",
          outcome: "completed",
          evidenceRevision: 1,
          completedAtMs: on.now(),
        },
      }),
    ).toMatchObject(accepted);
    expect(on.attemptCount()).toBe(1);

    for (let step = 2; step <= 11; step++) {
      on.advance(MINUTE);
      const tip = baseSha(step);
      await on.baseMove(`move-${step}`);
      // Moves 2..6 compare against base 0, 7..10 against intermediate base 4,
      // and move 11 catches up to the current tip.
      const comparedBase =
        step <= 6 ? baseSha(0) : step <= 10 ? baseSha(4) : tip;
      await on.ingest({
        baseTip: tip,
        comparedBase,
        mergeable: "MERGEABLE",
        checks: [checkNode("FAILURE")],
      });
      expect(on.roundsToOffer()).toEqual([]);
      expect(on.work()?.repair?.decision).toEqual({
        kind: "wait",
        reason: "unrelated-check",
      });
      expect(await on.offer()).toEqual({ ok: false, code: "stale-evidence" });
    }
    expect(on.attemptCount()).toBe(1);
  }

  // Part B: Same check for open threads answered by round 1 (no new commit),
  // across 10 base moves and back to tip.
  {
    using f = recoveryFixture();
    using on = await setupPull(f, {
      baseTip: baseSha(1),
      comparedBase: baseSha(0),
      mergeable: "MERGEABLE",
      threads: [openThread("thread-1", 1)],
    });
    expect(await on.offer()).toMatchObject(accepted);
    expect(await on.claim()).toMatchObject(accepted);
    // Record a confirmed reply to thread-1 revision 1 so answeredPoints covers
    // it even while the thread stays open on GitHub.
    f.db.run(
      "INSERT INTO effect(p,reservation,invocation,work_id,attempt_no,effect_kind,target_body,digest,expires_ms,consumed_ms,status,evidence) " +
        "VALUES ('work',?,?,?,?,?,?,?,?,?,'confirmed-applied','{}')",
      [
        "1".repeat(32),
        "2".repeat(32),
        WORK,
        1,
        "forge.write",
        JSON.stringify({
          action: "reply-thread",
          threadId: "thread-1",
          threadRevision: 1,
        }),
        "reply-digest",
        on.now() + MINUTE,
        on.now(),
      ],
    );
    expect(
      await on.hub().recordWorkResult({
        hostId: runner.hostId,
        authorityGeneration: 1,
        nowMs: on.now(),
        id: "review-terminal",
        result: {
          idempotencyKey: "review-terminal",
          workId: WORK,
          attempt: 1,
          leaseId: "round-lease-1",
          resultKind: "terminal",
          outcome: "completed",
          evidenceRevision: 1,
          completedAtMs: on.now(),
        },
      }),
    ).toMatchObject(accepted);
    for (let step = 2; step <= 11; step++) {
      on.advance(MINUTE);
      const tip = baseSha(step);
      await on.baseMove(`rev-${step}`);
      const comparedBase = step === 11 ? tip : baseSha(0);
      // Thread stays unresolved on GitHub at revision 1 (already answered by
      // round 1), head unchanged.
      await on.ingest({
        baseTip: tip,
        comparedBase,
        mergeable: "MERGEABLE",
        threads: [openThread("thread-1", 1)],
      });
      expect(on.roundsToOffer()).toEqual([]);
      expect(on.work()?.repair?.decision).toEqual({ kind: "none" });
    }
    expect(on.attemptCount()).toBe(1);
  }

  // Part C: Wait evidence uses ONE mergeable value and NEVER the
  // base commit. Across tip -> 10 base moves (different older bases) -> tip,
  // the wait keeps its exact evidence digest and start time and expires at 61m.
  {
    using f = recoveryFixture();
    using on = await setupPull(f, {
      baseTip: baseSha(0),
      comparedBase: baseSha(0),
      mergeable: "MERGEABLE",
      checks: [checkNode("PENDING")],
      threads: [openThread()],
    });
    const firstWait = on.latestPullReadinessBody().roundWait;
    expect(firstWait).toMatchObject({ reason: "checks", since: on.now() });
    const expectedEvidence = firstWait?.evidence;

    for (let minute = 1; minute <= 59; minute++) {
      on.advance(MINUTE);
      const step = Math.min(minute, 10);
      const tip = baseSha(step);
      if (minute <= 10) await on.baseMove(`wait-${step}`);
      // Minutes 1..5: older base 0; 6..9: intermediate older base 3;
      // 10..59: back to tip base 10.
      const comparedBase =
        minute <= 5 ? baseSha(0) : minute <= 9 ? baseSha(3) : tip;
      await on.ingest({
        baseTip: tip,
        comparedBase,
        mergeable: "MERGEABLE",
        checks: [checkNode("PENDING")],
        threads: [openThread()],
      });
      const currentWait = on.latestPullReadinessBody().roundWait;
      expect(currentWait?.evidence).toBe(expectedEvidence);
      expect(currentWait?.since).toBe(firstWait?.since);
      expect(on.roundsToOffer()).toEqual([]);
    }

    on.advance(MINUTE);
    expect(on.work()?.repair?.decision).toMatchObject({
      kind: "person",
      reason: "wait-expired",
      waitingFor: "checks",
      deadlineAtMs: (firstWait?.since ?? 0) + 60 * MINUTE,
    });
    expect(on.attemptCount()).toBe(0);
  }

  // Part D: Reviewer wait also keeps identical evidence and start
  // time across tip -> older base -> intermediate older base -> tip.
  {
    using f = recoveryFixture();
    using on = await setupPull(
      f,
      {
        baseTip: baseSha(0),
        comparedBase: baseSha(0),
        mergeable: "MERGEABLE",
        checks: [checkNode("SUCCESS")],
        threads: [],
      },
      REVIEWER_POLICY,
    );
    const firstWait = on.latestPullReadinessBody().roundWait;
    expect(firstWait).toMatchObject({ reason: "reviewer", since: on.now() });
    for (const [step, compared] of [
      [1, baseSha(0)],
      [2, baseSha(0)],
      [3, baseSha(1)],
      [4, baseSha(4)],
    ] as const) {
      on.advance(MINUTE);
      await on.baseMove(`rev-wait-${step}`);
      await on.ingest(
        {
          baseTip: baseSha(step),
          comparedBase: compared,
          mergeable: "MERGEABLE",
          checks: [checkNode("SUCCESS")],
          threads: [],
        },
        REVIEWER_POLICY,
      );
      const current = on.latestPullReadinessBody().roundWait;
      expect(current?.reason).toBe("reviewer");
      expect(current?.evidence).toBe(firstWait?.evidence);
      expect(current?.since).toBe(firstWait?.since);
    }
  }
});
