// Who may read a measurement: only a person whose current grant covers all the
// work behind it, also on a Hub restored from a copy that is older than the
// narrowing or the purge.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { copyPaced } from "../../packages/hub/src/storage/copy.ts";
import {
  recoverHubStorage,
  repoPartition,
} from "../../packages/hub/src/storage/index.ts";
import {
  encodeStats,
  ofValue,
} from "../../packages/hub/src/storage/measurement/stats.ts";
import {
  ALPHA,
  BETA,
  claimOf,
  confirmedOf,
  DAY,
  DAY_ONE,
  type Delivery,
  deliveryOf,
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
import { accepted, databaseAt, onPostgres } from "./hub-storage-fixture.ts";
import {
  type Fixture,
  recoveryFixture,
  runner,
} from "./hub-storage-recovery-fixture.ts";
import { sha } from "./hub-storage-read-fixture.ts";

const BOTH = ["owner/repository", "owner/other"];
const NARROW = ["owner/repository"];
const COLLIDING_PARTITION = repoPartition("another-forge", ALPHA.repositoryId);

function withForgeBindings(reader: Reader): Reader {
  return {
    ...reader,
    repositories: [ALPHA, BETA].map(({ repositoryId, repo, pull }) => ({
      repositoryId,
      repoId: repo,
      workPartition: pull.partition,
    })),
  };
}
/** The dimensions of every token line here. */
const ALL_TOKENS = {
  provider: "anthropic",
  model: "model-a",
  stage: "implement",
};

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

/** A second attempt of the first work order that acts on both repositories. */
async function onBoth(m: MeasuredHub) {
  const joint = { ...ALPHA, leaseId: "c".repeat(32) };
  await m.startAttempt(joint, 2, [ALPHA.pull, BETA.pull]);
  await m.report(joint, {
    attempt: 2,
    usage: usageOf(lineOf()),
    runEvidence: runOf("joint-run"),
  });
  expect(
    await m.hub.confirmCharge(confirmedOf(ALPHA, claimOf("joint-charge"))),
  ).toEqual(accepted);
}

async function purge(m: MeasuredHub, repository: 0 | 1) {
  const bound = REPOSITORIES[repository];
  assert(bound, "expected the repository");
  expect(await m.hub.purgeMeasurements(bound)).toEqual(accepted);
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

  // Stored totals answer within the same bounds as the evidence did.
  m.clock.ms += DAY;
  await m.settle();
  showsOnlyAlpha(m, narrow);
});

test("work evidence requires the forge partitions of every offer", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using hub = m.hub;
  expect(await hub.addPartition(COLLIDING_PARTITION)).toEqual(accepted);
  const foreignPull = { ...ALPHA.pull, partition: COLLIDING_PARTITION };
  await m.readPull(
    { ...ALPHA, pull: foreignPull },
    { sourceInstanceId: "another-forge" },
  );
  await measure(m, ALPHA, "alpha-charge");
  await measure(m, BETA, "beta-charge");
  const reader = withForgeBindings(await m.grantReader(BOTH));
  const runIds = () => rows(m, reader).map(({ runId }) => runId);
  expect(runIds()).toContain("alpha-run");
  const next = { ...ALPHA, leaseId: "c".repeat(32) };
  await m.startAttempt(next, 2, [foreignPull, BETA.pull]);
  expect(
    await m.report(next, {
      attempt: 2,
      usage: usageOf(lineOf()),
      runEvidence: runOf("other-forge-run"),
    }),
  ).toMatchObject({ ok: true });
  await m.offer(ALPHA, 3, [ALPHA.pull]);
  const visible = runIds();
  expect(visible).toContain("beta-run");
  expect(visible).not.toContain("alpha-run");
  expect(visible).not.toContain("other-forge-run");
  expect(hub.hostMetrics24h(reader, runner.hostId)).toEqual({
    ok: true,
    metrics: null,
  });
  expect(figures(m, reader, "input-tokens")).toEqual([
    { ...ALL_TOKENS, kind: "withheld" },
  ]);
});

test("a stored mixed total from an unauthorized forge partition is excluded", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using hub = m.hub;
  expect(await hub.addPartition(COLLIDING_PARTITION)).toEqual(accepted);
  // Published cycle time combines the merge's repository with the repositories
  // of the work that opened the pull. The stored boundary uses bare IDs.
  for (const [partition, boundary, value] of [
    [BETA.pull.partition, [BETA.repositoryId], 30],
    [COLLIDING_PARTITION, [BETA.repositoryId, ALPHA.repositoryId], 90],
  ] as const) {
    f.db.run(
      `INSERT INTO period_summary
        (p,binding,resolution,start_ms,measure,definition,dimensions,revision,stats)
        VALUES (?,?,'day',?,'cycle-time-ms','merge/1','{}',1,?)`,
      [
        partition,
        JSON.stringify(boundary),
        DAY_ONE,
        encodeStats(ofValue(value)),
      ],
    );
  }
  const reader = withForgeBindings(await m.grantReader(BOTH));
  expect(figures(m, reader, "cycle-time-ms")).toEqual([
    { total: 30, count: 1 },
  ]);
  expect(figures(m, reader, "cycle-time-ms", MONTH_ONE, "month")).toEqual([
    { total: 30, count: 1 },
  ]);
});

test("a native merge tied to hidden work withholds a partial cycle-time total", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  for (const [partition, boundary, value] of [
    [BETA.pull.partition, [BETA.repositoryId], 30],
    [ALPHA.pull.partition, [ALPHA.repositoryId, BETA.repositoryId], 90],
  ] as const) {
    f.db.run(
      `INSERT INTO period_summary
        (p,binding,resolution,start_ms,measure,definition,dimensions,revision,stats)
        VALUES (?,?,'day',?,'cycle-time-ms','merge/1','{}',1,?)`,
      [
        partition,
        JSON.stringify(boundary),
        DAY_ONE,
        encodeStats(ofValue(value)),
      ],
    );
  }
  const reader = withForgeBindings(await m.grantReader([BETA.repo]));
  expect(figures(m, reader, "cycle-time-ms")).toEqual([{ kind: "withheld" }]);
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
  await onBoth(m);
  const narrow = await m.grantReader(NARROW);
  expect(figures(m, narrow, "input-tokens")).toEqual([
    { ...ALL_TOKENS, kind: "withheld" },
  ]);
  expect(JSON.stringify(rows(m, narrow))).not.toContain("joint-run");
  const wide = await m.grantReader(BOTH);
  expect(figures(m, wide, "input-tokens")).toMatchObject([
    { total: 300, count: 3 },
  ]);
});

test("a later offer leaves what an earlier run tells about as it was", async () => {
  using f = recoveryFixture();
  const { m } = await twoRepositories(f);
  using hub = m.hub;
  await onBoth(m);
  // Nobody has claimed this offer, and it names the first repository only.
  await m.offer(ALPHA, 3, [ALPHA.pull]);
  const narrow = await m.grantReader(NARROW);
  const hidden = () => {
    expect(figures(m, narrow, "input-tokens")).toEqual([
      { ...ALL_TOKENS, kind: "withheld" },
    ]);
    expect(figures(m, narrow, "confirmed-spend")).toEqual([
      { currency: "USD", kind: "withheld" },
    ]);
    expect(JSON.stringify(rows(m, narrow))).not.toContain("joint-run");
  };
  hidden();
  // A row that does not say what it tells about counts for every offer.
  f.db.run("UPDATE observation SET boundary=NULL WHERE run_id='joint-run'");
  f.db.run("UPDATE charge SET boundary=NULL WHERE charge_id='joint-charge'");
  hidden();
  m.clock.ms += DAY;
  await m.settle();
  hidden();
  // It tells about the second repository, so it ends with it.
  await purge(m, 1);
  await m.settle();
  expect(
    f.db.query("SELECT 1 FROM observation WHERE run_id='joint-run'").all(),
  ).toEqual([]);
  expect(
    f.db.query("SELECT charge_id FROM charge ORDER BY charge_id").all(),
  ).toEqual([{ charge_id: "alpha-charge" }]);
  expect(hub.serving()).toBe(true);
});

test("a run keeps its repositories when its issue moves to another one", async () => {
  using f = recoveryFixture();
  const { m } = await twoRepositories(f);
  using _hub = m.hub;
  const late = deliveryOf("late", "repository", "d");
  m.clock.ms += 3 * DAY;
  const day = DAY_ONE + 3 * DAY;
  await m.readIssue(late);
  await m.startAttempt(late, 1, [late.issue]);
  const run = runOf("late-run", { charges: [claimOf("late-charge")] });
  await m.report(late, { usage: usageOf(lineOf()), runEvidence: run });
  const tokens = async (repository: string) =>
    figures(m, await m.grantReader([repository]), "input-tokens", day);
  const measured = [{ ...ALL_TOKENS, total: 100, count: 1 }];
  expect(await tokens("owner/repository")).toEqual(measured);
  await m.readIssue({ ...late, repositoryId: "other" });
  const unmoved = async () => {
    expect(await tokens("owner/repository")).toEqual(measured);
    expect(await tokens("owner/other")).toEqual([
      { kind: "absent", missing: 0 },
    ]);
  };
  await unmoved();
  // The row itself is shown to neither, as one reader may not see the run and
  // the other may not see the issue any more.
  for (const repository of BOTH) {
    const reader = await m.grantReader([repository]);
    expect(JSON.stringify(rows(m, reader))).not.toContain("late-run");
  }
  expect(JSON.stringify(rows(m, await m.grantReader(BOTH)))).toContain(
    "late-run",
  );
  m.clock.ms += 35 * DAY;
  await m.settle();
  await unmoved();
  // A report that contradicts the trimmed one takes the stored total back.
  await m.report(late, { completedAtMs: day, runEvidence: run });
  expect(await tokens("owner/repository")).toEqual([
    { ...ALL_TOKENS, kind: "withdrawn", atMs: m.clock.ms },
  ]);
});

test("a purge withdraws days that are not stored yet, also once its rows are gone", async () => {
  using f = recoveryFixture();
  const { m, wide } = await twoRepositories(f);
  using _hub = m.hub;
  // One finished day and one that still runs, and neither is stored.
  const second = DAY_ONE + DAY;
  m.clock.ms += DAY;
  for (const [work, id] of [
    [ALPHA, "alpha-2"],
    [BETA, "beta-2"],
  ] as const)
    await m.hub.confirmCharge(
      confirmedOf(work, claimOf(id, { occurredAtMs: NOON + DAY })),
    );
  const day = (startMs: number) => figures(m, wide, "confirmed-spend", startMs);
  expect(day(second)).toEqual(dollars(2));
  await purge(m, 1);
  const gone = [{ currency: "USD", kind: "withdrawn", atMs: m.clock.ms }];
  const withdrawn = () => {
    for (const startMs of [DAY_ONE, second]) expect(day(startMs)).toEqual(gone);
    expect(figures(m, wide, "input-tokens")).toEqual([
      { ...ALL_TOKENS, kind: "withdrawn", atMs: gone[0]?.atMs ?? 0 },
    ]);
    expect(figures(m, wide, "confirmed-spend", MONTH_ONE, "month")).toEqual(
      gone,
    );
  };
  withdrawn();
  await m.settle();
  expect(
    f.db.query("SELECT 1 FROM charge WHERE charge_id='beta-2'").all(),
  ).toEqual([]);
  withdrawn();
  m.clock.ms += DAY;
  await m.settle();
  withdrawn();
  m.clock.ms += 30 * DAY;
  await m.settle();
  withdrawn();
});

test("a parent run of another repository withholds what it already counts", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const claim = claimOf("shared");
  await m.report(ALPHA, {
    usage: usageOf(lineOf()),
    runEvidence: runOf("child", { parentRunId: "parent", charges: [claim] }),
  });
  const narrow = await m.grantReader(NARROW);
  // Nothing is known of the parent yet, so its name gives nothing away.
  expect(rowOf(rows(m, narrow), "run").parentRunId).toBe("parent");
  expect(figures(m, narrow, "input-tokens")).toMatchObject([{ total: 100 }]);
  m.clock.ms += DAY;
  await m.report(BETA, {
    usage: usageOf(lineOf({ inputTokens: 150 })),
    runEvidence: runOf("parent", { includesChildren: true }),
  });
  const withheld = () => {
    expect(figures(m, narrow, "input-tokens")).toEqual([{ kind: "withheld" }]);
    const run = rowOf(rows(m, narrow), "run");
    expect(run.parentRunId).toBeNull();
    expect(run.details.run).not.toHaveProperty("parentRunId");
  };
  withheld();
  await m.settle();
  withheld();
  const wide = await m.grantReader(BOTH);
  // Nobody is shown a figure that is counted in work of unknown repositories.
  const parentOf = (repository: string) =>
    f.db.run("UPDATE observation SET boundary=? WHERE run_id='parent'", [
      JSON.stringify(repository === "" ? [] : [repository]),
    ]);
  f.db.run("DELETE FROM period_summary");
  f.db.run("DELETE FROM measurement_progress");
  parentOf("");
  expect(figures(m, wide, "input-tokens")).toEqual([{ kind: "withheld" }]);
  parentOf("other");
  await m.settle();
  expect(figures(m, wide, "input-tokens")).toEqual([
    { kind: "absent", missing: 0 },
  ]);
  expect(figures(m, wide, "input-tokens", DAY_ONE + DAY)).toEqual([
    { ...ALL_TOKENS, total: 150, count: 1 },
  ]);
  expect(rowOf(rows(m, wide), "run").parentRunId).toBe("parent");
});

test("a claim of another repository withholds the charge it stands for", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  for (const [work, revision] of [
    [ALPHA, 1],
    [BETA, 2],
  ] as const)
    await m.report(work, {
      runEvidence: runOf(`${work.workId}-run`, {
        charges: [claimOf("shared", { revision })],
      }),
    });
  const spent = { currency: "USD", stage: "implement" };
  expect(figures(m, await m.grantReader(NARROW), "reported-spend")).toEqual([
    { kind: "withheld" },
  ]);
  expect(figures(m, await m.grantReader(BOTH), "reported-spend")).toEqual([
    { ...spent, total: DOLLAR, count: 1 },
  ]);
});

test("a purge is carried out whatever upkeep does between its two parts", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using hub = m.hub;
  // An issue of the first repository that a pull of the second one finishes.
  await m.readIssue(ALPHA, {
    deliveryHistory: {
      coverage: "complete",
      events: [
        {
          eventId: "scope",
          revision: 1,
          occurredAtMs: NOON,
          eventKind: "scope",
          criteriaDigest: digest("c"),
          requiredPulls: [{ forgeId: "forge", repo: BETA.repo, prNumber: 7 }],
          actor: "planner",
        },
      ],
    },
  });
  await measure(m, ALPHA, "alpha-charge");
  m.clock.ms += HOUR;
  const left = (source: string) =>
    f.db.query("SELECT 1 FROM observation WHERE source=?").all(source).length;
  const purging = purge(m, 1);
  expect((await hub.maintainMeasurements(ALPHA.issue.partition)).ok).toBe(true);
  await purging;
  await m.settle();
  expect(left("tracker-history")).toBe(0);
  // The clock is set back before the first repository is purged as well.
  m.clock.ms -= 1;
  await purge(m, 0);
  await m.settle();
  expect(left(JSON.stringify(["host", runner.hostId]))).toBe(0);
});

test("a purge reads and removes in steps of a bounded size", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using hub = m.hub;
  const page = (repositoryId: string, name: string, pages: number) =>
    hub.recordReviewPage({
      sourceInstanceId: "forge",
      repositoryId,
      prNumber: 7,
      observedAtMs: m.clock.ms,
      threads: Array.from({ length: pages }, (_, i) => ({
        threadId: `${name}-${i}`,
        threadRevision: 1,
        resolved: true,
      })),
    });
  await page("other", "old", 250);
  await m.readPull(BETA, { state: "closed" });
  m.clock.ms += 35 * DAY;
  await m.settle();
  await page("other", "new", 250);
  const held = (table: string, source: string) =>
    f.db
      .query<{ n: number }, [string]>(
        `SELECT count(*) AS n FROM ${table} WHERE source=?`,
      )
      .get(source)?.n ?? 0;
  const left = () =>
    held("trimmed_evidence", "forge-thread") +
    held("observation", "forge-thread");
  expect(left()).toBe(500);
  await purge(m, 1);
  for (;;) {
    const before = left();
    const step = await hub.maintainMeasurements(BETA.pull.partition);
    expect(before - left()).toBeLessThanOrEqual(100);
    if (!step.ok || !step.changed) break;
  }
  expect(left()).toBe(0);
});

test("a purge of one repository passes over the work of others", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using hub = m.hub;
  const verified = (work: Delivery, count: number) =>
    m.report(work, {
      runEvidence: runOf(`${work.workId}-run`, {
        verification: Array.from({ length: count }, (_, i) => ({
          checkId: `check-${i}`,
          definitionDigest: digest("1"),
          baseSha: sha("b"),
          headSha: sha("a"),
          treeDigest: digest("2"),
          policyDigest: digest("3"),
          attempt: 1,
          revision: 1,
          outcome: "passed" as const,
          observedAtMs: NOON,
        })),
      }),
    });
  await verified(ALPHA, 250);
  await verified(BETA, 10);
  await purge(m, 1);
  await m.settle();
  const left = f.db
    .query(
      "SELECT work_id,count(*) AS n FROM observation WHERE p='work' GROUP BY work_id",
    )
    .all();
  expect(left).toEqual([{ work_id: "alpha", n: 251 }]);
  expect(hub.serving()).toBe(true);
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

test.skipIf(onPostgres)(
  "a backup made after a purge does not hold the bytes of what it removed",
  async () => {
    using f = recoveryFixture();
    const m = await startedHub(f);
    using _hub = m.hub;
    await m.readIssue(BETA, {
      deliveryHistory: {
        coverage: "complete",
        events: [
          {
            eventId: "moved-0",
            revision: 1,
            occurredAtMs: NOON - 1,
            eventKind: "workflow",
            state: "Todo",
          },
        ],
      },
    });
    // A longer history of the same issue, which its newest report leaves out.
    // The Hub's own connection would write it with this setting too.
    f.db.run("PRAGMA secure_delete=ON");
    f.db.run("PRAGMA wal_autocheckpoint=0");
    f.db.run(`INSERT INTO observation
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<200)
      SELECT p,source,replace(event_id,'moved-0','PURGED-'||i),revision,binding,occurred_ms-i,
        observed_ms,coverage,work_id,attempt_no,generation,host_id,run_id,parent_id,
        external_actor_id,principal_id,details,boundary
      FROM n,(SELECT * FROM observation WHERE source='tracker-history' AND event_id LIKE '%moved-0%')`);
    /** How often a copy that is made page by page, as a backup is, names one. */
    const named = async (name: string) => {
      const target = join(f.dir, name);
      await copyPaced(f.config.databasePath, target, {
        bytesPerSecond: 1024 ** 4,
      });
      return readFileSync(target, "latin1").split("PURGED-").length - 1;
    };
    expect(await named("before.sqlite")).toBeGreaterThan(200);
    await purge(m, 1);
    await m.settle();
    expect(
      f.db
        .query("SELECT 1 FROM observation WHERE event_id LIKE '%PURGED%'")
        .all(),
    ).toEqual([]);
    expect(await named("after.sqlite")).toBe(0);
  },
);

test("a purge ends rows, days and months, also on a copy from before it", async () => {
  using f = recoveryFixture();
  const { m, wide } = await twoRepositories(f);
  m.clock.ms = DAY_ONE + 25 * DAY;
  await m.settle();
  const month = (hub: MeasuredHub) =>
    figures(hub, wide, "confirmed-spend", MONTH_ONE, "month");
  expect(month(m)).toEqual(dollars(2));
  const backup = copy(f, "before-purge.sqlite");
  await purge(m, 1);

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
    MEASUREMENT_TABLES.map((table) => tableOf(backup, table)),
  );
  expect(copied).not.toContain("beta-run");
  expect(copied).not.toContain("beta-charge");
  expect(copied).toContain("alpha-run");

  // The host sends the purged result again, and it stays gone.
  expect(await measure(old, BETA, "beta-charge")).toMatchObject({ ok: true });
  expect(
    await old.hub.confirmCharge(confirmedOf(BETA, claimOf("beta-charge"))),
  ).toEqual({ ok: false, code: "evidence-purged" });
  denied(old);
});

function tableOf(databasePath: string, table: string) {
  using copied = databaseAt(databasePath, { readonly: true });
  return copied
    .query(`SELECT * FROM ${table}`)
    .values()
    .map((row) => JSON.stringify(row))
    .sort();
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
    tableOf(f.config.databasePath, table),
  ]);
  expect(JSON.stringify(live)).toContain("forge-landed");
  const old = await restored(f, backup, m);
  using _hub = old.hub;
  expect(
    MEASUREMENT_TABLES.map((table) => [table, tableOf(backup, table)]),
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

test("a host's last day preserves known figures and respects work visibility", async () => {
  using f = recoveryFixture();
  const { m, wide } = await twoRepositories(f);
  using hub = m.hub;
  const metrics = (reader: Reader) => hub.hostMetrics24h(reader, runner.hostId);
  // Nobody has said how many of its slots were used.
  expect(metrics(wide)).toMatchObject({
    ok: true,
    metrics: { completedAttempts: 2, slotUtilizationPct: null },
  });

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
  for (const [seq, sampledAtMs, free] of [
    [1, NOON - HOUR, 4],
    [2, NOON - HOUR / 2, 1],
    [3, NOON, 1],
  ] as const)
    expect(
      await hub.recordHostStatus(sender, status(seq, sampledAtMs, free)),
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
  // Once samples stop arriving, their last reading does not imply capacity.
  m.clock.ms += HOUR / 2;
  expect(metrics(wide)).toMatchObject({
    ok: true,
    metrics: { slotUtilizationPct: 37.5 },
  });
  // A reader who may not see one of the attempts is told nothing.
  const narrow = await m.grantReader(NARROW);
  expect(metrics(narrow)).toEqual({ ok: true, metrics: null });
  // After a purge the host did more in this time than the Hub still knows.
  const again = await m.grantReader(BOTH);
  await purge(m, 1);
  await m.settle();
  expect(metrics(again)).toEqual({ ok: true, metrics: null });
  m.clock.ms += DAY - 1;
  expect(metrics(again)).toEqual({ ok: true, metrics: null });
});
