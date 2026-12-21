// Scope: late launch proofs reconcile already-settled cycle-time-ms (day and
// month) and attempt-duration-ms totals without losing data integrity.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import {
  effectDigest,
  journalGenesis,
} from "../../packages/protocol/src/effect-journal.ts";
import {
  ALPHA,
  BETA,
  DAY_ONE,
  deliveryOf,
  HOUR,
  NOON,
  startedHub,
} from "./hub-measurement-fixture.ts";
import {
  chainLink,
  journal,
  recoveryFixture,
  runner,
} from "./hub-storage-recovery-fixture.ts";
import { sha } from "./hub-storage-read-fixture.ts";

test("late launch proof reconciles settled cycle-time-ms day and month totals", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const reader = await m.grantReader(["owner/repository"]);
  let seq = 0;
  let digest = journalGenesis(journal);

  // PR #7 was claimed on DAY_ONE (launch reserved/consumed, not yet settled)
  // and merged at NOON + 4h; DAY_ONE and January settle BEFORE the late launch
  // proof arrives.
  const pullWork = deliveryOf("pull:forge:repository:7", "repository", "d");
  await m.startAttempt(pullWork, 1, [ALPHA.pull]);
  const launchBase = {
    ...runner,
    authorityGeneration: 1,
    workId: pullWork.workId,
    attempt: 1,
    leaseId: pullWork.leaseId,
    reservationId: "1".repeat(32),
    invocationId: "2".repeat(32),
  };
  const launchTarget = {
    workflow: "ci.repair",
    model: "model-a",
    workspaceDigest: `sha256:${"1".repeat(64)}`,
    bindingAuthorityGeneration: 1,
  } as const;
  expect(
    await m.hub.reserveEffect({
      ...launchBase,
      id: "wire-res-late",
      idempotencyKey: "res:late-launch",
      effectKind: "launch",
      target: launchTarget,
      effectDigest: effectDigest({
        effectKind: "launch",
        workId: pullWork.workId,
        attempt: 1,
        target: launchTarget,
      }),
      expectedEvidenceRevision: 1,
      evidenceDeadlineAtMs: Date.UTC(2026, 2, 1),
      nowMs: NOON + HOUR,
    }),
  ).toMatchObject({ ok: true });
  const link = chainLink(
    seq + 1,
    digest,
    "consume-pending",
    "1".repeat(32),
    "2".repeat(32),
  );
  seq = link.seq;
  digest = link.entryDigest;
  expect(
    await m.hub.consumeEffect({
      ...launchBase,
      journalTipSeq: link.seq,
      journalTipDigest: link.entryDigest,
      anchorExtension: [link],
      id: "wire-con-late",
      expectedEvidenceRevision: 1,
      nowMs: NOON + HOUR,
    }),
  ).toMatchObject({ ok: true });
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
  m.clock.ms = Date.UTC(2026, 1, 2, 12, 0, 0);
  await m.settle();
  const monthStart = Date.UTC(2026, 0, 1, 0, 0, 0);
  const readCycle = (resolution: "day" | "month", startMs: number) => {
    const out = m.hub.measurementTotals(reader, {
      resolution,
      startMs,
      measure: "cycle-time-ms",
    });
    assert(out.ok);
    return out.groups.map((g) => g.value);
  };
  expect(readCycle("day", DAY_ONE)).toEqual([{ kind: "absent", missing: 1 }]);
  expect(readCycle("month", monthStart)).toEqual([
    { kind: "absent", missing: 1 },
  ]);

  // Late launch proof arrives; repo upkeep reconciles BOTH day and month.
  expect(
    await m.hub.settleEffect(
      {
        ...launchBase,
        id: "wire-run-late",
        idempotencyKey: "run:late-launch",
        nowMs: m.clock.ms,
      },
      {
        resolution: "confirmed-applied",
        appliedProof: {
          kind: "launch-started",
          workerRunId: "worker-late-1",
          startedAtMs: NOON + HOUR,
        },
      },
    ),
  ).toMatchObject({ ok: true });
  await m.settle();
  expect(readCycle("day", DAY_ONE)).toEqual([
    expect.objectContaining({
      kind: "measured",
      count: 1,
      total: 3 * HOUR,
      missing: 0,
    }),
  ]);
  expect(readCycle("month", monthStart)).toEqual([
    expect.objectContaining({
      kind: "measured",
      count: 1,
      total: 3 * HOUR,
      missing: 0,
    }),
  ]);
});

test("cycle-time-ms carries contributing cross-repo launch boundary and withholds from narrowed viewers", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const both = await m.grantReader(["owner/repository", "owner/other"]);
  // Claim PR #7 on ALPHA with inputs spanning BOTH ALPHA and BETA.
  const pullWork = deliveryOf("pull:forge:repository:7", "repository", "d");
  await m.startAttempt(pullWork, 1, [ALPHA.pull, BETA.pull]);
  const launchBase = {
    ...runner,
    authorityGeneration: 1,
    workId: pullWork.workId,
    attempt: 1,
    leaseId: pullWork.leaseId,
    reservationId: "5".repeat(32),
    invocationId: "6".repeat(32),
  };
  const launchTarget = {
    workflow: "ci.repair",
    model: "model-a",
    workspaceDigest: `sha256:${"2".repeat(64)}`,
    bindingAuthorityGeneration: 1,
  } as const;
  expect(
    await m.hub.reserveEffect({
      ...launchBase,
      id: "wire-res-cross-cycle",
      idempotencyKey: "res:cross-cycle",
      effectKind: "launch",
      target: launchTarget,
      effectDigest: effectDigest({
        effectKind: "launch",
        workId: pullWork.workId,
        attempt: 1,
        target: launchTarget,
      }),
      expectedEvidenceRevision: 1,
      evidenceDeadlineAtMs: NOON + 4 * HOUR,
      nowMs: NOON + HOUR,
    }),
  ).toMatchObject({ ok: true });
  const link = chainLink(
    1,
    journalGenesis(journal),
    "consume-pending",
    "5".repeat(32),
    "6".repeat(32),
  );
  expect(
    await m.hub.consumeEffect({
      ...launchBase,
      journalTipSeq: link.seq,
      journalTipDigest: link.entryDigest,
      anchorExtension: [link],
      id: "wire-con-cross-cycle",
      expectedEvidenceRevision: 1,
      nowMs: NOON + HOUR,
    }),
  ).toMatchObject({ ok: true });
  expect(
    await m.hub.settleEffect(
      {
        ...launchBase,
        id: "wire-run-cross-cycle",
        idempotencyKey: "run:cross-cycle",
        nowMs: NOON + HOUR,
      },
      {
        resolution: "confirmed-applied",
        appliedProof: {
          kind: "launch-started",
          workerRunId: "worker-cross-1",
          startedAtMs: NOON + HOUR,
        },
      },
    ),
  ).toMatchObject({ ok: true });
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

  const wide = m.hub.measurementTotals(both, {
    resolution: "day",
    startMs: DAY_ONE,
    measure: "cycle-time-ms",
  });
  assert(wide.ok);
  expect(wide.groups.map((g) => g.value)).toEqual([
    expect.objectContaining({
      kind: "measured",
      count: 1,
      total: 3 * HOUR,
      missing: 0,
    }),
  ]);

  const onlyAlpha = await m.grantReader(["owner/repository"]);
  const narrowed = m.hub.measurementTotals(onlyAlpha, {
    resolution: "day",
    startMs: DAY_ONE,
    measure: "cycle-time-ms",
  });
  assert(narrowed.ok);
  expect(narrowed.groups.map((g) => g.value)).toEqual([{ kind: "withheld" }]);
});
