import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { migrateHub } from "../../design/hub-storage/sqlite-schema.ts";
import registry from "../../design/hub-protocol/schemas/registry.json";

const decisions = readFileSync(
  new URL("../../design/hub-storage/operations.md", import.meta.url),
  "utf8",
).split("\n");
const week = 7 * 24 * 60 * 60 * 1000;

// event_record's primary key is (p, family, entity, revision). A retention
// trim names the whole key so a sibling partition or revision keeps its row.
const eventKey = (family: string) =>
  `p = $p AND family='${family}' AND entity = $entity AND revision = $revision`;

function keyed(db: Database, operation: string) {
  db.exec(
    "INSERT INTO partition_head VALUES ('work','work',0,NULL,NULL),('directory','directory',0,NULL,NULL)",
  );
  const record = db.prepare(`INSERT INTO replay
    (caller,operation,retry_key,p,payload_digest,op_id,outcome,message_id,received_ms)
    VALUES ('caller',?,'key',?,'digest',?,'original',?,0)`);
  record.run(operation, "work", "first", "message");
  expect(() => record.run(operation, "directory", "second", "other")).toThrow(
    /UNIQUE constraint failed: replay.caller, replay.operation, replay.retry_key/,
  );
  const retry =
    db.prepare(`SELECT CASE WHEN payload_digest=? THEN outcome ELSE 'key-reused' END
    FROM replay WHERE caller='caller' AND operation=? AND retry_key='key'`);
  // Ordinary retention cannot evict an unbounded replay obligation.
  db.prepare("DELETE FROM replay WHERE retain_until <= ?").run(
    Number.MAX_SAFE_INTEGER,
  );
  expect(retry.values("digest", operation)).toEqual([["original"]]);
  expect(retry.values("changed", operation)).toEqual([["key-reused"]]);
}

function delivery(db: Database, operation: string) {
  const receive = db.prepare(`INSERT INTO event_record VALUES
    (?, 'delivery', ?, ?, 'target', 0, ?) ON CONFLICT DO NOTHING`);
  const admit = (p: string, entity: string, revision: number, hint: string) =>
    receive.run(
      p,
      entity,
      revision,
      JSON.stringify({ providerDeliveryId: hint }),
    ).changes;
  const trim = db.prepare(`DELETE FROM event_record
    WHERE ${eventKey("delivery")} AND occurred_ms + $week <= $now
    AND $pending = 0 AND $obligation = 0`);
  const first = `${operation}/first`;
  const second = `${operation}/second`;
  expect(admit("repo:r", first, 1, "first")).toBe(1);
  expect(admit("repo:r", second, 1, "second")).toBe(1);
  expect(admit("repo:s", first, 1, "other partition")).toBe(1);
  expect(admit("repo:r", first, 2, "later revision")).toBe(1);
  expect(admit("repo:r", first, 1, "different unsigned hint")).toBe(0);
  expect(
    trim.run({
      $p: "repo:r",
      $entity: first,
      $revision: 1,
      $week: week,
      $now: week - 1,
      $pending: 0,
      $obligation: 0,
    }).changes,
  ).toBe(0);
  expect(
    trim.run({
      $p: "repo:r",
      $entity: first,
      $revision: 1,
      $week: week,
      $now: week,
      $pending: 1,
      $obligation: 0,
    }).changes,
  ).toBe(0);
  expect(
    trim.run({
      $p: "repo:r",
      $entity: first,
      $revision: 1,
      $week: week,
      $now: week + 1,
      $pending: 0,
      $obligation: 1,
    }).changes,
  ).toBe(0);
  expect(
    trim.run({
      $p: "repo:r",
      $entity: first,
      $revision: 1,
      $week: week,
      $now: week + 1,
      $pending: 0,
      $obligation: 0,
    }).changes,
  ).toBe(1);
  // The sibling partition, later revision and other delivery keep their rows.
  expect(
    db
      .query(
        "SELECT p, entity, revision FROM event_record WHERE family='delivery' ORDER BY p, entity, revision",
      )
      .values(),
  ).toEqual([
    ["repo:r", first, 2],
    ["repo:r", second, 1],
    ["repo:s", first, 1],
  ]);
  expect(
    trim.run({
      $p: "repo:r",
      $entity: second,
      $revision: 1,
      $week: week,
      $now: week + 1,
      $pending: 0,
      $obligation: 0,
    }).changes,
  ).toBe(1);
  expect(
    trim.run({
      $p: "repo:r",
      $entity: first,
      $revision: 2,
      $week: week,
      $now: week + 1,
      $pending: 0,
      $obligation: 0,
    }).changes,
  ).toBe(1);
  expect(
    db
      .query(
        "SELECT p, entity, revision FROM event_record WHERE family='delivery' ORDER BY p, entity, revision",
      )
      .values(),
  ).toEqual([["repo:s", first, 1]]);
}

// A disposable journal models the caller's independent local store.
function handoff(local: Database, operation: string) {
  local.exec(
    "CREATE TABLE journal(invocation TEXT PRIMARY KEY, chain TEXT NOT NULL)",
  );
  const send = local.prepare(
    "INSERT INTO journal VALUES (?, 'tip') ON CONFLICT DO NOTHING",
  );
  const forget = local.prepare(
    "DELETE FROM journal WHERE invocation = $invocation AND $ack=1 AND $proofs=0 AND $rollback=0",
  );
  const second = `${operation}/second`;
  expect(send.run(operation).changes).toBe(1);
  expect(send.run(second).changes).toBe(1);
  expect(
    forget.run({ $invocation: operation, $ack: 0, $proofs: 0, $rollback: 0 })
      .changes,
  ).toBe(0);
  expect(
    forget.run({ $invocation: operation, $ack: 1, $proofs: 1, $rollback: 0 })
      .changes,
  ).toBe(0);
  expect(
    forget.run({ $invocation: operation, $ack: 1, $proofs: 0, $rollback: 1 })
      .changes,
  ).toBe(0);
  expect(send.run(operation).changes).toBe(0);
  expect(
    forget.run({ $invocation: operation, $ack: 1, $proofs: 0, $rollback: 0 })
      .changes,
  ).toBe(1);
  expect(local.query("SELECT invocation FROM journal").values()).toEqual([
    [second],
  ]);
  expect(
    forget.run({ $invocation: second, $ack: 1, $proofs: 0, $rollback: 0 })
      .changes,
  ).toBe(1);
}

const probes = {
  "read-idempotent": [
    "R",
    (db: Database, operation: string) => {
      db.prepare(
        "INSERT INTO access_revision VALUES ('work',?,1,NULL,'digest','scope',10,1),('directory',?,2,NULL,'other','scope',30,1)",
      ).run(operation, operation);
      const read = db.prepare(
        "SELECT grant_rev FROM access_revision WHERE p='work' AND subject=$subject AND enabled=1 AND expires_ms>$now AND $evidenceExpiry>$now",
      );
      expect(
        read.values({ $subject: operation, $now: 1, $evidenceExpiry: 5 }),
      ).toEqual([[1]]);
      expect(
        read.values({ $subject: operation, $now: 5, $evidenceExpiry: 5 }),
      ).toEqual([]);
      expect(
        read.values({ $subject: operation, $now: 10, $evidenceExpiry: 20 }),
      ).toEqual([]);
      expect(db.query("SELECT * FROM replay").values()).toEqual([]);
    },
  ],
  "keyed-replay": ["K", keyed],
  "state-idempotent": [
    "S",
    (db: Database, operation: string) => {
      if (operation === "OP-SRC-01" || operation === "OP-SRC-02")
        return delivery(db, operation);
      const sql = `INSERT INTO source_fence VALUES ('work',?,?)
      ON CONFLICT(p,target) DO UPDATE SET latest=excluded.latest WHERE excluded.latest>latest`;
      const advance = db.prepare(sql);
      expect(advance.run(operation, 2).changes).toBe(1);
      expect(advance.run(operation, 2).changes).toBe(0);
      using restored = Database.deserialize(db.serialize());
      expect(restored.prepare(sql).run(operation, 1).changes).toBe(0);
      expect(
        restored.query("SELECT latest FROM source_fence").values(),
      ).toEqual([[2]]);
    },
  ],
  "at-most-once-no-retry": [
    "A",
    (db: Database, operation: string) => {
      const spend = db.prepare(
        "INSERT INTO event_record VALUES (?, 'audit', ?, ?, 'attempt', 0, 'spent') ON CONFLICT DO NOTHING",
      );
      const trim = db.prepare(
        `DELETE FROM event_record WHERE ${eventKey("audit")} AND $risk=0 AND $restore=0`,
      );
      const second = `${operation}/second`;
      expect(spend.run("directory", operation, 1).changes).toBe(1);
      expect(spend.run("directory", second, 1).changes).toBe(1);
      expect(spend.run("repo:r", operation, 1).changes).toBe(1);
      expect(spend.run("directory", operation, 2).changes).toBe(1);
      expect(
        trim.run({
          $p: "directory",
          $entity: operation,
          $revision: 1,
          $risk: 1,
          $restore: 0,
        }).changes,
      ).toBe(0);
      expect(
        trim.run({
          $p: "directory",
          $entity: operation,
          $revision: 1,
          $risk: 0,
          $restore: 1,
        }).changes,
      ).toBe(0);
      expect(spend.run("directory", operation, 1).changes).toBe(0);
      expect(
        trim.run({
          $p: "directory",
          $entity: operation,
          $revision: 1,
          $risk: 0,
          $restore: 0,
        }).changes,
      ).toBe(1);
      // The sibling partition, later revision and other event keep their rows.
      expect(
        db
          .query(
            "SELECT p, entity, revision FROM event_record WHERE family='audit' ORDER BY p, entity, revision",
          )
          .values(),
      ).toEqual([
        ["directory", operation, 2],
        ["directory", second, 1],
        ["repo:r", operation, 1],
      ]);
      expect(
        trim.run({
          $p: "directory",
          $entity: second,
          $revision: 1,
          $risk: 0,
          $restore: 0,
        }).changes,
      ).toBe(1);
      expect(
        db
          .query(
            "SELECT p, entity, revision FROM event_record WHERE family='audit' ORDER BY p, entity, revision",
          )
          .values(),
      ).toEqual([
        ["directory", operation, 2],
        ["repo:r", operation, 1],
      ]);
    },
  ],
  "local-one-use-handoff": ["L", handoff],
} as const;

for (const op of registry.operations) {
  const cases = [
    { kind: op.kind, idempotencyClass: op.idempotencyClass },
    ...(op.subOperations ?? []).map((sub) => ({
      kind:
        "requestKind" in sub ? `${sub.requestKind} @ ${sub.route}` : sub.route,
      idempotencyClass: sub.idempotencyClass,
    })),
  ];
  for (const [index, { kind, idempotencyClass }] of cases.entries()) {
    test(`${op.opId} ${kind} — ${idempotencyClass}`, () => {
      assert(Object.hasOwn(probes, idempotencyClass));
      const [letter, probe] = probes[idempotencyClass as keyof typeof probes];
      const prefix = `| \`${op.opId}\` | \`${kind}\` | ${letter} |`;
      expect(decisions.filter((row) => row.startsWith(prefix))).toHaveLength(1);
      using db = new Database(":memory:");
      if (letter !== "L") migrateHub(db);
      probe(db, index === 0 ? op.opId : `${op.opId}/${kind}`);
    });
  }
}
