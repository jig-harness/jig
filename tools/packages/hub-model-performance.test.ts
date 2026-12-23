import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrateHub } from "../../packages/hub/src/storage/schema.ts";
import { modelPerformanceOperations } from "../../packages/hub/src/storage/measurement/model-performance.ts";

const ISSUE = "issue:github.com:1001:10";
const PULL = "pull:github.com:1001:41";
const PARTITION = 'repo:["github.com","1001"]';
const MODEL = "claude-opus-5-5";

function run(
  db: Database,
  workId: string,
  attempt: number,
  workflow: string,
  minutes: number | null,
  invocation = String(attempt + (workId === PULL ? 100 : 0)),
) {
  db.run(
    `INSERT INTO attempt(p,work_id,attempt_no,host_id,boot,generation,lease_id,expires_ms,terminal,granted_ms)
    VALUES('work',?,?,'private-host','boot',1,?,999999,'released:completed',1)`,
    [workId, attempt, `${workId}-${attempt}`],
  );
  const evidence =
    minutes === null
      ? {}
      : {
          startedAtMs: 100,
          appliedProof: { exitedAtMs: 100 + minutes * 60_000 },
        };
  db.run(
    `INSERT INTO effect(p,reservation,work_id,attempt_no,invocation,effect_kind,target_body,digest,expires_ms,status,evidence,consumed_ms)
    VALUES ('work',?,?,?,?, 'launch',?,'digest',999999,'settled',?,90)`,
    [
      `${workId}-${attempt}`,
      workId,
      attempt,
      invocation.padStart(32, "0"),
      JSON.stringify({
        model: MODEL,
        workflow,
        route: {
          runner: "private-runner",
          tier: "standard",
          effort: "medium",
          supplier: "anthropic",
        },
      }),
      JSON.stringify(evidence),
    ],
  );
}

test("compares only proved launches and updates their pull outcomes and repair counts", () => {
  using db = new Database(":memory:");
  migrateHub(db);
  for (const workId of [ISSUE, PULL])
    db.run(
      `INSERT INTO work_order(p,work_id,target,evidence_rev,evaluation,remaining,eligibility)
      VALUES ('work',?,?,1,1,1,'{}')`,
      [workId, workId],
    );
  run(db, ISSUE, 1, "pickup", 2);
  run(db, ISSUE, 2, "pickup", 4);
  run(db, ISSUE, 3, "pickup", null);
  run(db, PULL, 1, "ci.repair", 6);
  db.run(
    `INSERT INTO effect(p,reservation,work_id,attempt_no,invocation,effect_kind,target_body,digest,expires_ms,status,evidence,consumed_ms)
    VALUES('work','opened',?,2,'77777777777777777777777777777777','forge.write',?,'digest',999999,'confirmed-applied',?,300000)`,
    [
      ISSUE,
      JSON.stringify({ action: "pr-open", repo: "example/app" }),
      JSON.stringify({ appliedProof: { forgeRecordId: "41" } }),
    ],
  );
  const report = modelPerformanceOperations(
    drizzle(db),
    () => 600_000,
  ).modelPerformance;
  const pickup = () => report().rows.find(({ kind }) => kind === "pickup");
  expect(pickup()).toMatchObject({
    model: MODEL,
    attempts: 2,
    knownOutcomes: 1,
    mergedShare: null,
    medianRounds: null,
    medianMinutes: null,
    sample: "too few",
  });
  db.run(
    `INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
    VALUES (?,'pull-settlement','["pull",41]',1,'["pull",41]',500000,?)`,
    [
      PARTITION,
      JSON.stringify({
        outcome: "merged",
        mergeSha: "a".repeat(40),
        version: 1,
      }),
    ],
  );
  expect(pickup()).toMatchObject({ knownOutcomes: 2, mergedShare: null });
  const repair = () => report().rows.find(({ kind }) => kind === "ci.repair");
  expect(repair()).toMatchObject({ attempts: 1, knownOutcomes: 1 });
  // A repair that was cut short did nothing for the merge that came later.
  db.run("UPDATE attempt SET terminal='released:stopped' WHERE work_id=?", [
    PULL,
  ]);
  expect(repair()).toMatchObject({ attempts: 1, knownOutcomes: 0 });
  expect(JSON.stringify(report())).not.toMatch(
    /private-host|private-runner|example\/app/,
  );
  run(db, ISSUE, 4, "pickup", 8);
  db.run(
    "UPDATE attempt SET terminal='released:host-shutdown' WHERE work_id=? AND attempt_no=4",
    [ISSUE],
  );
  db.run(
    `UPDATE effect SET target_body=json_set(target_body,'$.model','provider/model@revision')
    WHERE work_id=? AND attempt_no=4`,
    [ISSUE],
  );
  expect(
    report().rows.find(({ model }) => model === "provider/model@revision"),
  ).toMatchObject({
    attempts: 1,
    knownOutcomes: 0,
    mergedShare: null,
  });
});

/** `count` issues, each with one pickup whose pull request a repair followed.
 * The first `settled` of the pulls are merged. */
function managedPulls(db: Database, count: number, settled = count) {
  const numbers = Array.from({ length: count }, (_, index) => index + 1);
  db.transaction(() => {
    for (const number of numbers) {
      const issue = `issue:github.com:1001:${number}`;
      const pull = `pull:github.com:1001:${number}`;
      for (const workId of [issue, pull])
        db.run(
          `INSERT INTO work_order(p,work_id,target,evidence_rev,evaluation,remaining,eligibility)
          VALUES ('work',?,?,1,1,1,'{}')`,
          [workId, workId],
        );
      run(db, issue, 1, "pickup", 10, `1${number}`);
      run(db, pull, 1, "ci.repair", 10, `2${number}`);
      db.run(
        `INSERT INTO effect(p,reservation,work_id,attempt_no,invocation,effect_kind,target_body,digest,expires_ms,status,evidence,consumed_ms)
        VALUES('work',?,?,1,?,'forge.write',?,'digest',1,'confirmed-applied',?,90)`,
        [
          `opened-${number}`,
          issue,
          `3${number}`.padStart(32, "0"),
          JSON.stringify({ action: "pr-open", repo: "example/app" }),
          JSON.stringify({ appliedProof: { forgeRecordId: String(number) } }),
        ],
      );
      if (number > settled) continue;
      const entity = JSON.stringify(["pull", number]);
      db.run(
        `INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
        VALUES (?,'pull-settlement',?,1,?,1,?)`,
        [
          PARTITION,
          entity,
          entity,
          JSON.stringify({
            outcome: "merged",
            mergeSha: "a".repeat(40),
            version: 1,
          }),
        ],
      );
    }
  })();
}

const reportOf = (db: Database) =>
  modelPerformanceOperations(drizzle(db), () => 700_000).modelPerformance();

test("a share of few known outcomes is no result, however many attempts there are", () => {
  using db = new Database(":memory:");
  migrateHub(db);
  managedPulls(db, 30, 29);
  const pickup = () => reportOf(db).rows.find(({ kind }) => kind === "pickup");
  expect(pickup()).toMatchObject({
    attempts: 30,
    knownOutcomes: 29,
    mergedShare: null,
    medianRounds: null,
    medianMinutes: 10,
    sample: "too few",
  });
  db.run("UPDATE event_record SET body=json_set(body,'$.outcome','closed')");
  db.run(
    `INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
    SELECT p,family,'["pull",30]',1,'["pull",30]',1,json_set(body,'$.outcome','merged') FROM event_record LIMIT 1`,
  );
  expect(pickup()).toMatchObject({
    knownOutcomes: 30,
    mergedShare: 1 / 30,
    medianRounds: 1,
    sample: null,
  });
});

test("the report reads the opened pulls once and the tokens of each attempt alone", () => {
  using db = new Database(":memory:");
  migrateHub(db);
  managedPulls(db, 5);
  const queries: string[] = [];
  const logged = drizzle(db, {
    logger: { logQuery: (query) => queries.push(query) },
  });
  const { rows } = modelPerformanceOperations(
    logged,
    () => 700_000,
  ).modelPerformance();
  expect(rows.map(({ attempts }) => attempts)).toEqual([5, 5]);
  expect(
    queries.filter((query) => query.includes("branch_target")),
  ).toHaveLength(1);
  // Each attempt finds its own token evidence, not everybody's.
  const [tokens = ""] = queries.filter((query) => query.includes("token_line"));
  const plan = db
    .query<{ detail: string }, string[]>(`EXPLAIN QUERY PLAN ${tokens}`)
    .all(PULL, "1");
  expect(plan.map(({ detail }) => detail)).toContainEqual(
    expect.stringMatching(/^SEARCH o USING INDEX work_history /),
  );
});

test("separates runs that got different brief guidance texts", () => {
  using db = new Database(":memory:");
  migrateHub(db);
  db.run(
    `INSERT INTO work_order(p,work_id,target,evidence_rev,evaluation,remaining,eligibility)
    VALUES ('work',?,?,1,1,1,'{}')`,
    [ISSUE, ISSUE],
  );
  const target = (briefProfile: string | undefined) =>
    JSON.stringify({
      model: MODEL,
      workflow: "pickup",
      route: {
        runner: "private-runner",
        tier: "standard",
        effort: "medium",
        supplier: "anthropic",
        ...(briefProfile === undefined ? {} : { briefProfile }),
      },
    });
  for (const [attempt, profile] of [
    [1, undefined],
    [2, `sha256:${"b".repeat(64)}`],
  ] as const) {
    db.run(
      `INSERT INTO attempt(p,work_id,attempt_no,host_id,boot,generation,lease_id,expires_ms,terminal,granted_ms)
      VALUES('work',?,?,'private-host','boot',1,?,999999,'released:completed',1)`,
      [ISSUE, attempt, `${ISSUE}-${attempt}`],
    );
    db.run(
      `INSERT INTO effect(p,reservation,work_id,attempt_no,invocation,effect_kind,target_body,digest,expires_ms,status,evidence,consumed_ms)
      VALUES ('work',?,?,?,?, 'launch',?,'digest',999999,'settled',?,90)`,
      [
        `${ISSUE}-${attempt}`,
        ISSUE,
        attempt,
        `9${attempt}`.padStart(32, "0"),
        target(profile),
        JSON.stringify({
          startedAtMs: 100,
          appliedProof: { exitedAtMs: 100 + 60_000 },
        }),
      ],
    );
  }
  const rows = modelPerformanceOperations(
    drizzle(db),
    () => 600_000,
  ).modelPerformance().rows;
  expect(rows.map(({ briefProfile }) => briefProfile)).toEqual([
    `sha256:${"b".repeat(64)}`,
    null,
  ]);
});
