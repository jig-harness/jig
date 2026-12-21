// Scope: the three producers behind Health totals: `landed` on merged pulls,
// `attempt-duration-ms` from terminal results (with proposal and launch
// fallbacks), and `cycle-time-ms` from the item's first launch to merge.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import {
  effectDigest,
  journalGenesis,
} from "../../packages/protocol/src/effect-journal.ts";
import type { WorkResultRequest } from "../../packages/protocol/src/contract/entry.ts";
import { HubRefusal } from "../../packages/protocol/src/enrollment-failure.ts";
import { hubResults } from "../../packages/dispatcher/src/publisher/results.ts";
import { executionDetails } from "../../packages/dispatcher/src/host/finished.ts";
import { publisherScratch } from "../packages/publisher-fixture.ts";
import {
  mergeReadFingerprint,
  PULL_READINESS_QUERY,
} from "../../packages/protocol/src/merge-readiness.ts";
import {
  PULL_QUERY,
  PULL_READINESS_QUERY as HUB_PULL_READINESS_QUERY,
} from "../../packages/hub/src/intake/github-queries.ts";
import { pullFacts } from "../../packages/hub/src/intake/github-facts.ts";
import { HUB_SCHEMA_VERSION } from "../../packages/hub/src/storage/version.ts";
import {
  ALPHA,
  BETA,
  DAY_ONE,
  deliveryOf,
  HOUR,
  type MeasuredHub,
  NOON,
  startedHub,
  totals,
} from "./hub-measurement-fixture.ts";
import {
  chainLink,
  journal,
  recoveryFixture,
  runner,
} from "./hub-storage-recovery-fixture.ts";
import { sha } from "./hub-storage-read-fixture.ts";

const list = (nodes: readonly unknown[] = []) => ({
  nodes,
  pageInfo: { hasNextPage: false, endCursor: null },
});

const githubPull = (extra: Record<string, unknown> = {}) => ({
  number: 7,
  title: "Ship change",
  url: "https://github.com/owner/repository/pull/7",
  state: "MERGED",
  isDraft: false,
  updatedAt: "2026-01-10T16:00:00Z",
  mergedAt: "2026-01-10T16:00:00Z",
  additions: 10,
  deletions: 2,
  changedFiles: 1,
  headRefOid: sha("a"),
  baseRefOid: sha("b"),
  baseRefName: "main",
  mergeable: "UNKNOWN",
  mergeStateStatus: "UNKNOWN",
  reviewDecision: "APPROVED",
  mergeCommit: {
    oid: sha("e"),
    parents: { nodes: [{ oid: sha("b") }, { oid: sha("a") }] },
  },
  author: { __typename: "User", login: "octocat", databaseId: 42 },
  comments: { totalCount: 0 },
  labels: list(),
  reviewRequests: list(),
  closingIssuesReferences: list(),
  reviewThreads: { ...list(), totalCount: 0 },
  timelineItems: list(),
  witnessComments: list(),
  baseRef: { target: { oid: sha("b"), file: null } },
  headRef: { target: { oid: sha("a"), statusCheckRollup: null } },
  ...extra,
});

const context = {
  forgeId: "forge",
  repositoryId: "repository",
  repo: "owner/repository",
  observedAtMs: NOON + 5 * HOUR,
  partial: false,
};

function journalTracker() {
  let seq = 0;
  let prev = journalGenesis(journal);
  return (reservationId: string, invocationId: string) => {
    seq += 1;
    const link = chainLink(
      seq,
      prev,
      "consume-pending",
      reservationId,
      invocationId,
    );
    prev = link.entryDigest;
    return {
      journalTipSeq: link.seq,
      journalTipDigest: link.entryDigest,
      anchorExtension: [link],
    };
  };
}

async function settleLaunch(
  m: MeasuredHub,
  nextLink: ReturnType<typeof journalTracker>,
  {
    workId,
    attempt,
    leaseId,
    reservationId,
    invocationId,
    workflow,
    startedAtMs,
    exitedAtMs,
  }: {
    workId: string;
    attempt: number;
    leaseId: string;
    reservationId: string;
    invocationId: string;
    workflow: "pickup" | "ci.repair" | "followup.execute";
    startedAtMs: number;
    exitedAtMs: number;
  },
) {
  const base = {
    ...runner,
    authorityGeneration: 1,
    workId,
    attempt,
    leaseId,
    reservationId,
    invocationId,
    id: `wire-${reservationId}`,
  };
  const target = {
    workflow,
    model: "model-a",
    workspaceDigest: `sha256:${"1".repeat(64)}`,
    bindingAuthorityGeneration: 1,
  } as const;
  const effectHash = effectDigest({
    effectKind: "launch",
    workId,
    attempt,
    target,
  });
  const reserve = await m.hub.reserveEffect({
    ...base,
    idempotencyKey: `res:${reservationId}`,
    effectKind: "launch",
    target,
    effectDigest: effectHash,
    expectedEvidenceRevision: attempt,
    evidenceDeadlineAtMs: startedAtMs + 2 * HOUR,
    nowMs: startedAtMs,
  });
  expect(reserve).toMatchObject({ ok: true });
  const consume = await m.hub.consumeEffect({
    ...base,
    ...nextLink(reservationId, invocationId),
    id: `wire-c-${reservationId}`,
    expectedEvidenceRevision: attempt,
    nowMs: startedAtMs,
  });
  expect(consume).toMatchObject({ ok: true });
  const started = await m.hub.settleEffect(
    {
      ...base,
      id: `wire-s-${reservationId}`,
      idempotencyKey: `start:${reservationId}`,
      nowMs: startedAtMs,
    },
    {
      resolution: "confirmed-applied",
      appliedProof: {
        kind: "launch-started",
        workerRunId: `run-${reservationId}`,
        startedAtMs,
      },
    },
  );
  expect(started.ok).toBe(true);
  const exited = await m.hub.settleEffect(
    {
      ...base,
      id: `wire-e-${reservationId}`,
      idempotencyKey: `exit:${reservationId}`,
      nowMs: exitedAtMs,
    },
    {
      resolution: "confirmed-applied",
      appliedProof: {
        kind: "launch-exited",
        workerRunId: `run-${reservationId}`,
        exitCode: 0,
        zeroLiveProcesses: true,
        exitedAtMs,
      },
    },
  );
  expect(exited.ok).toBe(true);
}

test("pull queries select mergedAt and mergeCommit parents outside mergeReadFingerprint", () => {
  for (const query of [
    PULL_QUERY,
    PULL_READINESS_QUERY,
    HUB_PULL_READINESS_QUERY,
  ]) {
    expect(query).toContain("mergedAt");
    expect(query).toMatch(/mergeCommit\s*\{\s*oid\s+parents\(first:\s*2\)/);
  }
  const withMerge = githubPull();
  const { mergedAt: _m, mergeCommit: _c, ...withoutMerge } = withMerge;
  expect(mergeReadFingerprint(withMerge)).toBe(
    mergeReadFingerprint(withoutMerge),
  );
});

test("pullFacts populates landed for merged pulls and omits it when absent or open", () => {
  const merged = pullFacts(
    { pull: githubPull(), threads: [], timeline: [] },
    context,
  );
  expect(merged?.reads[0]).toMatchObject({
    kind: "forge",
    observation: {
      state: "merged",
      landed: {
        eventId: "merge",
        revision: 1,
        occurredAtMs: Temporal.Instant.from("2026-01-10T16:00:00Z")
          .epochMilliseconds,
        beforeSha: sha("b"),
        afterSha: sha("e"),
      },
    },
  });

  // Squash merge: single parent on mergeCommit.
  const squashed = pullFacts(
    {
      pull: githubPull({
        mergeCommit: { oid: sha("f"), parents: { nodes: [{ oid: sha("b") }] } },
      }),
      threads: [],
      timeline: [],
    },
    context,
  );
  expect(squashed?.reads[0]).toMatchObject({
    kind: "forge",
    observation: { landed: { beforeSha: sha("b"), afterSha: sha("f") } },
  });

  // Missing mergedAt or parents must never be guessed from updatedAt.
  for (const incomplete of [
    githubPull({ state: "OPEN" }),
    githubPull({ mergedAt: null }),
    githubPull({ mergeCommit: null }),
    githubPull({ mergeCommit: { oid: sha("e"), parents: { nodes: [] } } }),
  ]) {
    const found = pullFacts(
      { pull: incomplete, threads: [], timeline: [] },
      context,
    );
    expect(found?.reads[0]?.kind).toBe("forge");
    if (found?.reads[0]?.kind === "forge")
      expect(found.reads[0].observation.landed).toBeUndefined();
  }
});

async function reportProposal(
  m: MeasuredHub,
  work: { readonly workId: string; readonly leaseId: string },
  {
    id,
    completedAtMs,
    executionMeta,
    patchDigest,
  }: {
    id: string;
    completedAtMs: number;
    executionMeta?: {
      procedure: string;
      model: string;
      exitCode: number;
      durationMs: number;
    };
    patchDigest?: string;
  },
) {
  return m.hub.recordWorkResult({
    id: `wire-${id}`,
    authorityGeneration: 1,
    nowMs: completedAtMs,
    hostId: runner.hostId,
    result: {
      idempotencyKey: `prop:${id}`,
      workId: work.workId,
      attempt: 1,
      leaseId: work.leaseId,
      resultKind: "proposal",
      outcome: "proposed",
      evidenceRevision: 1,
      ...(executionMeta ? { executionMeta } : {}),
      ...(patchDigest ? { patchDigest } : {}),
      completedAtMs,
    },
  });
}

test("attempt-duration-ms prefers terminal executionMeta, falls back to proposal, then launch times", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const reader = await m.grantReader(["owner/repository", "owner/other"]);
  const meta = (durationMs: number) => ({
    procedure: "pickup",
    model: "model-a",
    exitCode: 0,
    durationMs,
  });

  // 1. Terminal with its own executionMeta.
  expect(
    await reportProposal(m, ALPHA, {
      id: "alpha-prop",
      executionMeta: meta(10_000),
      completedAtMs: NOON,
    }),
  ).toMatchObject({ ok: true });
  await m.report(ALPHA, {
    resultKind: "terminal",
    outcome: "completed",
    executionMeta: meta(12_000),
    completedAtMs: NOON + 1_000,
  });
  expect(
    totals(m, reader, "attempt-duration-ms", DAY_ONE).map((g) => g.value),
  ).toEqual([
    expect.objectContaining({
      kind: "measured",
      count: 1,
      total: 12_000,
      missing: 0,
    }),
  ]);

  // 2. Older dispatcher: executionMeta only on proposal, omitted on terminal.
  expect(
    await reportProposal(m, BETA, {
      id: "beta-prop",
      executionMeta: meta(30_000),
      completedAtMs: NOON + 2_000,
    }),
  ).toMatchObject({ ok: true });
  await m.report(BETA, {
    resultKind: "terminal",
    outcome: "completed",
    completedAtMs: NOON + 3_000,
  });
  expect(
    totals(m, reader, "attempt-duration-ms", DAY_ONE).map((g) => g.value),
  ).toEqual([
    expect.objectContaining({
      kind: "measured",
      count: 2,
      total: 42_000,
      missing: 0,
    }),
  ]);
});

test("attempt-duration-ms falls back to settled launch times and leaves unlaunched attempts missing", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const reader = await m.grantReader(["owner/repository", "owner/other"]);

  // ALPHA has a settled launch (45s), no executionMeta on terminal.
  const nextLink = journalTracker();
  await settleLaunch(m, nextLink, {
    workId: ALPHA.workId,
    attempt: 1,
    leaseId: ALPHA.leaseId,
    reservationId: "1".repeat(32),
    invocationId: "2".repeat(32),
    workflow: "pickup",
    startedAtMs: NOON - 45_000,
    exitedAtMs: NOON,
  });
  await m.report(ALPHA, {
    resultKind: "terminal",
    outcome: "failed",
    completedAtMs: NOON + 1_000,
  });

  // BETA has no executionMeta and no launch: must be missing, never zero.
  await m.report(BETA, {
    resultKind: "terminal",
    outcome: "refused",
    completedAtMs: NOON + 2_000,
  });

  expect(
    totals(m, reader, "attempt-duration-ms", DAY_ONE).map((g) => g.value),
  ).toEqual([
    expect.objectContaining({
      kind: "measured",
      count: 1,
      total: 45_000,
      missing: 1,
    }),
  ]);
  const onlyBeta = await m.grantReader(["owner/other"]);
  expect(
    totals(m, onlyBeta, "attempt-duration-ms", DAY_ONE).map((g) => g.value),
  ).toEqual([{ kind: "absent", missing: 1 }]);
});

test("cycle-time-ms measures from first launch to merge, and leaves person-merged PRs as a gap", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const reader = await m.grantReader(["owner/repository", "owner/other"]);
  expect(HUB_SCHEMA_VERSION).toBe(8);

  // Issue opened PR #7 on ALPHA after launching at NOON - 3h.
  await m.report(ALPHA, { resultKind: "terminal", outcome: "completed" });
  const issueWork = deliveryOf("issue:forge:repository:10", "repository", "c");
  const nextLink = journalTracker();
  m.clock.ms = NOON - 4 * HOUR;
  await m.startAttempt(issueWork, 1, [ALPHA.issue]);
  await settleLaunch(m, nextLink, {
    workId: issueWork.workId,
    attempt: 1,
    leaseId: issueWork.leaseId,
    reservationId: "5".repeat(32),
    invocationId: "6".repeat(32),
    workflow: "pickup",
    startedAtMs: NOON - 3 * HOUR,
    exitedAtMs: NOON - 2 * HOUR,
  });

  // Record git.push + pr-open for PR #7 on attempt 1.
  const branch = `${issueWork.workId}-1`;
  const patchDigest = `sha256:${"a".repeat(64)}`;
  m.clock.ms = NOON - 2 * HOUR;
  expect(
    await reportProposal(m, issueWork, {
      id: "issue-prop",
      patchDigest,
      completedAtMs: NOON - 2 * HOUR,
    }),
  ).toMatchObject({ ok: true });
  const pushBase = {
    ...runner,
    authorityGeneration: 1,
    workId: issueWork.workId,
    attempt: 1,
    leaseId: issueWork.leaseId,
    reservationId: "7".repeat(32),
    invocationId: "8".repeat(32),
  };
  const pushTarget = {
    repo: "owner/repository",
    branch,
    expectedHeadSha: null,
    expectedNewHeadSha: sha("a"),
    patchDigest,
    bindingAuthorityGeneration: 1,
  } as const;
  const pushDigest = effectDigest({
    effectKind: "git.push",
    workId: issueWork.workId,
    attempt: 1,
    target: pushTarget,
  });
  expect(
    await m.hub.reserveEffect({
      ...pushBase,
      id: "wire-res-push",
      idempotencyKey: "res:push-cycle",
      effectKind: "git.push",
      target: pushTarget,
      effectDigest: pushDigest,
      expectedEvidenceRevision: 1,
      evidenceDeadlineAtMs: NOON + 2 * HOUR,
      nowMs: NOON - 2 * HOUR,
    }),
  ).toMatchObject({ ok: true });
  expect(
    await m.hub.consumeEffect({
      ...pushBase,
      ...nextLink("7".repeat(32), "8".repeat(32)),
      id: "wire-con-push",
      patchDigest,
      expectedEvidenceRevision: 1,
      nowMs: NOON - 2 * HOUR,
    }),
  ).toMatchObject({ ok: true });
  expect(
    (
      await m.hub.settleEffect(
        {
          ...pushBase,
          id: "wire-set-push",
          idempotencyKey: "settle:push-cycle",
          nowMs: NOON - 2 * HOUR,
        },
        {
          resolution: "confirmed-applied",
          appliedProof: {
            kind: "git-push-applied",
            observedCommitSha: sha("a"),
            observedAtMs: NOON - 2 * HOUR,
          },
        },
      )
    ).ok,
  ).toBe(true);

  const openBase = {
    ...runner,
    authorityGeneration: 1,
    workId: issueWork.workId,
    attempt: 1,
    leaseId: issueWork.leaseId,
    reservationId: "9".repeat(32),
    invocationId: "a".repeat(32),
  };
  const openTarget = {
    action: "pr-open",
    repo: "owner/repository",
    baseBranch: "main",
    headBranch: branch,
    titleDigest: `sha256:${"b".repeat(64)}`,
    bodyDigest: `sha256:${"c".repeat(64)}`,
    bindingAuthorityGeneration: 1,
  } as const;
  const openDigest = effectDigest({
    effectKind: "forge.write",
    workId: issueWork.workId,
    attempt: 1,
    target: openTarget,
  });
  expect(
    await m.hub.reserveEffect({
      ...openBase,
      id: "wire-res-open",
      idempotencyKey: "res:open-cycle",
      effectKind: "forge.write",
      target: openTarget,
      effectDigest: openDigest,
      expectedEvidenceRevision: 1,
      evidenceDeadlineAtMs: NOON + 2 * HOUR,
      nowMs: NOON - 2 * HOUR,
    }),
  ).toMatchObject({ ok: true });
  expect(
    await m.hub.consumeEffect({
      ...openBase,
      ...nextLink("9".repeat(32), "a".repeat(32)),
      id: "wire-con-open",
      expectedEvidenceRevision: 1,
      nowMs: NOON - 2 * HOUR,
    }),
  ).toMatchObject({ ok: true });
  expect(
    (
      await m.hub.settleEffect(
        {
          ...openBase,
          id: "wire-set-open",
          idempotencyKey: "settle:open-cycle",
          nowMs: NOON - 2 * HOUR,
        },
        {
          resolution: "confirmed-applied",
          appliedProof: {
            kind: "forge-write-applied",
            forgeRecordId: "7",
            pullRequest: {
              repo: "owner/repository",
              headBranch: branch,
              baseBranch: "main",
              headCommitSha: sha("a"),
            },
            observedAtMs: NOON - 2 * HOUR,
          },
        },
      )
    ).ok,
  ).toBe(true);

  // Person merges ALPHA's PR #7 at NOON + 1h (cycle time = 4h).
  m.clock.ms = NOON + HOUR;
  await m.readPull(ALPHA, {
    state: "merged",
    landed: {
      eventId: "merge",
      revision: 1,
      occurredAtMs: NOON + HOUR,
      beforeSha: sha("b"),
      afterSha: sha("e"),
    },
  });

  // Person opens and merges BETA's PR #7 with no Hub launch: counts in merges,
  // leaves cycle-time-ms absent (gap).
  m.clock.ms = NOON + 2 * HOUR;
  await m.readPull(BETA, {
    state: "merged",
    landed: {
      eventId: "merge",
      revision: 1,
      occurredAtMs: NOON + 2 * HOUR,
      beforeSha: sha("c"),
      afterSha: sha("d"),
    },
  });

  expect(totals(m, reader, "merges", DAY_ONE).map((g) => g.value)).toEqual([
    expect.objectContaining({ kind: "measured", count: 2, total: 2 }),
  ]);
  expect(
    totals(m, reader, "cycle-time-ms", DAY_ONE).map((g) => g.value),
  ).toEqual([
    expect.objectContaining({
      kind: "measured",
      count: 1,
      total: 4 * HOUR,
      missing: 1,
    }),
  ]);
  // Also verify upkeep stores cycle-time-ms cleanly without backfilling empty days.
  m.clock.ms = DAY_ONE + 24 * HOUR;
  await m.settle();
  expect(
    totals(m, reader, "cycle-time-ms", DAY_ONE).map((g) => g.value),
  ).toEqual([
    expect.objectContaining({
      kind: "measured",
      count: 1,
      total: 4 * HOUR,
      missing: 1,
    }),
  ]);
  expect(
    totals(m, reader, "cycle-time-ms", DAY_ONE - 24 * HOUR).map((g) => g.value),
  ).toEqual([{ kind: "absent", missing: 0 }]);

  // Narrowed grant sees only BETA (merges = 1, cycle-time-ms = absent gap).
  const onlyBeta = await m.grantReader(["owner/other"]);
  expect(totals(m, onlyBeta, "merges", DAY_ONE).map((g) => g.value)).toEqual([
    expect.objectContaining({ kind: "measured", count: 1, total: 1 }),
  ]);
  expect(
    totals(m, onlyBeta, "cycle-time-ms", DAY_ONE).map((g) => g.value),
  ).toEqual([{ kind: "absent", missing: 1 }]);
});

test("cycle-time-ms uses the item's first launch across retries on a taken-over PR", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const reader = await m.grantReader(["owner/repository", "owner/other"]);
  const nextLink = journalTracker();

  // Taken-over PR on ALPHA: two repair launches (first at NOON + 1h, second at
  // NOON + 3h), merged at NOON + 4h => cycle time is from FIRST launch (3h).
  await m.report(ALPHA, { resultKind: "terminal", outcome: "completed" });
  const pullWork = deliveryOf("pull:forge:repository:7", "repository", "d");
  m.clock.ms = NOON + HOUR;
  await m.startAttempt(pullWork, 1, [ALPHA.pull]);
  await settleLaunch(m, nextLink, {
    workId: pullWork.workId,
    attempt: 1,
    leaseId: pullWork.leaseId,
    reservationId: "b".repeat(32),
    invocationId: "c".repeat(32),
    workflow: "ci.repair",
    startedAtMs: NOON + HOUR,
    exitedAtMs: NOON + 2 * HOUR,
  });
  m.clock.ms = NOON + 2 * HOUR;
  await m.report(pullWork, {
    resultKind: "terminal",
    outcome: "failed",
    completedAtMs: NOON + 2 * HOUR,
  });
  const second = { ...pullWork, leaseId: "f".repeat(32) };
  const pullWatermark = m.hub.captureSourceTarget(ALPHA.pull).watermark;
  expect(
    await m.hub.recordWorkOffer({
      ...runner,
      workId: second.workId,
      offerId: "pull-retry-2",
      target: second.workId,
      evidenceRevision: 2,
      evaluation: 5,
      remaining: 5,
      expiresAtMs: NOON + 24 * HOUR,
      targets: [
        {
          kind: "branch",
          sourceInstanceId: "forge",
          repositoryId: second.repositoryId,
          ref: "refs/heads/pull-retry-2",
        },
      ],
      inputs: [{ ...ALPHA.pull, watermark: pullWatermark }],
    }),
  ).toMatchObject({ ok: true });
  expect(
    await m.hub.claimWork({
      ...runner,
      workId: second.workId,
      offerId: "pull-retry-2",
      expectedEvidenceRevision: 2,
      evaluationGeneration: 5,
      authorityGeneration: 1,
      id: "wire-pull-retry-2",
      idempotencyKey: "claim-pull-retry-2",
      leaseId: second.leaseId,
      expiresAtMs: NOON + 24 * HOUR,
    }),
  ).toMatchObject({ ok: true });
  await settleLaunch(m, nextLink, {
    workId: second.workId,
    attempt: 2,
    leaseId: second.leaseId,
    reservationId: `${"0".repeat(31)}1`,
    invocationId: `${"0".repeat(31)}2`,
    workflow: "ci.repair",
    startedAtMs: NOON + 3 * HOUR,
    exitedAtMs: NOON + 3 * HOUR + 1_000,
  });
  m.clock.ms = NOON + 4 * HOUR;
  await m.readPull(ALPHA, {
    state: "merged",
    landed: {
      eventId: "merge",
      revision: 1,
      occurredAtMs: NOON + 4 * HOUR,
      beforeSha: sha("b"),
      afterSha: sha("e"),
    },
  });

  // Person-merged PR on BETA with no pre-merge launch stays a gap.
  await m.readPull(BETA, {
    state: "merged",
    landed: {
      eventId: "merge",
      revision: 1,
      occurredAtMs: NOON + 4 * HOUR,
      beforeSha: sha("c"),
      afterSha: sha("d"),
    },
  });

  expect(
    totals(m, reader, "cycle-time-ms", DAY_ONE).map((g) => g.value),
  ).toEqual([
    expect.objectContaining({
      kind: "measured",
      count: 1,
      total: 3 * HOUR,
      missing: 1,
    }),
  ]);
});

test("dispatcher sends executionMeta on failed terminal results and strips place for older Hubs", async () => {
  const legacyHub = {
    acceptsExecutionPlace: () => false,
  } as Parameters<typeof executionDetails>[0];
  const currentHub = {
    acceptsExecutionPlace: () => true,
  } as Parameters<typeof executionDetails>[0];
  const order = {
    procedure: "pickup",
    model: "example-model",
    workspaceRef: "/tmp/w",
    outputDir: "/tmp/o",
    deadlineAtMs: 1,
  };
  expect(executionDetails(legacyHub, order, 1, 750)).toEqual({
    executionMeta: {
      procedure: "pickup",
      model: "example-model",
      exitCode: 1,
      durationMs: 750,
    },
  });
  expect(executionDetails(currentHub, order, 1, 750)).toEqual({
    executionMeta: {
      procedure: "pickup",
      model: "example-model",
      exitCode: 1,
      durationMs: 750,
      place: "process",
    },
  });

  await using host = publisherScratch();
  const executionMeta = {
    place: "process",
    procedure: "pickup",
    model: "example-model",
    exitCode: 1,
    durationMs: 750,
  };
  const started = host.start({ settings: { approval: false } });
  const request = host.request(host.propose(host.patch()));
  expect(
    await started.fail(
      { claim: request.claim, signal: request.signal, executionMeta },
      "No patch produced",
    ),
  ).toEqual({ state: "failed", reason: "No patch produced" });
  expect(host.reports).toEqual([
    expect.objectContaining({
      resultKind: "terminal",
      outcome: "failed",
      executionMeta,
    }),
  ]);

  const sent: WorkResultRequest["payload"][] = [];
  const fakeClient = {
    async signed(_path: string, message: WorkResultRequest) {
      sent.push(message.payload);
      if (message.payload.executionMeta?.place !== undefined)
        throw new HubRefusal("invalid-request", "unknown field: place");
      return {
        kind: "work.result.recorded",
        v: 1,
        id: "r",
        replyTo: message.id,
        payload: {
          workId: message.payload.workId,
          attempt: message.payload.attempt,
          resultKind: message.payload.resultKind,
          attemptClosed: true,
          recordedAtMs: 1,
        },
      };
    },
  } as unknown as Parameters<typeof hubResults>[0];
  const report = hubResults(fakeClient, () => ({}) as never);
  const first = host.reports[0];
  assert(first, "expected terminal report");
  await report(first);
  expect(sent).toHaveLength(2);
  expect(sent[0]?.executionMeta).toEqual(executionMeta);
  expect(sent[1]?.executionMeta).toEqual({
    procedure: "pickup",
    model: "example-model",
    exitCode: 1,
    durationMs: 750,
  });
});
