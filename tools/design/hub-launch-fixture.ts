// Scope: the effects that measurements are drawn from in Hub storage tests: an
// attempt's launch, the push of its branch and the pull request it opens, each
// reserved, consumed and settled as a host would.
import { expect } from "bun:test";
import {
  effectDigest,
  journalGenesis,
} from "../../packages/protocol/src/effect-journal.ts";
import {
  type Delivery,
  deliveryOf,
  HOUR,
  type MeasuredHub,
} from "./hub-measurement-fixture.ts";
import { chainLink, journal, runner } from "./hub-storage-recovery-fixture.ts";
import { sha } from "./hub-storage-read-fixture.ts";

export function journalTracker() {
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

export async function settleLaunch(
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
    beforeExit,
  }: {
    workId: string;
    attempt: number;
    leaseId: string;
    reservationId: string;
    invocationId: string;
    workflow: "pickup" | "ci.repair" | "review.respond" | "followup.execute";
    startedAtMs: number;
    exitedAtMs: number;
    /** What the attempt does while it runs, such as its report. */
    beforeExit?: () => Promise<void>;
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
  await beforeExit?.();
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

type Effect = Parameters<MeasuredHub["hub"]["reserveEffect"]>[0];

/** Reserve, consume and settle one effect of an attempt as applied. */
async function applied(
  m: MeasuredHub,
  nextLink: ReturnType<typeof journalTracker>,
  base: typeof runner & {
    readonly authorityGeneration: number;
    readonly workId: string;
    readonly attempt: number;
    readonly leaseId: string;
    readonly reservationId: string;
    readonly invocationId: string;
  },
  effect: Pick<Effect, "effectKind" | "target">,
  appliedProof: Record<string, unknown>,
  {
    key,
    atMs,
    patchDigest,
  }: { key: string; atMs: number; patchDigest?: string },
) {
  const { workId, attempt, reservationId, invocationId } = base;
  expect(
    await m.hub.reserveEffect({
      ...base,
      ...effect,
      id: `wire-res-${key}`,
      idempotencyKey: `res:${key}`,
      effectDigest: effectDigest({ ...effect, workId, attempt }),
      expectedEvidenceRevision: attempt,
      evidenceDeadlineAtMs: atMs + 2 * HOUR,
      nowMs: atMs,
    } as Effect),
  ).toMatchObject({ ok: true });
  expect(
    await m.hub.consumeEffect({
      ...base,
      ...nextLink(reservationId, invocationId),
      id: `wire-con-${key}`,
      ...(patchDigest ? { patchDigest } : {}),
      expectedEvidenceRevision: attempt,
      nowMs: atMs,
    }),
  ).toMatchObject({ ok: true });
  const settled = await m.hub.settleEffect(
    {
      ...base,
      id: `wire-set-${key}`,
      idempotencyKey: `settle:${key}`,
      nowMs: atMs,
    },
    { resolution: "confirmed-applied", appliedProof } as Parameters<
      MeasuredHub["hub"]["settleEffect"]
    >[1],
  );
  expect(settled.ok).toBe(true);
}

/** An attempt pushes its branch and opens pull request `number` from it. */
export async function openPull(
  m: MeasuredHub,
  nextLink: ReturnType<typeof journalTracker>,
  work: Delivery,
  {
    attempt,
    number,
    atMs,
    digit,
  }: { attempt: number; number: number; atMs: number; digit: string },
) {
  const branch = `${work.workId}-${attempt}`;
  const patchDigest = `sha256:${digit.repeat(64)}`;
  const base = (part: string) => ({
    ...runner,
    authorityGeneration: 1,
    workId: work.workId,
    attempt,
    leaseId: work.leaseId,
    reservationId: `${digit.repeat(31)}${part}`,
    invocationId: `${part.repeat(31)}${digit}`,
  });
  await applied(
    m,
    nextLink,
    base("1"),
    {
      effectKind: "git.push",
      target: {
        repo: work.repo,
        branch,
        expectedHeadSha: null,
        expectedNewHeadSha: sha("a"),
        patchDigest,
        bindingAuthorityGeneration: 1,
      },
    },
    {
      kind: "git-push-applied",
      observedCommitSha: sha("a"),
      observedAtMs: atMs,
    },
    { key: `push-${branch}`, atMs, patchDigest },
  );
  await applied(
    m,
    nextLink,
    base("2"),
    {
      effectKind: "forge.write",
      target: {
        action: "pr-open",
        repo: work.repo,
        baseBranch: "main",
        headBranch: branch,
        titleDigest: `sha256:${"b".repeat(64)}`,
        bodyDigest: `sha256:${"c".repeat(64)}`,
        bindingAuthorityGeneration: 1,
      },
    },
    {
      kind: "forge-write-applied",
      forgeRecordId: String(number),
      pullRequest: {
        repo: work.repo,
        headBranch: branch,
        baseBranch: "main",
        headCommitSha: sha("a"),
      },
      observedAtMs: atMs,
    },
    { key: `open-${branch}`, atMs },
  );
}

/** Merges a pull request, which an attempt was launched for `hours` before. */
export function merging(m: MeasuredHub) {
  const nextLink = journalTracker();
  return async (
    of: Delivery,
    prNumber: number,
    mergedAtMs: number,
    hours?: number,
    on: readonly Delivery[] = [of],
  ) => {
    const pull = { ...of.pull, target: JSON.stringify(["pull", prNumber]) };
    m.clock.ms = mergedAtMs - (hours ?? 0) * HOUR;
    await m.readPull({ ...of, pull }, { prNumber });
    if (hours !== undefined) {
      const lease = prNumber.toString(16).padStart(32, "0");
      const work = deliveryOf(
        `pull:forge:${of.repositoryId}:${prNumber}`,
        of.repositoryId,
        "d",
      );
      await m.startAttempt({ ...work, leaseId: lease }, 1, [
        pull,
        ...on.filter((other) => other !== of).map((other) => other.pull),
      ]);
      await settleLaunch(m, nextLink, {
        workId: work.workId,
        attempt: 1,
        leaseId: lease,
        reservationId: (prNumber + 0x1000).toString(16).padStart(32, "0"),
        invocationId: (prNumber + 0x2000).toString(16).padStart(32, "0"),
        workflow: "ci.repair",
        startedAtMs: m.clock.ms,
        exitedAtMs: mergedAtMs,
      });
    }
    m.clock.ms = mergedAtMs;
    await m.readPull(
      { ...of, pull },
      {
        prNumber,
        state: "merged",
        landed: {
          eventId: "merge",
          revision: 1,
          occurredAtMs: mergedAtMs,
          beforeSha: sha("b"),
          afterSha: sha("e"),
        },
      },
    );
  };
}
