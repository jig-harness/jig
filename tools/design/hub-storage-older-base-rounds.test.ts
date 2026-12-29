// Scope: part 1a of #5486 — intake, modifiers, negative guards, stored readings
// without earlierComparison, and merge refusal on an older base (SQLite & PG 18).
import { expect, test } from "bun:test";
import { mergeReadFingerprint } from "@jig/protocol/merge-readiness";
import { readinessOf } from "../../packages/hub/src/adapters/viewer/merge-facts.ts";
import type { PullReadinessFacts } from "../../packages/hub/src/core/pull-readiness.ts";
import { roundReadiness } from "../../packages/hub/src/drives/round.ts";
import { PullRead } from "../../packages/hub/src/intake/github-pull-pages.ts";
import {
  againstBaseTip,
  readReadiness,
} from "../../packages/hub/src/intake/github-readiness.ts";
import { accepted } from "./hub-storage-fixture.ts";
import { pull } from "./hub-storage-read-fixture.ts";
import { recoveryFixture, runner } from "./hub-storage-recovery-fixture.ts";
import {
  BASE_0,
  BASE_1,
  CHECK_POLICY,
  checkNode,
  HEAD,
  MINUTE,
  OTHER_HEAD,
  openThread,
  policyBlob,
  type RawPullOptions,
  REVIEWER_POLICY,
  REPO,
  rawPull,
  setupPull,
  WORK,
} from "./hub-storage-older-base-fixture.ts";

test("intake records earlierComparison only for open same-head other-base MERGEABLE/CONFLICTING", () => {
  const olderMerge = rawPull({
    baseTip: BASE_1,
    comparedBase: BASE_0,
    mergeable: "MERGEABLE",
  });
  const shown = againstBaseTip(olderMerge);
  expect(shown.mergeable).toBe("UNKNOWN");
  expect(shown.mergeStateStatus).toBe("UNKNOWN");
  expect(shown.baseRefOid).toBe(BASE_1);
  // Spread copy (as PullRead.#combined does) keeps the internal symbol without
  // adding any enumerable string key or altering mergeReadFingerprint.
  expect(Object.keys(shown).sort()).toEqual(Object.keys(olderMerge).sort());
  const combined = { ...shown };
  expect(readReadiness(combined, policyBlob(CHECK_POLICY))).toMatchObject({
    mergeable: "UNKNOWN",
    mergeState: "UNKNOWN",
    earlierComparison: { mergeable: "MERGEABLE", baseRefOid: BASE_0 },
  });
  expect(mergeReadFingerprint(combined)).toBe(
    mergeReadFingerprint({
      ...olderMerge,
      baseRefOid: BASE_1,
      mergeable: "UNKNOWN",
      mergeStateStatus: "UNKNOWN",
    }),
  );

  // Without potentialMergeCommit, baseRefOid carries the older base commit.
  const withoutPotential = againstBaseTip(
    rawPull({
      baseTip: BASE_1,
      comparedBase: BASE_0,
      includePotentialMerge: false,
      mergeable: "MERGEABLE",
    }),
  );
  expect(
    readReadiness(withoutPotential, policyBlob(CHECK_POLICY)).earlierComparison,
  ).toEqual({ mergeable: "MERGEABLE", baseRefOid: BASE_0 });

  // Older-base CONFLICTING records earlierComparison and routes to conflict with comparedBaseSha.
  const olderConflict = readReadiness(
    againstBaseTip(
      rawPull({
        baseTip: BASE_1,
        comparedBase: BASE_0,
        includePotentialMerge: false,
        mergeable: "CONFLICTING",
      }),
    ),
    policyBlob(CHECK_POLICY),
  );
  expect(olderConflict.mergeable).toBe("UNKNOWN");
  expect(olderConflict.earlierComparison).toEqual({
    mergeable: "CONFLICTING",
    baseRefOid: BASE_0,
  });
  expect(roundReadiness({ ...olderConflict, points: [] }, false)).toEqual({
    kind: "conflict",
    comparedBaseSha: BASE_0,
  });

  // Cases that MUST NEVER set earlierComparison.
  const forbidden: readonly [string, RawPullOptions][] = [
    ["tip comparison", { baseTip: BASE_1, comparedBase: BASE_1 }],
    ["older head in potentialMergeCommit", { comparedHead: OTHER_HEAD }],
    [
      "tip base with older head",
      { baseTip: BASE_1, comparedBase: BASE_1, comparedHead: OTHER_HEAD },
    ],
    [
      "single-parent potentialMergeCommit",
      { potentialParents: [{ oid: BASE_0 }] },
    ],
    ["empty potentialMergeCommit parents", { potentialParents: [] }],
    ["mismatched headRef tip", { headTip: OTHER_HEAD }],
    ["GitHub own UNKNOWN", { mergeable: "UNKNOWN" }],
    ["missing mergeable (null)", { mergeable: null }],
    ["missing baseRef tip", { baseTip: null }],
    [
      "missing baseRefOid without potentialMergeCommit",
      { includePotentialMerge: false, comparedBase: null },
    ],
    [
      "invalid baseRefOid",
      { includePotentialMerge: false, comparedBase: "not-a-sha" },
    ],
    ["missing headRefOid", { head: null }],
    ["closed pull", { state: "CLOSED" }],
    ["merged pull", { state: "MERGED" }],
  ];
  // Full PullRead pipeline preserves earlierComparison across pagination and
  // rejects a page whose earlierComparison changes as source-moved.
  const paged = new PullRead(true);
  const pageFound = (item: ReturnType<typeof rawPull>) => ({
    item,
    repo: REPO,
    partial: false,
    managedBase: "main",
    policy: policyBlob(CHECK_POLICY),
  });
  expect(
    paged.take(pageFound(olderMerge), paged.firstRequest()),
  ).toBeUndefined();
  expect(
    paged.take(
      pageFound(
        rawPull({
          baseTip: BASE_1,
          comparedBase: BASE_0,
          includePotentialMerge: false,
          mergeable: "CONFLICTING",
        }),
      ),
      paged.firstRequest(),
    ),
  ).toBe("source-moved");
  const finished = paged.finish(
    {
      forgeId: "forge",
      repository: { repositoryId: "repository" },
      pages: { startedAtMs: 1_000 },
    },
    pageFound(olderMerge),
  );
  expect(finished).toMatchObject({
    ok: true,
    value: {
      kind: "found",
      pullReadiness: {
        mergeable: "UNKNOWN",
        earlierComparison: { mergeable: "MERGEABLE", baseRefOid: BASE_0 },
      },
    },
  });

  for (const [label, opts] of forbidden) {
    const read = readReadiness(
      againstBaseTip(rawPull(opts)),
      policyBlob(CHECK_POLICY),
    );
    expect(read.earlierComparison, label).toBeUndefined();
  }
});

test("open threads and failed checks each get their repair round on an older base, also after 10+ minutes", async () => {
  // 1. Open threads -> review.respond (and still works after an earlier attempt + >10 min unansweredReadiness)
  {
    using f = recoveryFixture();
    using on = await setupPull(f, {
      baseTip: BASE_1,
      comparedBase: BASE_0,
      mergeable: "MERGEABLE",
      threads: [openThread("thread-1", 1)],
    });
    expect(on.roundsToOffer()).toEqual([WORK]);
    expect(on.work()?.repair?.decision).toMatchObject({
      kind: "round",
      round: {
        task: "review.respond",
        headSha: HEAD,
        baseSha: BASE_1,
        points: [{ id: "thread-1", revision: 1 }],
      },
    });
    expect(await on.offer()).toMatchObject(accepted);
    expect(await on.claim()).toMatchObject(accepted);
    // Complete attempt 1 leaving head unchanged.
    expect(
      await on.hub().recordWorkResult({
        hostId: runner.hostId,
        authorityGeneration: 1,
        nowMs: on.now(),
        id: "result-1",
        result: {
          idempotencyKey: "result-1",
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

    // Advance past the 10-minute READINESS_UNANSWERED_MS mark so pullJudgment
    // reports unansweredSinceMs (no checkedAtMs) while fresh older-base reads
    // continue.
    on.advance(12 * MINUTE);
    await on.ingest({
      baseTip: BASE_1,
      comparedBase: BASE_0,
      mergeable: "MERGEABLE",
      threads: [openThread("thread-1", 1), openThread("thread-2", 1)],
    });
    const work = on.work();
    expect(work?.pullJudgment?.unansweredSinceMs).toBeDefined();
    expect(on.roundsToOffer()).toEqual([WORK]);
    expect(work?.repair?.decision).toMatchObject({
      kind: "round",
      round: { task: "review.respond", headSha: HEAD, baseSha: BASE_1 },
    });
  }

  // 2. Failed checks -> ci.repair
  {
    using f = recoveryFixture();
    using on = await setupPull(f, {
      baseTip: BASE_1,
      comparedBase: BASE_0,
      mergeable: "MERGEABLE",
      checks: [checkNode("FAILURE")],
      threads: [],
    });
    expect(on.roundsToOffer()).toEqual([WORK]);
    expect(on.work()?.repair?.decision).toMatchObject({
      kind: "round",
      round: {
        task: "ci.repair",
        headSha: HEAD,
        baseSha: BASE_1,
        checks: [{ id: "12", name: "gates" }],
      },
    });
    expect(await on.offer()).toMatchObject(accepted);
  }
});

test("draft, hold, reviewer missing, checks running, nothing to do, and older-base CONFLICTING match the table", async () => {
  using f = recoveryFixture();
  using on = await setupPull(
    f,
    {
      baseTip: BASE_1,
      comparedBase: BASE_0,
      mergeable: "MERGEABLE",
      isDraft: true,
      threads: [openThread()],
    },
    REVIEWER_POLICY,
  );

  // Draft + open threads (no reviewer check) -> review.respond
  expect(on.roundsToOffer()).toEqual([WORK]);
  expect(on.work()?.repair?.decision).toMatchObject({
    kind: "round",
    round: { task: "review.respond" },
  });

  // Draft + checks still running -> wait: checks
  on.advance(MINUTE);
  await on.ingest({
    isDraft: true,
    checks: [checkNode("PENDING")],
    threads: [openThread()],
  });
  expect(on.roundsToOffer()).toEqual([]);
  expect(on.work()?.repair?.decision).toEqual({
    kind: "wait",
    reason: "checks",
  });

  // Normal + reviewer check missing (open threads) -> wait: reviewer
  on.advance(MINUTE);
  await on.ingest({
    isDraft: false,
    checks: [checkNode("SUCCESS")],
    threads: [openThread()],
  });
  expect(on.work()?.repair?.decision).toEqual({
    kind: "wait",
    reason: "reviewer",
  });

  // Normal + reviewer check passed, witness missing, open threads -> review.respond
  on.advance(MINUTE);
  await on.ingest({
    isDraft: false,
    checks: [
      checkNode("SUCCESS"),
      checkNode("SUCCESS", "AI review", "reviewer", 13),
    ],
    threads: [openThread()],
    witness: false,
  });
  expect(on.roundsToOffer()).toEqual([WORK]);
  expect(on.work()?.repair?.decision).toMatchObject({
    kind: "round",
    round: { task: "review.respond" },
  });

  // Normal + reviewer check passed, witness missing, nothing to do -> wait: reviewer
  on.advance(MINUTE);
  await on.ingest({
    isDraft: false,
    checks: [
      checkNode("SUCCESS"),
      checkNode("SUCCESS", "AI review", "reviewer", 13),
    ],
    threads: [],
    witness: false,
  });
  expect(on.roundsToOffer()).toEqual([]);
  expect(on.work()?.repair?.decision).toEqual({
    kind: "wait",
    reason: "reviewer",
  });

  // Normal + reviewer witness present, nothing to do -> none (while merge stays checking)
  on.advance(MINUTE);
  await on.ingest({
    isDraft: false,
    checks: [
      checkNode("SUCCESS"),
      checkNode("SUCCESS", "AI review", "reviewer", 13),
    ],
    threads: [],
    witness: true,
  });
  expect(on.roundsToOffer()).toEqual([]);
  expect(on.work()?.repair?.decision).toEqual({ kind: "none" });

  // Work-control hold on older base with open threads -> none
  on.advance(MINUTE);
  await on.ingest({
    isDraft: false,
    checks: [
      checkNode("SUCCESS"),
      checkNode("SUCCESS", "AI review", "reviewer", 13),
    ],
    threads: [openThread()],
    witness: true,
  });
  expect(on.roundsToOffer()).toEqual([WORK]);
  for (const [id, action, expected] of [
    ["hold-req-1", "hold", []],
    ["release-req-1", "release", [WORK]],
  ] as const) {
    expect(
      await on.hub().decideViewerWork(id, (rows) => ({
        value: rows.record({
          action,
          principalId: "alice",
          principalKind: "human",
          key: id,
          payloadDigest: "digest",
          requestId: id,
          requestRevision: 1,
          workId: WORK,
          repoId: REPO,
          attempt: null,
          arguments:
            action === "hold"
              ? { holdUntilAtMs: on.now() + 100 * MINUTE }
              : { holdId: on.work()?.holds?.[0]?.holdId },
          reason: null,
          outcome: {},
        }),
        keep: true,
      })),
    ).toEqual({ ok: true, value: undefined });
    expect(on.roundsToOffer()).toEqual([...expected]);
    if (action === "hold")
      expect(on.work()?.repair?.decision).toEqual({ kind: "none" });
  }
  // Hold label (also past 10 min unansweredReadiness) -> none
  on.advance(12 * MINUTE);
  await on.ingest({
    isDraft: false,
    labels: ["jig:hold"],
    checks: [
      checkNode("SUCCESS"),
      checkNode("SUCCESS", "AI review", "reviewer", 13),
    ],
    threads: [openThread()],
    witness: true,
  });
  expect(on.roundsToOffer()).toEqual([]);
  expect(on.work()?.repair?.decision).toEqual({ kind: "none" });

  // Older-base CONFLICTING starts conflict.resolve carrying comparedBaseSha (part 1b).
  on.hostLooks(true);
  on.advance(MINUTE);
  await on.ingest({
    isDraft: false,
    labels: [],
    includePotentialMerge: false,
    mergeable: "CONFLICTING",
    checks: [
      checkNode("SUCCESS"),
      checkNode("SUCCESS", "AI review", "reviewer", 13),
    ],
    threads: [openThread()],
    witness: true,
  });
  expect(on.roundsToOffer()).toEqual([WORK]);
  expect(on.work()?.repair?.decision).toMatchObject({
    kind: "round",
    round: { task: "conflict.resolve", comparedBaseSha: BASE_0 },
  });
});

test("older head, UNKNOWN itself, missing answer, and a stored reading without earlierComparison start nothing", async () => {
  using f = recoveryFixture();
  using on = await setupPull(f, {
    baseTip: BASE_1,
    comparedBase: BASE_0,
    comparedHead: OTHER_HEAD,
    mergeable: "MERGEABLE",
    threads: [openThread()],
  });
  expect(on.roundsToOffer()).toEqual([]);
  expect(on.work()?.repair?.decision).toEqual({
    kind: "wait",
    reason: "evidence",
  });

  // UNKNOWN itself
  on.advance(MINUTE);
  await on.ingest({
    baseTip: BASE_1,
    comparedBase: BASE_0,
    mergeable: "UNKNOWN",
    threads: [openThread()],
  });
  expect(on.roundsToOffer()).toEqual([]);
  expect(on.work()?.repair?.decision).toEqual({
    kind: "wait",
    reason: "evidence",
  });

  // Missing answer (null)
  on.advance(MINUTE);
  await on.ingest({
    baseTip: BASE_1,
    comparedBase: BASE_0,
    mergeable: null,
    threads: [openThread()],
  });
  expect(on.roundsToOffer()).toEqual([]);
  expect(on.work()?.repair?.decision).toEqual({
    kind: "wait",
    reason: "evidence",
  });

  // Stored reading written without earlierComparison (e.g. from an earlier Hub
  // release): strip the field from the stored event_record and reopen.
  on.advance(MINUTE);
  await on.ingest({
    baseTip: BASE_1,
    comparedBase: BASE_0,
    mergeable: "MERGEABLE",
    threads: [openThread()],
  });
  expect(on.roundsToOffer()).toEqual([WORK]);
  const stored = on.latestPullReadinessBody();
  expect(stored.facts.earlierComparison).toEqual({
    mergeable: "MERGEABLE",
    baseRefOid: BASE_0,
  });
  f.db.run(
    "UPDATE event_record SET body=json_remove(body,'$.facts.earlierComparison') WHERE p=? AND family='pull-readiness' AND entity=?",
    [pull.partition, pull.target],
  );
  await on.reopen();
  expect(on.roundsToOffer()).toEqual([]);
  expect(on.work()?.repair?.decision).toEqual({
    kind: "wait",
    reason: "evidence",
  });
  expect(await on.offer()).toEqual({ ok: false, code: "stale-evidence" });
});

test("merge is refused and ready is never shown on an older base", async () => {
  using f = recoveryFixture();
  const dashboardPolicy =
    "ci:\n  required_checks: [gates]\npull_requests:\n  merge:\n    check: none\n";
  using on = await setupPull(
    f,
    {
      baseTip: BASE_0,
      comparedBase: BASE_0,
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      checks: [checkNode("SUCCESS")],
      threads: [],
      approved: true,
    },
    dashboardPolicy,
  );
  const withChangedFiles = (base: string): Partial<PullReadinessFacts> => ({
    changedFiles: { headSha: HEAD, baseSha: base, paths: ["widget.ts"] },
  });
  await on.ingest(
    {
      baseTip: BASE_0,
      comparedBase: BASE_0,
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      checks: [checkNode("SUCCESS")],
      threads: [],
      approved: true,
    },
    dashboardPolicy,
    withChangedFiles(BASE_0),
  );

  const scope = {
    access: {
      instanceId: "sample",
      audience: "browser" as const,
      scopeDigest: "digest",
      fleetScope: "none" as const,
      teamIds: [],
      visibleHostIds: [],
      principalKind: "human" as const,
      principalId: "alice",
      grantRevision: 1,
      grantExpiresAtMs: on.now() + 1_000 * MINUTE,
      capabilities: ["work.read", "work.merge"] as const,
      repositories: [REPO],
      forgeLogins: { owner: "alice" },
    },
    repositories: [{ repositoryId: "repository", repoId: REPO }],
    computer: true,
    isolatedHost: () => true,
    readiness: () => ({ identityReady: true }),
  };

  // Control: on the tip, ready IS shown and a merge wish IS accepted.
  const readyWork = on.work();
  if (!readyWork) throw new TypeError("expected work");
  expect(readinessOf(readyWork, on.now())).toBe("ready");
  expect(on.hub().showMergeWishes([WORK], scope).items[0]?.button).toBe(
    "merge",
  );
  const tipMerge = await on.hub().decideMergeWish(
    {
      v: 1,
      id: "merge-wish-tip",
      kind: "merge.wish",
      payload: {
        idempotencyKey: "merge-wish-tip",
        workId: WORK,
        prNumber: 7,
        expectedHeadSha: HEAD,
        expectedBaseRef: "main",
        expectedEvidenceRevision: readyWork.item.evidenceRevision,
        mode: "merge",
      },
    },
    {
      ...scope,
      signal: AbortSignal.timeout(5_000),
      verify: () => ({ ok: true, value: undefined }),
      newId: () => "wish-tip",
    },
  );
  expect(tipMerge).toMatchObject({ ok: true });
  expect(
    await on.hub().decideMergeWish(
      {
        v: 1,
        id: "merge-withdraw-tip",
        kind: "merge.withdraw",
        payload: {
          idempotencyKey: "merge-withdraw-tip",
          workId: WORK,
          requestId: "wish-tip",
        },
      },
      {
        ...scope,
        signal: AbortSignal.timeout(5_000),
        verify: () => ({ ok: true, value: undefined }),
        newId: () => "withdraw-tip",
      },
    ),
  ).toMatchObject({ ok: true });

  // Move base to BASE_1 while GitHub still answers MERGEABLE against BASE_0.
  on.advance(MINUTE);
  await on.baseMove("merge-gate");
  await on.ingest(
    {
      baseTip: BASE_1,
      comparedBase: BASE_0,
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      checks: [checkNode("SUCCESS")],
      threads: [],
      approved: true,
    },
    dashboardPolicy,
    withChangedFiles(BASE_1),
  );
  const olderWork = on.work();
  if (!olderWork) throw new TypeError("expected work");
  expect(olderWork.repair?.decision).toEqual({ kind: "none" });
  expect(olderWork.pullJudgment?.reasons).toEqual(["evidence"]);
  expect(olderWork.pullJudgment?.unread).toEqual(["mergeability"]);
  expect(readinessOf(olderWork, on.now())).toBe("checking");
  expect(on.hub().showMergeWishes([WORK], scope).items[0]?.button).not.toBe(
    "merge",
  );
  const refusedMerge = await on.hub().decideMergeWish(
    {
      v: 1,
      id: "merge-wish-older",
      kind: "merge.wish",
      payload: {
        idempotencyKey: "merge-wish-older",
        workId: WORK,
        prNumber: 7,
        expectedHeadSha: HEAD,
        expectedBaseRef: "main",
        expectedEvidenceRevision: olderWork.item.evidenceRevision,
        mode: "merge",
      },
    },
    {
      ...scope,
      signal: AbortSignal.timeout(5_000),
      verify: () => ({ ok: true, value: undefined }),
      newId: () => "wish-1",
    },
  );
  expect(refusedMerge).toEqual({ ok: false, code: "stale-revision" });

  // Also with open threads on older base: repair round starts, merge stays
  // blocked and refused.
  on.advance(MINUTE);
  await on.ingest(
    {
      baseTip: BASE_1,
      comparedBase: BASE_0,
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      checks: [checkNode("SUCCESS")],
      threads: [openThread()],
      approved: true,
    },
    dashboardPolicy,
    withChangedFiles(BASE_1),
  );
  const threadedWork = on.work();
  if (!threadedWork) throw new TypeError("expected work");
  expect(on.roundsToOffer()).toEqual([WORK]);
  expect(readinessOf(threadedWork, on.now())).toBe("blocked");
  expect(on.hub().showMergeWishes([WORK], scope).items[0]?.button).not.toBe(
    "merge",
  );
  const refusedThreaded = await on.hub().decideMergeWish(
    {
      v: 1,
      id: "merge-wish-older-threads",
      kind: "merge.wish",
      payload: {
        idempotencyKey: "merge-wish-older-threads",
        workId: WORK,
        prNumber: 7,
        expectedHeadSha: HEAD,
        expectedBaseRef: "main",
        expectedEvidenceRevision: threadedWork.item.evidenceRevision,
        mode: "merge",
      },
    },
    {
      ...scope,
      signal: AbortSignal.timeout(5_000),
      verify: () => ({ ok: true, value: undefined }),
      newId: () => "wish-2",
    },
  );
  expect(refusedThreaded).toEqual({ ok: false, code: "stale-revision" });
});
