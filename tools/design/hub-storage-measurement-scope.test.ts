// Who may read a measurement: only a person whose current grant covers all the
// work behind it, also on a Hub restored from a copy that is older than the
// narrowing or the purge.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { recoverHubStorage } from "../../packages/hub/src/storage/index.ts";
import {
  ALPHA,
  BETA,
  claimOf,
  confirmedOf,
  DAY,
  DAY_ONE,
  type Delivery,
  digest,
  DOLLAR,
  figures,
  helpersOf,
  HOUR,
  lineOf,
  MEASUREMENT_TABLES,
  type MeasuredHub,
  MONTH_ONE,
  NOON,
  type Reader,
  REPOSITORIES,
  rowOf,
  rows,
  runOf,
  startedHub,
  totals,
  usageOf,
} from "./hub-measurement-fixture.ts";
import { accepted } from "./hub-storage-fixture.ts";
import {
  type Fixture,
  recoveryFixture,
  runner,
} from "./hub-storage-recovery-fixture.ts";
import { sha } from "./hub-storage-read-fixture.ts";

const BOTH = ["owner/repository", "owner/other"];
const NARROW = ["owner/repository"];

const measure = (m: MeasuredHub, work: Delivery, chargeId: string) =>
  m.report(work, {
    usage: usageOf(lineOf()),
    executionMeta: {
      procedure: "implement",
      model: "model-a",
      exitCode: 0,
      durationMs: work === ALPHA ? 60_000 : 120_000,
      appliedContextBundles: [
        {
          bundleId: "beta-rules",
          repoId: BETA.repo,
          commitSha: sha("d"),
          digest: digest("5"),
        },
      ],
    },
    runEvidence: runOf(`${work.workId}-run`, {
      charges: [claimOf(chargeId)],
    }),
  });

/** Work in both repositories, and one person who may read both. The first issue
 * waits for the second, and its run applies rules of the second repository.
 * Nobody may learn either from a row about the first. */
async function twoRepositories(f: Fixture) {
  const m = await startedHub(f);
  await m.readIssue(ALPHA, {
    title: "Waits for beta",
    blockedBy: [
      {
        trackerInstanceId: "tracker",
        namespace: "team",
        issueId: "beta",
        issueKey: "beta",
      },
    ],
  });
  await measure(m, ALPHA, "alpha-charge");
  await measure(m, BETA, "beta-charge");
  for (const [work, id] of [
    [ALPHA, "alpha-charge"],
    [BETA, "beta-charge"],
  ] as const)
    expect(await m.hub.confirmCharge(confirmedOf(work, claimOf(id)))).toEqual(
      accepted,
    );
  return { m, wide: await m.grantReader(BOTH) };
}

/** A copy of the database as it is now, as a backup makes it. */
function copy(f: Fixture, name: string) {
  const path = join(f.dir, name);
  f.db.query("VACUUM INTO ?").run(path);
  return path;
}

async function restored(f: Fixture, databasePath: string, m: MeasuredHub) {
  const fence = m.hub.fence;
  await m.hub.stop();
  const hub = await recoverHubStorage(
    { ...f.config, databasePath },
    {
      log: f.anchor,
      coordinator: f.anchor,
      expectedFence: fence,
      reason: "restore",
      now: () => m.clock.ms,
    },
  );
  if (!hub.ok) assert.fail(hub.code);
  return helpersOf(hub.value, m.clock);
}

const spend = (m: MeasuredHub, reader: Reader) =>
  figures(m, reader, "confirmed-spend");
const dollars = (count: number) => [
  { currency: "USD", total: count * DOLLAR, count },
];

/** Nothing the reader can ask for may name the other repository's work. */
function showsOnlyAlpha(m: MeasuredHub, reader: Reader) {
  const answers = [
    rows(m, reader),
    rows(m, reader, ALPHA.pull.partition),
    rows(m, reader, BETA.pull.partition),
    rows(m, reader, BETA.issue.partition),
    totals(m, reader, "input-tokens"),
  ];
  expect(JSON.stringify(answers)).toContain("alpha-run");
  expect(JSON.stringify(answers)).toContain('"state":"Todo"');
  expect(JSON.stringify(answers)).not.toContain("beta");
  expect(rowOf(rows(m, reader), "run")).toMatchObject({
    run: { bundles: { kind: "measured", items: [], hidden: 1 } },
  });
  expect(spend(m, reader)).toEqual(dollars(1));
}

test("a narrowed grant hides the removed scope in rows and totals at once", async () => {
  using f = recoveryFixture();
  const { m, wide } = await twoRepositories(f);
  using hub = m.hub;
  expect(spend(m, wide)).toEqual(dollars(2));
  for (const seen of ["beta-run", "beta-rules"])
    expect(JSON.stringify(rows(m, wide))).toContain(seen);
  f.db.run(`INSERT INTO query_snapshot
      VALUES ('work','person',${wide.grantRevision},'digest','cli','measure','query',1,'[]',9)`);
  f.db.run("INSERT INTO query_row VALUES ('work',1,'a','b','beta')");

  const narrow = await m.grantReader(NARROW);
  const query = {
    resolution: "day",
    startMs: DAY_ONE,
    measure: "confirmed-spend",
  } as const;
  expect(hub.measurementTotals(wide, query)).toEqual({
    ok: false,
    code: "grant-stale",
  });
  expect(hub.hostMetrics24h(wide, runner.hostId)).toEqual({
    ok: false,
    code: "grant-stale",
  });
  showsOnlyAlpha(m, narrow);
  expect(hub.measurementTotals(narrow, query)).toMatchObject({
    covers: NARROW,
  });
  for (const table of ["query_snapshot", "query_row"])
    expect(f.db.query(`SELECT * FROM ${table}`).all()).toEqual([]);

  // Stored totals answer within the same bounds as the evidence did.
  m.clock.ms += DAY;
  await m.settle();
  showsOnlyAlpha(m, narrow);
});

test("a grant that ended, or that does not cover work, reads nothing", async () => {
  using f = recoveryFixture();
  const { m } = await twoRepositories(f);
  using hub = m.hub;
  const query = { partition: "work", fromMs: 0, toMs: NOON + DAY, limit: 10 };
  // A grant for something else than the work itself reads nothing either.
  const other = await m.grantReader(BOTH, ["health.read"]);
  expect(hub.measurementRows(other, query)).toEqual({
    ok: false,
    code: "outside-scope",
  });
  const wide = await m.grantReader(BOTH);
  expect(hub.measurementRows(wide, query).ok).toBe(true);
  const outcome = await hub.revokeViewer("person", "admin");
  expect(outcome.ok).toBe(true);
  expect(hub.measurementRows(wide, query)).toEqual({
    ok: false,
    code: "grant-stale",
  });
});

test("a total that rests on hidden work is withheld and not made smaller", async () => {
  using f = recoveryFixture();
  const { m } = await twoRepositories(f);
  using _hub = m.hub;
  // This work order now acts on both repositories.
  f.db.run("UPDATE attempt SET terminal='completed' WHERE work_id='alpha'");
  await m.startAttempt({ ...ALPHA, leaseId: "c".repeat(32) }, 2, [
    ALPHA.pull,
    BETA.pull,
  ]);
  const narrow = await m.grantReader(NARROW);
  expect(figures(m, narrow, "input-tokens")).toEqual([{ kind: "withheld" }]);
  expect(JSON.stringify(rows(m, narrow))).not.toContain("alpha-run");
  const wide = await m.grantReader(BOTH);
  expect(figures(m, wide, "input-tokens")).toMatchObject([
    { total: 200, count: 2 },
  ]);
});

test("a copy from before a narrowing still denies what it removed", async () => {
  using f = recoveryFixture();
  const { m, wide } = await twoRepositories(f);
  m.clock.ms += DAY;
  await m.settle();
  const backup = copy(f, "before-narrowing.sqlite");
  const narrow = await m.grantReader(NARROW);
  const old = await restored(f, backup, m);
  using hub = old.hub;
  expect(
    hub.measurementTotals(wide, {
      resolution: "day",
      startMs: DAY_ONE,
      measure: "confirmed-spend",
    }),
  ).toEqual({ ok: false, code: "grant-stale" });
  showsOnlyAlpha(old, narrow);
});

test("a purge ends rows, days and months, also on a copy from before it", async () => {
  using f = recoveryFixture();
  const { m, wide } = await twoRepositories(f);
  m.clock.ms = DAY_ONE + 25 * DAY;
  await m.settle();
  const month = (hub: MeasuredHub) =>
    figures(hub, wide, "confirmed-spend", MONTH_ONE, "month");
  expect(month(m)).toEqual(dollars(2));
  const backup = copy(f, "before-purge.sqlite");
  const [, other] = REPOSITORIES;
  assert(other, "expected the second repository");
  expect(await m.hub.purgeMeasurements(other)).toEqual(accepted);

  const gone = { kind: "withdrawn", atMs: m.clock.ms };
  const denied = (hub: MeasuredHub) => {
    expect(JSON.stringify(rows(hub, wide))).not.toContain("beta-run");
    expect(spend(hub, wide)).toEqual([{ currency: "USD", ...gone }]);
    expect(month(hub)).toEqual([{ currency: "USD", ...gone }]);
  };
  denied(m);
  const old = await restored(f, backup, m);
  using _hub = old.hub;
  denied(old);

  // Upkeep removes the rows. The withdrawn totals say nothing about them.
  await old.settle();
  denied(old);
  const copied = JSON.stringify(
    MEASUREMENT_TABLES.map((table) => tableOf(backup, f, table)),
  );
  expect(copied).not.toContain("beta-run");
  expect(copied).not.toContain("beta-charge");
  expect(copied).toContain("alpha-run");

  // The host sends the purged result again, and it stays gone.
  expect(await measure(old, BETA, "beta-charge")).toEqual({
    ok: true,
    changed: false,
  });
  expect(
    await old.hub.confirmCharge(confirmedOf(BETA, claimOf("beta-charge"))),
  ).toEqual({ ok: false, code: "evidence-purged" });
  denied(old);
});

function tableOf(databasePath: string, f: Fixture, table: string) {
  f.db.query("ATTACH ? AS copied").run(databasePath);
  try {
    return f.db
      .query(`SELECT * FROM copied.${table}`)
      .values()
      .map((row) => JSON.stringify(row))
      .sort();
  } finally {
    f.db.run("DETACH copied");
  }
}

test("replay of the log makes every measurement table again", async () => {
  using f = recoveryFixture();
  const { m } = await twoRepositories(f);
  const backup = copy(f, "before-upkeep.sqlite");
  await m.readPull(ALPHA, {
    state: "merged",
    landed: {
      eventId: "landed",
      revision: 1,
      occurredAtMs: NOON + HOUR,
      beforeSha: sha("b"),
      afterSha: sha("e"),
    },
  });
  await m.hub.recordReviewPage({
    sourceInstanceId: "forge",
    repositoryId: "repository",
    prNumber: 7,
    observedAtMs: NOON,
    threads: [{ threadId: "thread", threadRevision: 1, resolved: true }],
  });
  m.clock.ms = DAY_ONE + 45 * DAY;
  await m.settle();
  await m.hub.stop();
  const live = MEASUREMENT_TABLES.map((table) => [
    table,
    tableOf(f.config.databasePath, f, table),
  ]);
  expect(JSON.stringify(live)).toContain("forge-landed");
  const old = await restored(f, backup, m);
  using _hub = old.hub;
  expect(
    MEASUREMENT_TABLES.map((table) => [table, tableOf(backup, f, table)]),
  ).toEqual(live);
});

const status = (hostSampleSeq: number, sampledAtMs: number, free: number) =>
  ({
    kind: "host.status",
    v: 1,
    id: `status-${hostSampleSeq}`,
    payload: {
      hostSampleSeq,
      sampledAtMs,
      availableSlots: free,
      totalSlots: 4,
      activeAttempts: 4 - free,
      degraded: false,
    },
  }) as const;

test("a host's last day is complete or it is empty", async () => {
  using f = recoveryFixture();
  const { m, wide } = await twoRepositories(f);
  using hub = m.hub;
  const metrics = (reader: Reader) => hub.hostMetrics24h(reader, runner.hostId);
  // Nobody has said how many of its slots were used.
  expect(metrics(wide)).toEqual({ ok: true, metrics: null });

  const partition = `host:${runner.hostId}`;
  expect(await hub.addPartition(partition)).toEqual(accepted);
  expect(
    await hub.recordDirectoryGrant({
      subject: runner.hostId,
      revision: 2,
      incarnation: runner.boot,
      enabled: true,
      expiresAtMs: NOON + 100 * DAY,
      scopeDigest: "scope",
      scope: ["target"],
      destinations: ["work", partition],
      actor: "admin",
      recordedAtMs: NOON,
    }),
  ).toEqual(accepted);
  expect((await hub.propagateGrant(runner.hostId)).ok).toBe(true);
  const sender = { ...runner, grantRevision: 2 };
  for (const [seq, free] of [
    [1, 4],
    [2, 1],
  ] as const)
    expect(
      await hub.recordHostStatus(sender, status(seq, NOON - HOUR + seq, free)),
    ).toEqual(accepted);
  expect(metrics(wide)).toEqual({
    ok: true,
    metrics: {
      completedAttempts: 2,
      failedAttempts: 0,
      abortedAttempts: 0,
      medianAttemptDurationMs: 90_000,
      slotUtilizationPct: 37.5,
      tokenSummary: { inputTokens: 200, outputTokens: 20 },
    },
  });
  // A reader who may not see one of the attempts is told nothing.
  const narrow = await m.grantReader(NARROW);
  expect(metrics(narrow)).toEqual({ ok: true, metrics: null });
});
