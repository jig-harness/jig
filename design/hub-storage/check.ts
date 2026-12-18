// Run from the repository root with bun design/hub-storage/check.ts.
import { Database } from "bun:sqlite";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { checkApprovals } from "./check-approvals.ts";
import { checkDelivery } from "./check-delivery.ts";
import { checkEvidence } from "./check-evidence.ts";
import { checkFactMatrix, factMatrixContext } from "./check-fact-matrix.ts";

/** Check the storage schemas, decisions, replay and matrix for `root`. */
export async function checkStorage(
  root = resolve(import.meta.dir, "..", ".."),
): Promise<void> {
  const storageDir = join(root, "design", "hub-storage");
  const read = (file: string) => readFileSync(join(storageDir, file), "utf8");
  const registry: {
    operations: {
      opId: string;
      kind: string;
      idempotencyClass: string;
      subOperations?: (
        | { requestKind: string; route: string; idempotencyClass: string }
        | { route: string; idempotencyClass: string }
      )[];
    }[];
  } = JSON.parse(
    readFileSync(
      join(root, "design", "hub-protocol", "schemas", "registry.json"),
      "utf8",
    ),
  );
  const classes = {
    "read-idempotent": "R",
    "state-idempotent": "S",
    "keyed-replay": "K",
    "at-most-once-no-retry": "A",
    "local-one-use-handoff": "L",
  };
  const rows = (file: string) =>
    read(file)
      .split("\n")
      .filter((line) => line.startsWith("| "))
      .slice(2)
      .map((line) =>
        line
          .split("|")
          .slice(1, -1)
          .map((cell) => cell.trim().replace(/^`([^`]+)`$/, "$1")),
      );
  const operations = rows("operations.md");
  const compareRows = (
    left: (string | undefined)[],
    right: (string | undefined)[],
  ) => {
    for (
      let index = 0;
      index < Math.max(left.length, right.length);
      index += 1
    ) {
      const compared = (left[index] ?? "").localeCompare(right[index] ?? "");
      if (compared !== 0) return compared;
    }
    return 0;
  };
  function mappedClass(name: string) {
    assert(Object.hasOwn(classes, name));
    return classes[name as keyof typeof classes];
  }
  const required = registry.operations.flatMap((op) => [
    [op.opId, op.kind, mappedClass(op.idempotencyClass)],
    ...(op.subOperations ?? []).map((sub) => [
      op.opId,
      "requestKind" in sub ? `${sub.requestKind} @ ${sub.route}` : sub.route,
      mappedClass(sub.idempotencyClass),
    ]),
  ]);
  assert.deepEqual(
    operations
      .map(([id, kind, retry, guard, result]) => {
        assert(guard && result, `missing guard or outcome for ${id} ${kind}`);
        return [id, kind, retry];
      })
      .sort(compareRows),
    required.sort(compareRows),
  );
  const db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys=ON");
  db.exec(read("authority.sql"));
  db.exec(read("inventory.sql"));
  // An instance starts with no enrollments, access, attempts or replay keys.
  db.exec(`INSERT INTO instance_root VALUES (1,'new',1,'manifest',360000);
    INSERT INTO partition_head VALUES ('directory','directory',0,NULL,NULL),('work','work',0,NULL,NULL)`);
  for (const table of ["credential", "access_revision", "attempt", "replay"]) {
    assert.deepEqual(db.query(`SELECT * FROM ${table}`).values(), []);
  }
  assert.throws(
    () =>
      db.exec(
        "INSERT INTO partition_head VALUES ('second','work',0,NULL,NULL)",
      ),
    /CHECK constraint/,
  );
  assert.throws(
    () =>
      db.exec(
        "INSERT INTO host_profile VALUES ('directory','h','shared','person',1,1,1,'{}')",
      ),
    /CHECK constraint/,
  );
  // One owner per repository. Keep the generation floor on release.
  db.exec(
    "INSERT INTO owner_lease VALUES ('work','r',1,'lease','h','boot',1,10,NULL)",
  );
  assert.throws(
    () =>
      db.exec(
        "INSERT INTO owner_lease VALUES ('work','r',2,'another','j','boot',1,10,NULL)",
      ),
    /UNIQUE constraint/,
  );
  db.exec("UPDATE owner_lease SET released_ms=5 WHERE repo='r'");
  assert.deepEqual(
    db.query("SELECT generation FROM owner_lease WHERE repo='r'").values(),
    [[1]],
  );
  // A branch can be held before reservation. Only its owning attempt can bind it.
  db.exec(`INSERT INTO work_order VALUES
    ('work','a','item',1,1,NULL,1,'{}');
    INSERT INTO attempt VALUES
      ('work','a',1,'h','boot',1,'lease1',10,NULL,NULL,'done',1),
      ('work','a',2,'h','boot',2,'lease2',20,NULL,NULL,NULL,11);
    INSERT INTO effect VALUES
      ('work','first','a',1,NULL,'git.push','{}','digest',10,'abandoned','{}',NULL),
      ('work','second','a',2,NULL,'git.push','{}','digest',20,'reserved','{}',NULL);
    INSERT INTO exclusive_target VALUES ('work','branch','ref','a',2,NULL)`);
  const bind = db.prepare(
    "UPDATE exclusive_target SET reservation=? WHERE resource_id='ref'",
  );
  assert.throws(() => bind.run("first"), /FOREIGN KEY constraint/);
  assert.throws(() => bind.run("unknown"), /FOREIGN KEY constraint/);
  assert.equal(bind.run("second").changes, 1);
  // Source facts can arrive before enrichment or repository resolution.
  db.exec(`INSERT INTO source_item(p,item,source_kind,source_state,family_revision,evidence_rev,presence)
    VALUES ('tracker:t','item1','issue','open','{}',1,'{}')`);
  db.exec(`INSERT INTO source_item(p,item,source_kind,repo,pr_number,family_revision,evidence_rev,presence)
    VALUES ('repo:r','pull1','pull','r',1,'{}',1,'{}')`);
  assert.equal(
    db
      .query("SELECT COUNT(*) FROM source_item WHERE title IS NULL")
      .values()[0]?.[0],
    2,
  );
  db.exec(`INSERT INTO item_edge VALUES ('tracker:t','item1','pull','repo:r','pull1','a','1'),
    ('tracker:t','item1','pull','repo:r','pull1','b','1');
    DELETE FROM item_edge WHERE assertion_source='a'`);
  assert.equal(
    db.query("SELECT assertion_source FROM item_edge").values()[0]?.[0],
    "b",
  );
  db.exec(`INSERT INTO partition_head VALUES ('repo:r','repo',0,NULL,NULL),('repo:s','repo',0,NULL,NULL);
    INSERT INTO replay(caller,operation,retry_key,message_id,p,payload_digest,op_id,outcome,received_ms)
    VALUES ('c','OP-SRC-06','k','m','repo:r','digest','decision','{}',1)`);
  const otherBatch =
    db.prepare(`INSERT INTO replay(caller,operation,retry_key,message_id,p,payload_digest,op_id,outcome,received_ms)
    VALUES ('c','OP-SRC-06',?,?,'repo:s','changed','other','{}',2)`);
  assert.throws(() => otherBatch.run("k", "other"), /UNIQUE constraint/);
  assert.throws(() => otherBatch.run("other", "m"), /UNIQUE constraint/);
  assert.throws(() => otherBatch.run("other", null), /CHECK constraint/);
  checkEvidence(db);
  checkApprovals(db);
  const facts = checkFactMatrix(
    db,
    read("fact-matrix.md"),
    factMatrixContext(root),
  );
  db.close();
  const delivery = checkDelivery(
    JSON.parse(read("fixtures/worked-delivery.json")) as Parameters<
      typeof checkDelivery
    >[0],
    root,
  );
  const anchor = new Database(":memory:");
  anchor.exec(read("anchor.sql"));
  anchor.close();
  console.log(
    registry.operations.length,
    "operations and",
    required.length - registry.operations.length,
    "suboperations covered, fresh SQLite schemas accepted",
  );
  console.log(
    "fact matrix:",
    Object.entries(facts)
      .map(([decision, count]) => `${count} ${decision.toLowerCase()}`)
      .join(", "),
  );
  console.log(
    `worked delivery: ${delivery.variations} variations in ${delivery.replays} replays`,
  );
}

if (import.meta.main) await checkStorage();
