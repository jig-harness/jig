// Run from the repository root with bun design/hub-storage/check-authority.ts.
import { Database } from "bun:sqlite";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isRecord } from "../../lib/record.ts";

interface EffectDefs {
  effectStatusReply: {
    properties: { payload: { properties: { state: { enum: string[] } } } };
  };
  effectKind: { enum: string[] };
}

function loadDefs(root: string): EffectDefs {
  const schema: unknown = JSON.parse(
    readFileSync(
      join(root, "design/hub-protocol/schemas/effects.schema.json"),
      "utf8",
    ),
  );
  assert(
    isRecord(schema) && isRecord(schema.$defs),
    "effects schema is unreadable",
  );
  return schema.$defs as unknown as EffectDefs;
}

function seedDatabase(root: string): Database {
  const db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys=ON");
  db.exec(readFileSync(join(root, "design/hub-storage/authority.sql"), "utf8"));
  db.exec(`
    INSERT INTO partition_head VALUES ('work','work',0,NULL,NULL);
    WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i<10000)
      INSERT INTO work_order SELECT 'work','w'||i,'t'||i,1,1,NULL,1,'{}' FROM ids;
    INSERT INTO offer SELECT 'work','o'||work_id,'h','b',work_id,1,1,'pending',999,'{}' FROM work_order;
    INSERT INTO attempt SELECT p,work_id,1,'h','b',1,'l'||work_id,999,NULL,NULL,NULL,1 FROM work_order;
    INSERT INTO exclusive_target SELECT p,'branch',work_id,work_id,1,NULL FROM work_order;
    ANALYZE;
  `);
  return db;
}

function effectValid(
  kind: string,
  state: string,
  invocation: string | null,
): boolean {
  const consumed = state !== "reserved" && state !== "abandoned";
  const launchOnly = ["possibly-started", "running", "settled"].includes(state);
  const publishOnly = ["possibly-sent", "confirmed-applied"].includes(state);
  // A revocation can give the owner a reservation that nobody consumed.
  const unconsumed =
    !consumed || state === "escalated" || state === "operator-resolved";
  if (invocation === null ? !unconsumed : !consumed) return false;
  return kind === "launch" ? !publishOnly : !launchOnly;
}

function checkEffectRow(
  insert: ReturnType<Database["prepare"]>,
  kind: string,
  state: string,
  invocation: string | null,
  db: Database,
): void {
  const consumedMs = invocation ? 5 : null;
  if (effectValid(kind, state, invocation)) {
    insert.run(invocation, kind, state, consumedMs);
    db.exec("DELETE FROM effect");
    return;
  }
  assert.throws(
    () => insert.run(invocation, kind, state, consumedMs),
    /CHECK constraint/,
    `${kind} ${state} with invocation ${invocation}`,
  );
}

function checkEffectBounds(insert: ReturnType<Database["prepare"]>): void {
  assert.throws(
    () => insert.run(null, "unknown", "reserved", null),
    /CHECK constraint/,
  );
  for (const state of ["cancelled", "expired"])
    assert.throws(
      () => insert.run(null, "launch", state, null),
      /CHECK constraint/,
    );
  // A consumed effect keeps its consumption time; an unconsumed one has none.
  assert.throws(
    () => insert.run("c".repeat(32), "launch", "running", null),
    /CHECK constraint/,
  );
  assert.throws(
    () => insert.run(null, "launch", "reserved", 5),
    /CHECK constraint/,
  );
  assert.throws(
    () => insert.run("c".repeat(32), "launch", "running", -1),
    /CHECK constraint/,
  );
}

function checkEffectRows(db: Database, defs: EffectDefs): void {
  const insert = db.prepare(`INSERT INTO effect VALUES
    ('work','r','w5',1,?1,?2,'{}','digest',999,?3,'{}',?4)`);
  const states =
    defs.effectStatusReply.properties.payload.properties.state.enum;
  for (const kind of defs.effectKind.enum)
    for (const state of states)
      for (const invocation of [null, "a".repeat(32)])
        checkEffectRow(insert, kind, state, invocation, db);
  checkEffectBounds(insert);
  insert.finalize();
}

function checkConsumeTime(db: Database): void {
  const consume = db.prepare(`INSERT INTO effect VALUES
    ('work',?,'w5',1,?,'git.push','{}','digest',999,'possibly-sent','{}',5)`);
  assert.throws(() => consume.run("r", ""), /CHECK constraint/);
  consume.run("r", "b".repeat(32));
  assert.throws(
    () => consume.run("other", "b".repeat(32)),
    /UNIQUE constraint/,
  );
  consume.finalize();
  // Settlement keeps the consumption time chosen by the consume write.
  assert.throws(
    () => db.exec("UPDATE effect SET consumed_ms=6 WHERE reservation='r'"),
    /effect consumed time is immutable/,
  );
  db.exec("UPDATE effect SET status='confirmed-applied' WHERE reservation='r'");
  assert.deepEqual(
    db.query("SELECT consumed_ms FROM effect WHERE reservation='r'").values(),
    [[5]],
  );
  db.exec("UPDATE exclusive_target SET reservation='r' WHERE resource_id='w5'");
}

const LOOKUPS = [
  "SELECT work_id FROM work_order WHERE p='work' AND target='t5'",
  "SELECT offer_id FROM offer WHERE p='work' AND work_id='w5' AND status='pending'",
  "SELECT 1 FROM exclusive_target WHERE p='work' AND work_id='w5' AND attempt_no=1 AND reservation='r'",
];

function checkLookups(db: Database): void {
  const expected = LOOKUPS.map((sql) => db.query(sql).values());
  assert.deepEqual(expected, [[["w5"]], [["ow5"]], [[1]]]);
  for (const sql of LOOKUPS) {
    const plan = db.query(`EXPLAIN QUERY PLAN ${sql}`).values();
    assert.match(String(plan), /SEARCH .* USING COVERING INDEX/);
    console.log(plan[0]?.[3]);
  }
  db.clearQueryCache();
  db.exec(`DROP INDEX target_orders;
    DROP INDEX work_offers;
    DROP INDEX held_targets;
    ANALYZE;`);
  for (const [index, sql] of LOOKUPS.entries()) {
    const plan = db.query(`EXPLAIN QUERY PLAN ${sql} /* baseline */`).values();
    console.log(plan[0]?.[3]);
    assert.deepEqual(db.query(sql).values(), expected[index]);
  }
}

function checkReplayRows(db: Database): void {
  // Both alternatives retain permanent uniqueness on the logical replay key.
  // Insert identical rows into full and partial secondary indexes.
  db.exec(`CREATE UNIQUE INDEX full_message ON replay(caller,operation,message_id);
    CREATE INDEX full_expiry ON replay(p,retain_until);
    INSERT INTO replay SELECT 'h','OP-HOST-04','k'||work_id,'work','digest','op'||work_id,'{}',NULL,NULL,1 FROM work_order;`);
  console.log(
    db
      .query(`SELECT name, SUM(pgsize)/1024 AS KiB FROM dbstat
    WHERE name IN ('replay_message','replay_expiry','full_message','full_expiry')
    GROUP BY name ORDER BY name`)
      .all(),
  );
  db.clearQueryCache();
  db.exec("DROP INDEX full_message; DROP INDEX full_expiry");
  db.exec("INSERT INTO partition_head VALUES ('repo:r','repo',0,NULL,NULL)");
  const batch = db.prepare(`INSERT INTO replay VALUES
    ('h','OP-SRC-06',?,'repo:r','digest',?,'{}',?,'msg',1)`);
  batch.run("k", "first", 999);
  assert.throws(() => batch.run("k2", "second", null), /UNIQUE constraint/);
  assert.deepEqual(
    db
      .query(
        "SELECT retry_key FROM replay WHERE p='repo:r' AND retain_until<=999",
      )
      .values(),
    [["k"]],
  );
  const negativeReplay = db.prepare(`INSERT INTO replay VALUES
    ('h','OP-SRC-06',?,'repo:r','digest',?,'{}',NULL,'msg',?)`);
  assert.throws(
    () => negativeReplay.run("neg", "neg-op", -1),
    /CHECK constraint/,
  );
  negativeReplay.finalize();
  assert.throws(
    () =>
      db.exec(`INSERT INTO work_order VALUES ('work','wneg','tneg',1,1,NULL,1,'{}');
        INSERT INTO attempt VALUES ('work','wneg',1,'h','boot',1,'lneg',999,NULL,NULL,NULL,-1)`),
    /CHECK constraint/,
  );
}

/** Check the authority schema and query plans in the tree rooted at `root`. */
export function checkAuthority(
  root = resolve(import.meta.dir, "..", ".."),
): void {
  const defs = loadDefs(root);
  const db = seedDatabase(root);
  checkEffectRows(db, defs);
  checkConsumeTime(db);
  checkLookups(db);
  checkReplayRows(db);
  assert.deepEqual(db.query("PRAGMA foreign_key_check").values(), []);
  db.close();
}

if (import.meta.main) checkAuthority();
