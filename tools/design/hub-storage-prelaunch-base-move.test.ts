// Scope: a conflict round refused before its launch because the base moved
// spends no try and no idle strike, re-offers against the new base across
// restarts and duplicate deliveries, stays bounded when the base keeps moving,
// and never lets a launched or pushing attempt claim a free try. Also covers
// the publisherBasePending gap for repair rounds. SQLite and PostgreSQL decide
// the same.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import type { PullReadinessFacts } from "../../packages/hub/src/core/pull-readiness.ts";
import type { RecoveredHubStorage } from "../../packages/hub/src/storage/index.ts";
import { oneMoreRoundId } from "../../packages/hub/src/storage/one-more-round.ts";
import {
  canonicalDigest,
  journalGenesis,
} from "../../packages/protocol/src/effect-journal.ts";
import {
  accepted,
  branch,
  grant,
  ownerEnrollment,
} from "./hub-storage-fixture.ts";
import {
  approvedBy,
  pull,
  pullRead,
  readCommit,
  sha,
} from "./hub-storage-read-fixture.ts";
import {
  attest,
  chainLink,
  journal,
  key,
  open,
  recoveryFixture,
  runner,
  target,
} from "./hub-storage-recovery-fixture.ts";

const MINUTE = 60_000;
const BASE_MOVED = "The base branch moved before the conflict round started";
const REPO = "owner/repository";
const REPOSITORIES = [{ repositoryId: "repository", repoId: REPO }] as const;
const POLICY: NonNullable<PullReadinessFacts["policy"]> = {
  revision: null,
  requiredChecks: [],
  reviewerApp: null,
  reviewerPattern: null,
  reviewWitness: null,
  holdLabels: [],
};

const workIdOf = (number: number) => `pull:forge:repository:${number}`;
const targetOf = (number: number) => ({
  partition: pull.partition,
  target: `["pull",${number}]`,
});

interface ReadOptions {
  readonly head?: string;
  readonly base?: string;
  readonly baseBranch?: string;
  readonly mergeable?: PullReadinessFacts["mergeable"];
  readonly points?: PullReadinessFacts["points"];
}

async function openWorld(f: ReturnType<typeof recoveryFixture>) {
  let nowMs = MINUTE;
  const now = () => nowMs;
  const grantLifetime = 10 * 24 * 60 * MINUTE;
  const hostGrant = {
    ...grant,
    subject: runner.hostId,
    expiresAtMs: grantLifetime,
    scope: [REPO],
  };
  ownerEnrollment(f.db, hostGrant, REPO);
  const configured = {
    ...f,
    config: { ...f.config, repositories: REPOSITORIES },
  };
  let hub: RecoveredHubStorage = await open(configured, { now });
  expect(await hub.recordDirectoryGrant(hostGrant)).toEqual(accepted);
  expect(
    await hub.applyDirectoryGrant({
      subject: runner.hostId,
      revision: grant.revision,
      destination: "work",
    }),
  ).toEqual(accepted);

  const taken = new Set<number>();
  let offers = 0;
  let journalSeq = 0;
  let journalTip = journalGenesis(journal);

  const nextLink = (
    entryKind: Parameters<typeof chainLink>[2],
    reservation: string,
    invocation: string,
  ) => {
    journalSeq += 1;
    const link = chainLink(
      journalSeq,
      journalTip,
      entryKind,
      reservation,
      invocation,
    );
    journalTip = link.entryDigest;
    return link;
  };

  async function read(number = 7, options: ReadOptions = {}) {
    nowMs += 1_000;
    const baseBranch = options.baseBranch ?? "main";
    const headSha = options.head ?? sha("a");
    const baseSha = options.base ?? sha("1");
    const mergeable = options.mergeable ?? "CONFLICTING";
    const points = options.points ?? [];
    expect(
      await hub.recordTrustedRead(
        readCommit(
          hub.captureSourceTarget(targetOf(number)),
          [
            pullRead({
              prNumber: number,
              observedAtMs: nowMs,
              headSha,
              baseSha,
              mergeableState: mergeable === "CONFLICTING" ? "dirty" : "clean",
              unresolvedThreadCount: points.length,
              state: "open",
              isDraft: false,
              pullLabels: [],
              approvalEvidence: { ...approvedBy([]), baseRef: baseBranch },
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
              checks: [],
              mergeable,
              mergeState: mergeable === "CONFLICTING" ? "DIRTY" : "CLEAN",
              threadsComplete: true,
              reviewedHead: false,
              earlierLine: {},
            },
          },
        ),
      ),
    ).toEqual(accepted);
    if (taken.has(number)) return;
    taken.add(number);
    expect(
      await hub.takeOverPull({
        forgeId: "forge",
        repositoryId: "repository",
        number,
        repo: REPO,
        baseBranch,
        defaultBranch: "main",
        actor: "owner",
      }),
    ).toMatchObject({ ok: true });
    await read(number, options);
  }

  async function claimNext(number = 7) {
    const workId = workIdOf(number);
    offers += 1;
    const offerId = `offer-${offers}`;
    expect(
      await hub.offerRound({
        ...runner,
        workId,
        offerId,
        lifetimeMs: 10 * MINUTE,
      }),
    ).toMatchObject({ ok: true });
    const row = f.db
      .query("SELECT evidence_rev,evaluation FROM work_order WHERE work_id=?")
      .get(workId) as { evidence_rev: number; evaluation: number } | null;
    assert(row, `missing work_order for ${workId}`);
    const leaseId = `lease-${offers}`;
    const claimed = await hub.claimWork({
      ...runner,
      workId,
      offerId,
      expectedEvidenceRevision: Number(row.evidence_rev),
      evaluationGeneration: Number(row.evaluation),
      authorityGeneration: 1,
      id: `claim-${offers}`,
      idempotencyKey: `claim-${offers}`,
      leaseId,
      expiresAtMs: nowMs + 10 * MINUTE,
      nowMs,
    });
    assert(
      claimed.ok && claimed.value,
      `claim failed: ${JSON.stringify(claimed)}`,
    );
    return claimed.value;
  }

  type Claimed = Awaited<ReturnType<typeof claimNext>>;

  async function reserveAndConsumeLaunch(claimed: Claimed, prNumber = 7) {
    const reservationId = `${offers.toString(16).padStart(32, "a")}`;
    const invocationId = `${offers.toString(16).padStart(32, "b")}`;
    const effect = {
      effectKind: "launch",
      workId: claimed.workId,
      attempt: claimed.attempt,
      target: {
        ...target,
        workflow: "conflict.resolve",
        bindingAuthorityGeneration: 1,
      },
    } as const;
    expect(
      await hub.reserveEffect({
        ...runner,
        ...effect,
        leaseId: claimed.leaseId,
        authorityGeneration: 1,
        expectedEvidenceRevision: claimed.evidenceRevision,
        id: `reserve-${claimed.workId}-${claimed.attempt}`,
        idempotencyKey: `reserve-${claimed.workId}-${claimed.attempt}`,
        reservationId,
        effectDigest: canonicalDigest(effect),
        exclusiveTargets: [{ ...branch, ref: `refs/heads/change-${prNumber}` }],
        evidenceDeadlineAtMs: nowMs + 9 * MINUTE,
        nowMs,
      }),
    ).toMatchObject({ ok: true, changed: true });
    const pending = nextLink("consume-pending", reservationId, invocationId);
    const consume = {
      ...runner,
      workId: claimed.workId,
      attempt: claimed.attempt,
      leaseId: claimed.leaseId,
      authorityGeneration: 1,
      expectedEvidenceRevision: claimed.evidenceRevision,
      id: `consume-${claimed.workId}-${claimed.attempt}`,
      idempotencyKey: `consume-${claimed.workId}-${claimed.attempt}`,
      reservationId,
      invocationId,
      journalTipSeq: pending.seq,
      journalTipDigest: pending.entryDigest,
      anchorExtension: [pending],
      nowMs,
    };
    expect(await hub.consumeEffect(consume)).toMatchObject({
      ok: true,
      changed: true,
    });
    return { consume, pending, reservationId, invocationId };
  }

  async function reportMoved(
    claimed: Claimed,
    options: {
      readonly key?: string;
      readonly summary?: string;
      readonly release?: boolean;
    } = {},
  ) {
    const idKey = options.key ?? `end-${claimed.workId}-${claimed.attempt}`;
    const res = await hub.recordWorkResult({
      hostId: runner.hostId,
      id: idKey,
      idempotencyKey: idKey,
      authorityGeneration: 1,
      nowMs,
      result: {
        workId: claimed.workId,
        attempt: claimed.attempt,
        leaseId: claimed.leaseId,
        idempotencyKey: idKey,
        resultKind: "terminal",
        outcome: "failed",
        roundComparisonMoved: true,
        evidenceRevision: claimed.evidenceRevision,
        summary: options.summary ?? BASE_MOVED,
        completedAtMs: nowMs,
      },
    });
    if (options.release !== false) {
      expect(
        await hub.releaseLease({
          hostId: runner.hostId,
          workId: claimed.workId,
          attempt: claimed.attempt,
          leaseId: claimed.leaseId,
          authorityGeneration: 1,
          reason: "refused-before-launch",
          nowMs,
          id: `rel-${idKey}`,
          idempotencyKey: `rel-${idKey}`,
        }),
      ).toMatchObject({ ok: true });
    }
    return res;
  }

  async function launchAndFail(
    claimed: Claimed,
    options: {
      readonly roundComparisonMoved?: true;
      readonly prNumber?: number;
    } = {},
  ) {
    const { reservationId, invocationId } = await reserveAndConsumeLaunch(
      claimed,
      options.prNumber ?? 7,
    );
    const baseSettlement = {
      ...runner,
      workId: claimed.workId,
      attempt: claimed.attempt,
      leaseId: claimed.leaseId,
      authorityGeneration: 1,
      reservationId,
      invocationId,
      nowMs,
    };
    expect(
      await hub.settleEffect(
        {
          ...baseSettlement,
          id: `started-${claimed.workId}-${claimed.attempt}`,
          idempotencyKey: `started-${claimed.workId}-${claimed.attempt}`,
        },
        {
          resolution: "confirmed-applied",
          appliedProof: {
            kind: "launch-started",
            workerRunId: `run-${claimed.attempt}`,
            startedAtMs: nowMs,
          },
        },
      ),
    ).toMatchObject({ ok: true, state: "running" });
    expect(
      await hub.settleEffect(
        {
          ...baseSettlement,
          id: `exited-${claimed.workId}-${claimed.attempt}`,
          idempotencyKey: `exited-${claimed.workId}-${claimed.attempt}`,
        },
        {
          resolution: "confirmed-applied",
          appliedProof: {
            kind: "launch-exited",
            workerRunId: `run-${claimed.attempt}`,
            exitedAtMs: nowMs,
            exitCode: 1,
            zeroLiveProcesses: true,
          },
        },
      ),
    ).toMatchObject({ ok: true, state: "settled" });
    expect(
      await hub.recordWorkResult({
        hostId: runner.hostId,
        id: `fail-${claimed.workId}-${claimed.attempt}`,
        idempotencyKey: `fail-${claimed.workId}-${claimed.attempt}`,
        authorityGeneration: 1,
        nowMs,
        result: {
          workId: claimed.workId,
          attempt: claimed.attempt,
          leaseId: claimed.leaseId,
          idempotencyKey: `fail-${claimed.workId}-${claimed.attempt}`,
          resultKind: "terminal",
          outcome: "failed",
          evidenceRevision: claimed.evidenceRevision,
          summary: options.roundComparisonMoved ? BASE_MOVED : "agent failed",
          completedAtMs: nowMs,
          ...(options.roundComparisonMoved
            ? { roundComparisonMoved: true as const }
            : {}),
        },
      }),
    ).toMatchObject({ ok: true });
  }

  return {
    get hub() {
      return hub;
    },
    now,
    /** Time passes and nothing is read. */
    pass: (ms: number) => {
      nowMs += ms;
    },
    read,
    claimNext,
    reserveAndConsumeLaunch,
    nextLink,
    reportMoved,
    launchAndFail,
    due: () => hub.roundsToOffer("forge", "repository"),
    work: (number = 7) => hub.workItem(workIdOf(number), ["repository"]),
    async reopen(reason: "reconcile" | "restore") {
      hub[Symbol.dispose]();
      const fence = await f.anchor.readCoordinator("sample");
      if (!fence.ok) throw new Error("no fence");
      hub = await open(configured, {
        now,
        reason,
        expectedFence: fence.value,
      });
    },
    [Symbol.dispose]: () => hub[Symbol.dispose](),
  };
}

test("a conflict round refused before launch for a moved base spends no try or idle strike and re-offers on the new base", async () => {
  using f = recoveryFixture();
  using on = await openWorld(f);
  const head = sha("a");
  const base1 = sha("1");
  const base2 = sha("2");
  const base3 = sha("3");
  const base4 = sha("4");

  await on.read(7, { head, base: base1 });
  expect(on.due()).toEqual([workIdOf(7)]);

  // 1. Pre-launch refusal before setup (no launch effect at all).
  const first = await on.claimNext(7);
  expect(await on.reportMoved(first)).toMatchObject({ ok: true });

  // While the Hub still sees base1, it holds back via comparison-refused.
  await on.read(7, { head, base: base1 });
  expect(on.due()).toEqual([]);
  expect(on.work(7)).toMatchObject({
    attempt: { terminal: "failed", releasedBeforeStart: true },
    repair: { decision: { kind: "wait", reason: "comparison-refused" } },
  });
  expect(on.work(7)?.repair?.newest).toBeUndefined();

  // Once the Hub reads base2, it offers again with 0 tries spent.
  await on.read(7, { head, base: base2 });
  expect(on.due()).toEqual([workIdOf(7)]);
  expect(on.work(7)?.repair).toMatchObject({
    decision: {
      kind: "round",
      round: { task: "conflict.resolve", headSha: head, baseSha: base2 },
    },
  });
  expect(on.work(7)?.repair?.newest).toBeUndefined();

  // 2. Pre-launch refusal in beforeHandOver (launch admitted, then burned unused).
  const second = await on.claimNext(7);
  const { consume, pending, reservationId, invocationId } =
    await on.reserveAndConsumeLaunch(second);
  const burned = on.nextLink("burned-unused", reservationId, invocationId);
  expect(
    await on.hub.reconcileLocalBurn({
      ...consume,
      id: "burn-2",
      idempotencyKey: "burn-2",
      proof: attest(pending, burned, [burned]),
      publicKey: key.publicKey,
    }),
  ).toMatchObject({ ...accepted, value: { state: "confirmed-absent" } });
  expect(await on.reportMoved(second)).toMatchObject({ ok: true });

  await on.read(7, { head, base: base3 });
  expect(on.due()).toEqual([workIdOf(7)]);
  expect(on.work(7)?.attempt?.releasedBeforeStart).toBe(true);
  expect(on.work(7)?.repair?.newest).toBeUndefined();

  // 3. No idle strike: 1 launched failure on base3 + 1 pre-launch refusal on
  // base3 must NOT hit no-progress (stays comparison-refused on base3, then
  // re-offers on base4 with only 1 try counted).
  const third = await on.claimNext(7);
  await on.launchAndFail(third);
  await on.read(7, { head, base: base3 });
  expect(on.due()).toEqual([workIdOf(7)]);
  expect(on.work(7)?.repair?.newest).toEqual({
    task: "conflict.resolve",
    number: 1,
  });

  const fourth = await on.claimNext(7);
  expect(await on.reportMoved(fourth)).toMatchObject({ ok: true });
  await on.read(7, { head, base: base3 });
  expect(on.work(7)?.repair?.decision).toEqual({
    kind: "wait",
    reason: "comparison-refused",
  });
  expect(on.work(7)?.repair?.newest).toEqual({
    task: "conflict.resolve",
    number: 1,
  });

  await on.read(7, { head, base: base4 });
  expect(on.due()).toEqual([workIdOf(7)]);
  expect(on.work(7)?.repair?.newest).toEqual({
    task: "conflict.resolve",
    number: 1,
  });
});

test("pre-launch moved-base refusal holds across Hub restart, recovery restore, lost answer, and duplicate delivery", async () => {
  using f = recoveryFixture();
  using on = await openWorld(f);
  const head = sha("a");
  const base1 = sha("1");
  const base2 = sha("2");

  await on.read(7, { head, base: base1 });
  const claimed = await on.claimNext(7);

  // Hub restarts while attempt is open, before the refusal arrives.
  await on.reopen("reconcile");

  // First delivery commits the refusal.
  const first = await on.reportMoved(claimed, {
    key: "end-1",
    release: false,
  });
  expect(first).toMatchObject({ ok: true, changed: true });

  // Lost answer: exact replay under the same idempotency key.
  const replay = await on.reportMoved(claimed, {
    key: "end-1",
    release: false,
  });
  expect(replay).toMatchObject({ ok: true, changed: false });

  // Same result delivered twice under a fresh key after the attempt closed.
  const duplicate = await on.reportMoved(claimed, {
    key: "end-1-dup",
    release: true,
  });
  expect(duplicate).toMatchObject({
    ok: true,
    value: { attemptClosed: true },
  });

  // Hub restarts (reconcile) and also restores from the recovery log.
  for (const mode of ["reconcile", "restore"] as const) {
    await on.reopen(mode);
    expect(on.work(7)?.attempt).toMatchObject({
      terminal: "failed",
      releasedBeforeStart: true,
    });
    expect(on.work(7)?.repair?.newest).toBeUndefined();
  }

  await on.read(7, { head, base: base2 });
  expect(on.due()).toEqual([workIdOf(7)]);
  expect(on.work(7)?.repair?.decision).toMatchObject({
    kind: "round",
    round: { task: "conflict.resolve", headSha: head, baseSha: base2 },
  });
  expect(on.work(7)?.repair?.newest).toBeUndefined();
});

test("a launched or unsettled round counts as a try even if the host reports roundComparisonMoved", async () => {
  using f = recoveryFixture();
  using on = await openWorld(f);
  const head = sha("a");
  const base1 = sha("1");
  const base2 = sha("2");
  const base3 = sha("3");

  await on.read(7, { head, base: base1 });

  // 1. Launched round (running -> settled) claiming roundComparisonMoved counts.
  const first = await on.claimNext(7);
  await on.launchAndFail(first, { roundComparisonMoved: true });
  await on.read(7, { head, base: base2 });
  expect(on.work(7)?.attempt?.releasedBeforeStart).toBeUndefined();
  expect(on.work(7)?.repair?.newest).toEqual({
    task: "conflict.resolve",
    number: 1,
  });

  // 2. Two launched failures on the same base2 hit no-progress even when the
  // second reports roundComparisonMoved.
  const second = await on.claimNext(7);
  await on.launchAndFail(second);
  await on.read(7, { head, base: base2 });
  expect(on.due()).toEqual([workIdOf(7)]);

  const third = await on.claimNext(7);
  await on.launchAndFail(third, { roundComparisonMoved: true });
  await on.read(7, { head, base: base2 });
  expect(on.due()).toEqual([]);
  expect(on.work(7)?.repair?.decision).toEqual({
    kind: "person",
    reason: "no-progress",
  });
  expect(on.work(7)?.repair?.newest).toEqual({
    task: "conflict.resolve",
    number: 3,
  });

  // 3. An unsettled possibly-started launch is never free even if the host
  // sends roundComparisonMoved without burning the admission.
  await on.read(7, { head, base: base3 });
  expect(on.due()).toEqual([workIdOf(7)]);
  const fourth = await on.claimNext(7);
  await on.reserveAndConsumeLaunch(fourth);
  expect(await on.reportMoved(fourth)).toMatchObject({ ok: true });
  await on.read(7, { head, base: sha("4") });
  expect(on.due()).toEqual([]);
  expect(on.work(7)?.attempt?.releasedBeforeStart).toBeUndefined();
  expect(on.work(7)?.repair?.decision).toEqual({
    kind: "wait",
    reason: "unsettled",
  });
  expect(on.work(7)?.repair?.newest).toEqual({
    task: "conflict.resolve",
    number: 4,
  });
});

test("a base that moves on every offer is bounded by the unstarted streak and round limit, and one-more-round survives then stops", async () => {
  using f = recoveryFixture();
  using on = await openWorld(f);
  const head = sha("a");
  const baseAt = (index: number) => sha(String(index + 1));

  // Interleaved recovery: 2 free pre-launch refusals + 1 launched round + 2 free
  // pre-launch refusals count only the 1 launched round.
  await on.read(8, { head, base: baseAt(0) });
  for (let i = 0; i < 2; i += 1) {
    const c = await on.claimNext(8);
    expect(await on.reportMoved(c)).toMatchObject({ ok: true });
    await on.read(8, { head, base: baseAt(i + 1) });
    expect(on.work(8)?.repair?.newest).toBeUndefined();
  }
  const launched = await on.claimNext(8);
  await on.launchAndFail(launched, { prNumber: 8 });
  await on.read(8, { head, base: baseAt(3) });
  expect(on.work(8)?.repair?.newest).toEqual({
    task: "conflict.resolve",
    number: 1,
  });
  for (let i = 3; i < 5; i += 1) {
    const c = await on.claimNext(8);
    expect(await on.reportMoved(c)).toMatchObject({ ok: true });
    await on.read(8, { head, base: baseAt(i + 1) });
    expect(on.work(8)?.repair?.newest).toEqual({
      task: "conflict.resolve",
      number: 1,
    });
  }

  // Continuous base moves on every offer (PR #7): 2 free, 3rd starts counting
  // (FREE_UNSTARTED_ROUNDS = 3), 5th reaches MAX_ROUNDS = 5 -> round-limit.
  await on.read(7, { head, base: baseAt(0) });
  for (let i = 0; i < 5; i += 1) {
    expect(on.due()).toContain(workIdOf(7));
    const claimed = await on.claimNext(7);
    expect(await on.reportMoved(claimed)).toMatchObject({ ok: true });
    await on.read(7, { head, base: baseAt(i + 1) });
    if (i < 2) expect(on.work(7)?.repair?.newest).toBeUndefined();
    else
      expect(on.work(7)?.repair?.newest).toEqual({
        task: "conflict.resolve",
        number: i + 1,
      });
  }
  expect(on.due()).not.toContain(workIdOf(7));
  expect(on.work(7)?.repair?.decision).toEqual({
    kind: "person",
    reason: "round-limit",
  });

  // Person asks for one more round after attempt 5.
  const askedId = oneMoreRoundId(workIdOf(7), head, 5);
  expect(
    await on.hub.decideViewerWork("ask-one-more", (rows) => ({
      value: rows.record({
        action: "retry",
        principalId: "alice",
        principalKind: "human",
        key: "one-more-1",
        payloadDigest: "digest-1",
        requestId: "one-more-1",
        requestRevision: 1,
        workId: workIdOf(7),
        repoId: REPO,
        attempt: 5,
        arguments: { expectedInboxId: askedId },
        reason: null,
        outcome: {},
      }),
      keep: true,
    })),
  ).toEqual({ ok: true, value: undefined });

  await on.read(7, { head, base: baseAt(5) });
  expect(on.due()).toContain(workIdOf(7));

  // Attempt 6 refused pre-launch -> one-more-round still stands for base[6].
  const sixth = await on.claimNext(7);
  expect(await on.reportMoved(sixth)).toMatchObject({ ok: true });
  await on.read(7, { head, base: baseAt(6) });
  expect(on.due()).toContain(workIdOf(7));

  // A stop placed after an unlaunched moved-base refusal supersedes the
  // standing one-more-round request (MAY_PROVE_UNSTARTED), so releasing the
  // stop does not resurrect it.
  expect(
    await on.hub.recordWorkControl({
      requestId: "stop-7",
      target: workIdOf(7),
      action: "stop",
      actor: "owner",
      revision: 1,
    }),
  ).toMatchObject({ ok: true });
  f.db.query("DELETE FROM control_request WHERE request_id='stop-7'").run();
  await on.read(7, { head, base: baseAt(7) });
  expect(on.due()).not.toContain(workIdOf(7));
  expect(on.work(7)?.repair?.decision).toEqual({
    kind: "person",
    reason: "round-limit",
  });
});

test("a pending base move from a Hub merge holds back a pull request's first repair round on that base branch", async () => {
  using f = recoveryFixture();
  using on = await openWorld(f);
  const point = { id: "thread-1", revision: 1 };

  // PR #7 targets main (first round, no earlier rounds); PR #8 targets release.
  await on.read(7, {
    head: sha("a"),
    base: sha("1"),
    baseBranch: "main",
    mergeable: "MERGEABLE",
    points: [point],
  });
  await on.read(8, {
    head: sha("b"),
    base: sha("2"),
    baseBranch: "release",
    mergeable: "MERGEABLE",
    points: [point],
  });
  expect(on.due()).toEqual([workIdOf(7), workIdOf(8)]);

  // Record a Hub-published merge move on `main` without yet running
  // applyPublishedBaseMoves (the gap between work and repository commits).
  f.db
    .query(
      `INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
       VALUES ('work','publisher-base-move',?,1,?,?,?)`,
    )
    .run(
      pull.partition,
      pull.partition,
      on.now(),
      JSON.stringify({ version: 1, ref: "main" }),
    );

  // PR #7 on main waits for evidence; PR #8 on release is unaffected.
  expect(on.due()).toEqual([workIdOf(8)]);
  expect(on.work(7)?.repair?.decision).toEqual({
    kind: "wait",
    reason: "evidence",
  });

  // Closing the gap reconciles the base move; a fresh read on the new base
  // makes PR #7 due again.
  expect(
    await on.hub.reconcilePublishedBaseMoves(pull.partition),
  ).toMatchObject({ ok: true, changed: true });
  await on.read(7, {
    head: sha("a"),
    base: sha("9"),
    baseBranch: "main",
    mergeable: "MERGEABLE",
    points: [point],
  });
  expect(on.due()).toEqual([workIdOf(7), workIdOf(8)]);
});

test("a round that reports a moved base after a push or forge write counts as a try although no launch is recorded", async () => {
  using f = recoveryFixture();
  using on = await openWorld(f);
  for (const [number, kind, status] of [
    [7, "git.push", "confirmed-applied"],
    [8, "forge.write", "possibly-sent"],
  ] as const) {
    await on.read(number, { base: sha("1") });
    const claimed = await on.claimNext(number);
    f.db
      .query(
        `INSERT INTO effect(p,reservation,work_id,attempt_no,invocation,effect_kind,target_body,digest,expires_ms,status,evidence,consumed_ms)
         VALUES ('work',?,?,?,?,?,'{}','digest',?,?,'{}',?)`,
      )
      .run(
        `write-${number}`,
        claimed.workId,
        claimed.attempt,
        String(number).repeat(32),
        kind,
        on.now() + MINUTE,
        status,
        on.now(),
      );
    expect(await on.reportMoved(claimed)).toMatchObject({ ok: true });
    await on.read(number, { base: sha("2") });
    const work = on.work(number);
    expect(work?.attempt?.terminal).toBe("failed");
    expect(work?.attempt?.releasedBeforeStart).toBeUndefined();
    expect(work?.repair?.newest).toEqual({
      task: "conflict.resolve",
      number: 1,
    });
  }
});

test("a pending base move from a Hub merge also holds back a pull request's later repair round", async () => {
  using f = recoveryFixture();
  using on = await openWorld(f);
  // An agent worked in the first round of #7. A host gave that of #8 back
  // because it found the pull request held, so no agent and no counted try
  // stand between the pull request and its next round.
  await on.read(7, { base: sha("1") });
  await on.launchAndFail(await on.claimNext(7));
  await on.read(8, { base: sha("1") });
  const { workId, attempt, leaseId } = await on.claimNext(8);
  expect(
    await on.hub.releaseLease({
      hostId: runner.hostId,
      workId,
      attempt,
      leaseId,
      authorityGeneration: 1,
      reason: "source-ineligible",
      nowMs: on.now(),
      id: "release-8",
      idempotencyKey: "release-8",
    }),
  ).toMatchObject({ ok: true });
  on.pass(6 * MINUTE);
  for (const number of [7, 8]) await on.read(number, { base: sha("2") });
  const both = [workIdOf(7), workIdOf(8)];
  expect(on.due()).toEqual(both);

  const { partition } = pull;
  const move = JSON.stringify({ version: 1, ref: "main" });
  f.db
    .query(
      "INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body) VALUES ('work','publisher-base-move',?,1,?,?,?)",
    )
    .run(partition, partition, on.now(), move);
  expect(on.due()).toEqual([]);
  for (const number of [7, 8])
    expect(on.work(number)?.repair?.decision).toEqual({
      kind: "wait",
      reason: "evidence",
    });

  expect(await on.hub.reconcilePublishedBaseMoves(partition)).toMatchObject({
    ok: true,
    changed: true,
  });
  for (const number of [7, 8]) await on.read(number, { base: sha("3") });
  expect(on.due()).toEqual(both);
});
