// Scope: prove model-performance and run-records against an installed Hub and
// dispatcher (no hand-written rows), and verify SQLite and PostgreSQL 18 parity
// across all finished and failed attempt terminal states.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { sql } from "drizzle-orm/sql";
import {
  connect,
  type Queries,
} from "../../packages/hub/src/storage/connection.ts";
import { dashboardUnfinishedWork } from "../../packages/hub/src/storage/dashboard-attention.ts";
import type { Sight } from "../../packages/hub/src/storage/measurement/boundary.ts";
import { modelPerformanceOperations } from "../../packages/hub/src/storage/measurement/model-performance.ts";
import { readRunRecords } from "../../packages/hub/src/storage/measurement/run-records.ts";
import {
  openPostgresStorage,
  provisionPostgres,
} from "../../packages/hub/src/storage/postgres/connection.ts";
import { questionRefusal } from "../../packages/hub/src/storage/questions.ts";
import { RELEASED_BEFORE_START } from "../../packages/hub/src/storage/unstarted.ts";
import { fixture, instance } from "../design/hub-storage-fixture.ts";
import { openTracker } from "./after-merge-forge.ts";
import { eventually } from "./dispatcher-host-fixture.ts";
import { REPO } from "./first-run-fixture.ts";
import { workIdOf } from "./first-run-host.ts";
import { planAgent, USAGE_LINE } from "./harness/session.ts";
import { startSuite, type Suite } from "./harness/suite.ts";
import { readHub } from "./hub-sources-fixture.ts";
import { disposableDatabase } from "./postgres-test-database.ts";
import {
  ISSUE,
  isSkipped,
  planRepair,
  PULL,
  SLOW,
  withPull,
} from "./repair-rounds-fixture.ts";

const ADDRESS = process.env.JIG_HUB_POSTGRES_TEST_URL;
const PARTITION = 'repo:["github.com","1001"]';
const MODEL = "claude-opus-5-5";
const ROUTE = {
  runner: "private-runner",
  tier: "standard",
  effort: "medium",
  supplier: "anthropic",
};

const everything: Sight = {
  covers: [REPO, "example/app"],
  visible: { names: [REPO, "example/app"], partitions: [PARTITION] },
  of: () => "visible",
  seesPartition: () => true,
};

let suite: Suite;
beforeAll(async () => {
  if (isSkipped) return;
  suite = await startSuite({ managed: true });
}, SLOW);
afterAll(() => suite?.stop(), SLOW);

test.skipIf(isSkipped)(
  "installed Hub and dispatcher report finished pickups, failed pickups without a pull, and finished repairs",
  async () => {
    const NO_PULL_ISSUE = 13;
    await withPull(
      suite,
      async (world, serve) => {
        const { program, forge, review, apis } = world;
        await serve(async () => {
          // 1. Repair pass on open pull request #41 (opened by pickup of issue #12).
          planRepair(suite, world, "The sample, fixed.\n");
          review.check("FAILURE");
          await world.tell();
          await world.event("released", PULL);

          // 2. Hold pull #41 so no merge follow-up runs, then merge it and notify Hub.
          await world.control("hold", PULL);
          const tracker = openTracker(forge, REPO);
          tracker.open(ISSUE);
          tracker.merge(41, "squash");
          const merged = {
            ...review.read(),
            ...tracker.read(41),
            number: 41,
          };
          apis.showPull(() => merged);
          await world.tell();
          await eventually(
            "pull #41 settled as merged",
            () =>
              readHub(program.config.databasePath, (db) =>
                db
                  .query(
                    `SELECT 1 FROM event_record WHERE family='pull-settlement'
                     AND entity='["pull",41]' AND json_extract(body,'$.outcome')='merged'`,
                  )
                  .all(),
              ).length > 0,
          );

          // 3. Pickup without a pull request: agent finishes without handing in a patch/PR.
          world.openIssue(NO_PULL_ISSUE);
          planAgent(suite, { stdout: USAGE_LINE });
          await world.dispatch(NO_PULL_ISSUE);
          await world.event("released", NO_PULL_ISSUE);

          const terminals = {
            pickupMerged: world.attempts(ISSUE),
            repairMerged: world.attempts(PULL),
            pickupNoPull: world.attempts(NO_PULL_ISSUE),
          };
          const performance = JSON.parse(
            program.run("model-performance"),
          ) as ReturnType<
            ReturnType<typeof modelPerformanceOperations>["modelPerformance"]
          >;
          const records = readHub(program.config.databasePath, (db) => ({
            issueMerged: readRunRecords(
              drizzle(db),
              everything,
              workIdOf(ISSUE),
              program.clock.now(),
            ),
            issueNoPull: readRunRecords(
              drizzle(db),
              everything,
              workIdOf(NO_PULL_ISSUE),
              program.clock.now(),
            ),
          }));

          expect(terminals).toEqual({
            pickupMerged: ["completed"],
            repairMerged: ["completed"],
            pickupNoPull: ["failed"],
          });
          const pickupRow = performance.rows.find(
            ({ kind }) => kind === "pickup",
          );
          const repairRow = performance.rows.find(
            ({ kind }) => kind === "ci.repair",
          );
          expect(pickupRow).toMatchObject({
            kind: "pickup",
            attempts: 2,
            knownOutcomes: 2,
          });
          expect(repairRow).toMatchObject({
            kind: "ci.repair",
            attempts: 1,
            knownOutcomes: 1,
          });
          expect(
            records.issueMerged.runs.map(({ kind, failure }) => ({
              kind,
              failure,
            })),
          ).toEqual([
            { kind: "pickup", failure: null },
            { kind: "ci.repair", failure: null },
          ]);
          expect(
            records.issueNoPull.runs.map(({ kind, failure }) => ({
              kind,
              failure,
            })),
          ).toEqual([{ kind: "pickup", failure: "unclassified" }]);
        });
      },
      { approval: false },
    );
  },
  SLOW,
);

function createSeeder(db: Queries) {
  let inv = 0;
  const order = (workId: string, remaining = 0) =>
    db.run(sql`INSERT INTO work_order(p,work_id,target,evidence_rev,evaluation,remaining,eligibility)
      VALUES ('work',${workId},${workId},1,1,${remaining},'{}')`);
  const addAttempt = (
    workId: string,
    attempt: number,
    workflow: string,
    terminal: string,
    minutes = 10,
  ) => {
    inv += 1;
    db.run(sql`INSERT INTO attempt(p,work_id,attempt_no,host_id,boot,generation,lease_id,expires_ms,terminal,granted_ms)
      VALUES('work',${workId},${attempt},'private-host','boot',1,${`${workId}-${attempt}`},999999,${terminal},1)`);
    db.run(sql`INSERT INTO effect(p,reservation,work_id,attempt_no,invocation,effect_kind,target_body,digest,expires_ms,status,evidence,consumed_ms)
      VALUES('work',${`${workId}-${attempt}`},${workId},${attempt},${String(inv).padStart(32, "0")},'launch',
        ${JSON.stringify({ model: MODEL, workflow, route: ROUTE })},
        'digest',999999,'settled',
        ${JSON.stringify({ startedAtMs: 100, appliedProof: { exitedAtMs: 100 + minutes * 60_000 } })},
        90)`);
  };
  const openPull = (workId: string, attempt: number, pullNo: number) => {
    inv += 1;
    db.run(sql`INSERT INTO effect(p,reservation,work_id,attempt_no,invocation,effect_kind,target_body,digest,expires_ms,status,evidence,consumed_ms)
      VALUES('work',${`opened-${pullNo}`},${workId},${attempt},${String(inv).padStart(32, "0")},'forge.write',
        ${JSON.stringify({ action: "pr-open", repo: "example/app" })},
        'digest',999999,'confirmed-applied',
        ${JSON.stringify({ appliedProof: { forgeRecordId: String(pullNo) } })},
        300)`);
  };
  const pendingOpenPull = (workId: string, attempt: number, id: string) => {
    inv += 1;
    db.run(sql`INSERT INTO effect(p,reservation,work_id,attempt_no,invocation,effect_kind,target_body,digest,expires_ms,status,evidence,consumed_ms)
      VALUES('work',${`pending-${id}`},${workId},${attempt},${String(inv).padStart(32, "0")},'forge.write',
        ${JSON.stringify({ action: "pr-open", repo: "example/app" })},
        'digest',999999,'possibly-sent','{}',300)`);
  };
  const settle = (pullNo: number, outcome: "merged" | "closed" = "merged") => {
    const entity = JSON.stringify(["pull", pullNo]);
    db.run(sql`INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
      VALUES (${PARTITION},'pull-settlement',${entity},1,${entity},500000,
        ${JSON.stringify({ outcome, mergeSha: "a".repeat(40), version: 1 })})`);
  };
  return { order, addAttempt, openPull, pendingOpenPull, settle };
}

function seedComparison(db: Queries) {
  const { order, addAttempt, openPull, settle } = createSeeder(db);
  // 20 pickups with merged pulls (mix of completed, published, released:completed)
  // + 30 repair passes across them (mix of completed and released:completed)
  const pickupTerminals = [
    "completed",
    "published",
    "released:completed",
  ] as const;
  for (let n = 1; n <= 20; n += 1) {
    const issue = `issue:github.com:1001:${n}`;
    const pull = `pull:github.com:1001:${n}`;
    order(issue);
    order(pull);
    addAttempt(issue, 1, "pickup", pickupTerminals[n % 3] ?? "completed");
    openPull(issue, 1, n);
    settle(n, "merged");
    addAttempt(
      pull,
      1,
      "ci.repair",
      n % 2 === 0 ? "completed" : "released:completed",
    );
    if (n <= 10) addAttempt(pull, 2, "ci.repair", "completed");
  }
  // 10 pickups without a pull request (mix of failed, completed, released:completed)
  const noPullTerminals = [
    "failed",
    "completed",
    "released:completed",
  ] as const;
  for (let n = 21; n <= 30; n += 1) {
    const issue = `issue:github.com:1001:${n}`;
    order(issue);
    addAttempt(issue, 1, "pickup", noPullTerminals[n % 3] ?? "failed");
  }
  // Interrupted / refused / asked runs stay unknown.
  for (const [offset, terminal] of [
    [31, "released:host-shutdown"],
    [32, "released:stopped"],
    [33, "aborted"],
    [34, "asked"],
    [35, "refused"],
  ] as const) {
    const issue = `issue:github.com:1001:${offset}`;
    order(issue);
    addAttempt(issue, 1, "pickup", terminal);
  }
  // Cut-short / failed repair passes on merged pull #1 stay unknown.
  addAttempt("pull:github.com:1001:1", 3, "ci.repair", "released:stopped");
  addAttempt("pull:github.com:1001:1", 4, "ci.repair", "failed");
}

type Seeder = ReturnType<typeof createSeeder>;

function seedSettledMonth(seeder: Seeder) {
  const { order, addAttempt, openPull, settle } = seeder;
  const finished = ["completed", "published", "released:completed"] as const;
  // 22 pickups with merged pulls + 24 finished repairs (11 released:completed, 12 completed, 1 published).
  for (let n = 1; n <= 22; n += 1) {
    const issue = `issue:github.com:1001:${n}`;
    const pull = `pull:github.com:1001:${n}`;
    order(issue);
    order(pull);
    addAttempt(issue, 1, "pickup", finished[n % 3] ?? "completed");
    openPull(issue, 1, n);
    settle(n, "merged");
    addAttempt(
      pull,
      1,
      "ci.repair",
      n <= 11 ? "released:completed" : "completed",
    );
  }
  addAttempt("pull:github.com:1001:1", 2, "ci.repair", "published");
  addAttempt("pull:github.com:1001:2", 2, "ci.repair", "completed");

  // 5 pickups with closed pulls + 7 finished repairs (3 released:completed, 4 completed).
  for (let n = 23; n <= 27; n += 1) {
    const issue = `issue:github.com:1001:${n}`;
    const pull = `pull:github.com:1001:${n}`;
    order(issue);
    order(pull);
    addAttempt(issue, 1, "pickup", finished[n % 3] ?? "completed");
    openPull(issue, 1, n);
    settle(n, "closed");
    addAttempt(
      pull,
      1,
      "ci.repair",
      n <= 25 ? "released:completed" : "completed",
    );
    if (n <= 24) addAttempt(pull, 2, "ci.repair", "completed");
  }
}

function seedNoPullAndUnsettledMonth(seeder: Seeder) {
  const { order, addAttempt, openPull, pendingOpenPull } = seeder;
  // 12 finished/failed pickups without a pull (4 released:completed + 3 completed + 1 published + 4 failed).
  const noPull: readonly string[] = [
    "released:completed",
    "released:completed",
    "released:completed",
    "released:completed",
    "completed",
    "completed",
    "completed",
    "published",
    "failed",
    "failed",
    "failed",
    "failed",
  ];
  noPull.forEach((terminal, idx) => {
    const issue = `issue:github.com:1001:${28 + idx}`;
    order(issue);
    addAttempt(issue, 1, "pickup", terminal);
  });

  // 3 pickups with open (unsettled) pulls + 3 finished repairs on those open pulls.
  for (let n = 40; n <= 42; n += 1) {
    const issue = `issue:github.com:1001:${n}`;
    const pull = `pull:github.com:1001:${n}`;
    order(issue);
    order(pull);
    addAttempt(issue, 1, "pickup", "completed");
    openPull(issue, 1, n);
    addAttempt(
      pull,
      1,
      "ci.repair",
      n === 41 ? "released:completed" : "completed",
    );
  }

  // 1 failed pickup with a pending pr-open effect stays unknown.
  order("issue:github.com:1001:43");
  addAttempt("issue:github.com:1001:43", 1, "pickup", "failed");
  pendingOpenPull("issue:github.com:1001:43", 1, "43");

  // 6 cancelled / interrupted / asked / refused pickups stay unknown.
  const cancelledPickups = [
    "released:stopped",
    "released:superseded",
    "released:host-shutdown",
    "aborted",
    "asked",
    "refused",
  ] as const;
  cancelledPickups.forEach((terminal, idx) => {
    const issue = `issue:github.com:1001:${44 + idx}`;
    order(issue);
    addAttempt(issue, 1, "pickup", terminal);
  });

  // 6 cut-short / cancelled / failed repair passes on settled pulls stay unknown.
  const cancelledRepairs = [
    "failed",
    "aborted",
    "asked",
    "refused",
    "released:stopped",
    "released:host-shutdown",
  ] as const;
  cancelledRepairs.forEach((terminal, idx) => {
    addAttempt(`pull:github.com:1001:${3 + idx}`, 2, "ci.repair", terminal);
  });
}

function seedIndependentMonth(db: Queries) {
  const seeder = createSeeder(db);
  seedSettledMonth(seeder);
  seedNoPullAndUnsettledMonth(seeder);
}

function measureEngine(db: Queries) {
  seedComparison(db);
  const perf = modelPerformanceOperations(db, () => 700_000).modelPerformance();
  const sampleRuns = [2, 3, 4, 1, 21].map((n) => ({
    issue: n,
    runs: readRunRecords(
      db,
      everything,
      `issue:github.com:1001:${n}`,
      700_000,
    ).runs.map(({ workId, attempt, kind, failure }) => ({
      workId,
      attempt,
      kind,
      failure,
    })),
  }));
  const attention = [
    ...dashboardUnfinishedWork(db, ["1001"], 700_000).members,
  ].sort();
  const unstarted = db
    .all<{ work_id: string; attempt_no: bigint; unstarted: bigint | boolean }>(
      sql`SELECT a.work_id,a.attempt_no,${RELEASED_BEFORE_START} AS unstarted
          FROM attempt AS a WHERE a.p='work' AND a.work_id='issue:github.com:1001:31'`,
    )
    .map((r) => Boolean(Number(r.unstarted)));
  const qRefusal = questionRefusal(
    db,
    { workId: "issue:github.com:1001:1", attempt: 2 },
    "private-host",
    ["private-host"],
  );
  return { perf, sampleRuns, attention, unstarted, qRefusal };
}

function measureIndependentMonth(db: Queries) {
  seedIndependentMonth(db);
  const perf = modelPerformanceOperations(db, () => 700_000).modelPerformance();
  const sampleRuns = [1, 23, 35, 36, 43].map((n) => ({
    issue: n,
    runs: readRunRecords(
      db,
      everything,
      `issue:github.com:1001:${n}`,
      700_000,
    ).runs.map(({ workId, attempt, kind, failure }) => ({
      workId,
      attempt,
      kind,
      failure,
    })),
  }));
  return { perf, sampleRuns };
}

async function runBothEngines<T>(measure: (db: Queries) => T) {
  using sqliteFixture = fixture();
  const { sqlite } = connect(sqliteFixture.config);
  let sqliteResult: T;
  try {
    sqliteResult = measure(drizzle(sqlite));
  } finally {
    sqlite.close();
  }

  await using database = await disposableDatabase(
    ADDRESS ?? "",
    "storage",
    [],
    "C",
  );
  const config = { url: database.url.href, instance, timeoutMs: 10_000 };
  await provisionPostgres(config);
  let pgResult: T;
  {
    using pg = await openPostgresStorage(config);
    pgResult = measure(pg.db);
  }
  return { sqliteResult, pgResult };
}

test.skipIf(!ADDRESS)(
  "SQLite and PostgreSQL 18 agree on finished runs, failed pickups, and legacy rows",
  async () => {
    const { sqliteResult, pgResult } = await runBothEngines(measureEngine);

    expect(pgResult).toEqual(sqliteResult);
    const pickup = sqliteResult.perf.rows.find(({ kind }) => kind === "pickup");
    const repair = sqliteResult.perf.rows.find(
      ({ kind }) => kind === "ci.repair",
    );
    expect(pickup).toMatchObject({
      attempts: 35,
      knownOutcomes: 30,
      mergedShare: 20 / 30,
      sample: null,
    });
    expect(repair).toMatchObject({
      attempts: 32,
      knownOutcomes: 30,
      mergedShare: 1,
      sample: null,
    });
    // Completed, published, and released:completed all report failure: null in run-records.
    expect(
      sqliteResult.sampleRuns
        .slice(0, 3)
        .flatMap((x) => x.runs)
        .every((r) => r.failure === null),
    ).toBe(true);
    // Cut-short / failed repair passes on pull #1 still record their failures.
    expect(sqliteResult.sampleRuns[3]?.runs).toEqual([
      {
        workId: "issue:github.com:1001:1",
        attempt: 1,
        kind: "pickup",
        failure: null,
      },
      {
        workId: "pull:github.com:1001:1",
        attempt: 1,
        kind: "ci.repair",
        failure: null,
      },
      {
        workId: "pull:github.com:1001:1",
        attempt: 2,
        kind: "ci.repair",
        failure: null,
      },
      {
        workId: "pull:github.com:1001:1",
        attempt: 3,
        kind: "ci.repair",
        failure: "interrupted",
      },
      {
        workId: "pull:github.com:1001:1",
        attempt: 4,
        kind: "ci.repair",
        failure: "unclassified",
      },
    ]);
    // Failed pickup reports unclassified work failure in run-records.
    expect(sqliteResult.sampleRuns[4]?.runs).toEqual([
      {
        workId: "issue:github.com:1001:21",
        attempt: 1,
        kind: "pickup",
        failure: "unclassified",
      },
    ]);
  },
  60_000,
);

test.skipIf(!ADDRESS)(
  "SQLite and PostgreSQL 18 agree on an independent mixed month with open pulls, cancelled work, and pending openings",
  async () => {
    const { sqliteResult, pgResult } = await runBothEngines(
      measureIndependentMonth,
    );

    expect(pgResult).toEqual(sqliteResult);
    const pickup = sqliteResult.perf.rows.find(({ kind }) => kind === "pickup");
    const repair = sqliteResult.perf.rows.find(
      ({ kind }) => kind === "ci.repair",
    );
    expect(pickup).toMatchObject({
      attempts: 49,
      knownOutcomes: 39,
      mergedShare: 22 / 39,
      sample: null,
    });
    expect(repair).toMatchObject({
      attempts: 40,
      knownOutcomes: 31,
      mergedShare: 24 / 31,
      sample: null,
    });
    expect(sqliteResult.sampleRuns).toEqual([
      {
        issue: 1,
        runs: [
          {
            workId: "issue:github.com:1001:1",
            attempt: 1,
            kind: "pickup",
            failure: null,
          },
          {
            workId: "pull:github.com:1001:1",
            attempt: 1,
            kind: "ci.repair",
            failure: null,
          },
          {
            workId: "pull:github.com:1001:1",
            attempt: 2,
            kind: "ci.repair",
            failure: null,
          },
        ],
      },
      {
        issue: 23,
        runs: [
          {
            workId: "issue:github.com:1001:23",
            attempt: 1,
            kind: "pickup",
            failure: null,
          },
          {
            workId: "pull:github.com:1001:23",
            attempt: 1,
            kind: "ci.repair",
            failure: null,
          },
          {
            workId: "pull:github.com:1001:23",
            attempt: 2,
            kind: "ci.repair",
            failure: null,
          },
        ],
      },
      {
        issue: 35,
        runs: [
          {
            workId: "issue:github.com:1001:35",
            attempt: 1,
            kind: "pickup",
            failure: null,
          },
        ],
      },
      {
        issue: 36,
        runs: [
          {
            workId: "issue:github.com:1001:36",
            attempt: 1,
            kind: "pickup",
            failure: "unclassified",
          },
        ],
      },
      {
        issue: 43,
        runs: [
          {
            workId: "issue:github.com:1001:43",
            attempt: 1,
            kind: "pickup",
            failure: "unclassified",
          },
        ],
      },
    ]);
  },
  60_000,
);
