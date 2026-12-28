// Scope: late launch proofs reconcile already-settled cycle-time-ms (day and
// month) and attempt-duration-ms totals without losing data integrity.
import { strict as assert } from "node:assert";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { cycleUpkeep } from "../../packages/hub/src/storage/measurement/cycle-upkeep.ts";
import {
  effectDigest,
  journalGenesis,
} from "../../packages/protocol/src/effect-journal.ts";
import {
  ALPHA,
  BETA,
  DAY,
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

type Started = Awaited<ReturnType<typeof startedHub>>;

async function reserveAndConsumeLaunch(
  m: Started,
  opts: {
    work: ReturnType<typeof deliveryOf>;
    tag: string;
    reservationId: string;
    invocationId: string;
    workspaceDigit: string;
    deadlineMs: number;
    nowMs: number;
  },
) {
  const launchBase = {
    ...runner,
    authorityGeneration: 1,
    workId: opts.work.workId,
    attempt: 1,
    leaseId: opts.work.leaseId,
    reservationId: opts.reservationId,
    invocationId: opts.invocationId,
  };
  const launchTarget = {
    workflow: "ci.repair",
    model: "model-a",
    workspaceDigest: `sha256:${opts.workspaceDigit.repeat(64)}`,
    bindingAuthorityGeneration: 1,
  } as const;
  expect(
    await m.hub.reserveEffect({
      ...launchBase,
      id: `wire-res-${opts.tag}`,
      idempotencyKey: `res:${opts.tag}`,
      effectKind: "launch",
      target: launchTarget,
      effectDigest: effectDigest({
        effectKind: "launch",
        workId: opts.work.workId,
        attempt: 1,
        target: launchTarget,
      }),
      expectedEvidenceRevision: 1,
      evidenceDeadlineAtMs: opts.deadlineMs,
      nowMs: opts.nowMs,
    }),
  ).toMatchObject({ ok: true });
  const link = chainLink(
    1,
    journalGenesis(journal),
    "consume-pending",
    opts.reservationId,
    opts.invocationId,
  );
  expect(
    await m.hub.consumeEffect({
      ...launchBase,
      journalTipSeq: link.seq,
      journalTipDigest: link.entryDigest,
      anchorExtension: [link],
      id: `wire-con-${opts.tag}`,
      expectedEvidenceRevision: 1,
      nowMs: opts.nowMs,
    }),
  ).toMatchObject({ ok: true });
  return launchBase;
}

async function settleLaunchStarted(
  m: Started,
  launchBase: Awaited<ReturnType<typeof reserveAndConsumeLaunch>>,
  opts: {
    tag: string;
    workerRunId: string;
    startedAtMs: number;
    nowMs: number;
  },
) {
  expect(
    await m.hub.settleEffect(
      {
        ...launchBase,
        id: `wire-run-${opts.tag}`,
        idempotencyKey: `run:${opts.tag}`,
        nowMs: opts.nowMs,
      },
      {
        resolution: "confirmed-applied",
        appliedProof: {
          kind: "launch-started",
          workerRunId: opts.workerRunId,
          startedAtMs: opts.startedAtMs,
        },
      },
    ),
  ).toMatchObject({ ok: true });
}

function readCycle(
  m: Started,
  reader: Awaited<ReturnType<Started["grantReader"]>>,
  resolution: "day" | "month",
  startMs: number,
) {
  const out = m.hub.measurementTotals(reader, {
    resolution,
    startMs,
    measure: "cycle-time-ms",
  });
  assert(out.ok);
  return out.groups.map((g) => g.value);
}

test.each([false, true])(
  "late launch proof reconciles settled cycle times (upkeep ran before merge: %s)",
  async (warm) => {
    using f = recoveryFixture();
    const m = await startedHub(f);
    using _hub = m.hub;
    const reader = await m.grantReader(["owner/repository"]);

    // PR #7 was claimed on DAY_ONE (launch reserved/consumed, not yet settled)
    // and merged at NOON + 4h; DAY_ONE and January settle BEFORE the late launch
    // proof arrives.
    const pullWork = deliveryOf("pull:forge:repository:7", "repository", "d");
    await m.startAttempt(pullWork, 1, [ALPHA.pull]);
    const launchBase = await reserveAndConsumeLaunch(m, {
      work: pullWork,
      tag: "late-launch",
      reservationId: "1".repeat(32),
      invocationId: "2".repeat(32),
      workspaceDigit: "1",
      deadlineMs: Date.UTC(2026, 2, 1),
      nowMs: NOON + HOUR,
    });
    if (warm) {
      await m.readPull(ALPHA, { state: "open" });
      m.clock.ms = NOON + 2 * HOUR;
      await m.settle();
    }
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
    expect(readCycle(m, reader, "day", DAY_ONE)).toEqual([
      { kind: "absent", missing: 1 },
    ]);
    expect(readCycle(m, reader, "month", monthStart)).toEqual([
      { kind: "absent", missing: 1 },
    ]);

    // Late launch proof arrives; repo upkeep reconciles BOTH day and month.
    await settleLaunchStarted(m, launchBase, {
      tag: "late-launch",
      workerRunId: "worker-late-1",
      startedAtMs: NOON + HOUR,
      nowMs: m.clock.ms,
    });
    await m.settle();
    const expected = [
      expect.objectContaining({
        kind: "measured",
        count: 1,
        total: 3 * HOUR,
        missing: 0,
      }),
    ];
    expect(readCycle(m, reader, "day", DAY_ONE)).toEqual(expected);
    expect(readCycle(m, reader, "month", monthStart)).toEqual(expected);
  },
);

test("cycle-time-ms carries contributing cross-repo launch boundary and withholds from narrowed viewers", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const both = await m.grantReader(["owner/repository", "owner/other"]);
  // Claim PR #7 on ALPHA with inputs spanning BOTH ALPHA and BETA.
  const pullWork = deliveryOf("pull:forge:repository:7", "repository", "d");
  await m.startAttempt(pullWork, 1, [ALPHA.pull, BETA.pull]);
  const launchBase = await reserveAndConsumeLaunch(m, {
    work: pullWork,
    tag: "cross-cycle",
    reservationId: "5".repeat(32),
    invocationId: "6".repeat(32),
    workspaceDigit: "2",
    deadlineMs: NOON + 4 * HOUR,
    nowMs: NOON + HOUR,
  });
  await settleLaunchStarted(m, launchBase, {
    tag: "cross-cycle",
    workerRunId: "worker-cross-1",
    startedAtMs: NOON + HOUR,
    nowMs: NOON + HOUR,
  });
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

  expect(readCycle(m, both, "day", DAY_ONE)).toEqual([
    expect.objectContaining({
      kind: "measured",
      count: 1,
      total: 3 * HOUR,
      missing: 0,
    }),
  ]);

  const onlyAlpha = await m.grantReader(["owner/repository"]);
  expect(readCycle(m, onlyAlpha, "day", DAY_ONE)).toEqual([
    { kind: "withheld" },
  ]);
});

test("reconciling cycle times reads the openings once and no checks, however many merges are kept", async () => {
  using f = recoveryFixture();
  using _hub = (await startedHub(f)).hub;
  const { partition } = ALPHA.pull;
  const insert = f.db.query(
    `INSERT INTO observation(p,source,event_id,revision,binding,occurred_ms,observed_ms,coverage,details)
      VALUES (?,'forge-landed',?,1,?,?,?,'complete','{"landed":{},"version":1}')`,
  );
  for (const number of [11, 12, 13, 14]) {
    const target = `["pull",${number}]`;
    const atMs = DAY_ONE + (number % 2) * DAY + HOUR;
    insert.run(
      partition,
      JSON.stringify([target, "merge"]),
      target,
      atMs,
      atMs,
    );
  }
  f.db
    .query("INSERT INTO measurement_progress(p,day_ms,month_ms) VALUES (?,?,0)")
    .run(partition, DAY_ONE + 2 * DAY);
  using client = new Database(f.config.databasePath, { safeIntegers: true });
  const queries: string[] = [];
  const tx = drizzle(client, {
    logger: { logQuery: (query) => queries.push(query) },
  });

  const cycles = cycleUpkeep();
  for (let step = 0; step < 10; step++) {
    if (!cycles.advance(tx, partition, DAY_ONE + 2 * DAY + HOUR)) break;
    expect(step).toBeLessThan(9);
  }
  const reading = (words: string) =>
    queries.filter((query) => query.includes(words)).length;
  expect(reading("'pr-open'")).toBe(1);
  expect(reading("o.source='ci'")).toBe(0);
  queries.length = 0;
  expect(cycles.advance(tx, partition, DAY_ONE + 2 * DAY + HOUR)).toBe(false);
  expect(queries).toHaveLength(1);
});
