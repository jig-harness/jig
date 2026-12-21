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
      String(attempt + (workId === PULL ? 100 : 0)).padStart(32, "0"),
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
    mergedShare: 0,
    medianRounds: null,
    medianMinutes: 3,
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
  expect(pickup()).toMatchObject({
    knownOutcomes: 2,
    mergedShare: 0.5,
    medianRounds: 1,
  });
  expect(report().rows.find(({ kind }) => kind === "ci.repair")).toMatchObject({
    attempts: 1,
    mergedShare: 1,
  });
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
