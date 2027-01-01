// Scope: the rows that a decision writes, as a recovery entry has them. Both
// engines must give the same bytes for the same writes, and each must be able
// to write back what the other recorded.
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { type SQL, sql } from "drizzle-orm/sql";
import {
  connect,
  type Queries,
} from "../../packages/hub/src/storage/connection.ts";
import {
  openPostgresStorage,
  provisionPostgres,
} from "../../packages/hub/src/storage/postgres/connection.ts";
import {
  postgresRecoveryRows,
  RECORDING,
} from "../../packages/hub/src/storage/postgres/row-changes.ts";
import { canonicalJson } from "../../packages/hub/src/storage/records.ts";
import {
  RECORDED_TABLES,
  recoveryRows,
} from "../../packages/hub/src/storage/row-changes.ts";
import { fixture, instance } from "../design/hub-storage-fixture.ts";
import { disposableDatabase } from "./postgres-test-database.ts";
import { change } from "./recovery-log/newer-entry.ts";

const address = process.env.JIG_HUB_POSTGRES_TEST_URL;

/** Every character that JSON writes in a way of its own, and some it doesn't. */
const odd = `${Array.from({ length: 31 }, (_, at) => String.fromCharCode(at + 1)).join("")}"\\/\u007f\u0080\u2028\u2029é𝒳`;
/** With the one that PostgreSQL's text can't hold, and those that stand for it. */
const oddest = `${odd}\0\\u0000\uFDD0\\ufdd0\0\uFDD1`;
const event = (family: string, entity: string, body: string, revision = 1) =>
  sql`INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
    VALUES ('directory',${family},${entity},${revision},${odd},${Number.MAX_SAFE_INTEGER},${body})`;
const action = (id: string, receipt: string | null) =>
  sql`INSERT INTO pending_delivery VALUES ('directory',${id},${id},'slack-action:one',NULL,5,'{}',${receipt})`;

/** What a settled or waiting chat action may have for a receipt. */
const receipts = [
  null,
  "",
  "{",
  "[]",
  "1",
  '"done"',
  "{}",
  '{"status":"pending"}',
  '{"status":1}',
  '{"status":"done"}',
  '{"status":"refused","refusalReason":"because"}',
  '{"status":"done","evidenceRev":3,"evidenceDigest":"d"}',
  '{ "status":"done","evidenceRev":3.0,"evidenceDigest":"d"}',
  '{"status":"done","evidenceRev":0,"evidenceDigest":"d"}',
  '{"status":"done","evidenceRev":1.5,"evidenceDigest":"d"}',
  '{"status":"done","evidenceRev":"3","evidenceDigest":"d"}',
  '{"status":"done","evidenceRev":3,"evidenceDigest":""}',
  '{"status":"done","evidenceRev":3}',
  '{"status":"done","evidenceRev":null}',
  '{"status":"done","evidenceDigest":"d"}',
  '{"status":"pending","status":"done"}',
  // Escapes of what no PostgreSQL text can hold, and what only looks like one.
  String.raw`{"status":"done","evidenceRev":3,"evidenceDigest":"\u0000"}`,
  String.raw`{"status":"done","evidenceRev":3,"evidenceDigest":"\ud83d"}`,
  String.raw`{"status":"done","refusalReason":"\\\u0000\uDE00 \\u0000"}`,
  String.raw`{"status":"done\u0000"}`,
  String.raw`{"\u0000status":"done"}`,
  String.raw`{"status":"\u0064one"}`,
  String.raw`{"status":"done","text":\u0000}`,
  // JavaScript rounds a number before it looks whether it is a whole one.
  ...[
    "3.0000000000000001",
    "9007199254740991",
    "9007199254740992",
    "9007199254740991.4",
    "0.9999999999999999999",
    "1e2",
    "1e400",
    "1e-400",
    "1e999999",
    "-3",
  ].map((rev) => `{"status":"done","evidenceRev":${rev},"evidenceDigest":"d"}`),
];

/** A table whose rows have a number needs its columns named. */
const charge = sql.raw(
  "(p,provider,account_id,charge_id,revision,binding,work_id,occurred_ms,merge_ms,amount_micro,currency,conflicted,boundary)",
);

/** A trusted read of a pull request's head, which the schema's triggers see. */
const headRead = (revision: number, observedMs: number, digit: string) =>
  sql`INSERT INTO observation(p,source,event_id,revision,binding,observed_ms,coverage,details)
    VALUES ('work','forge','pull',${revision},'pull',${observedMs},'complete',
      ${JSON.stringify({ trust: "trusted", observation: { headSha: digit.repeat(40), state: "open" } })})`;

/** One decision after another: its partition and what it writes. */
const decisions: readonly (readonly [string, readonly SQL[]])[] = [
  [
    "directory",
    [
      event("access", oddest, `{"text":${JSON.stringify(oddest)}}`),
      event("access", "b", "{}"),
    ],
  ],
  [
    "directory",
    [
      sql`UPDATE event_record SET body='{"n":1}',binding='' WHERE family='access' AND entity=${oddest}`,
    ],
  ],
  [
    "directory",
    [
      event("access", "b", "[]", 2),
      sql`DELETE FROM event_record WHERE family='access' AND entity='b' AND revision=1`,
    ],
  ],
  // A chat link from before its key was hashed, and one from after.
  [
    "directory",
    [
      event("chat-link", odd, "{}"),
      event("chat-link", "chat-link:sha256:x", "{}"),
    ],
  ],
  [
    "directory",
    [sql`DELETE FROM event_record WHERE family='chat-link' AND entity=${odd}`],
  ],
  ["directory", [sql`DELETE FROM event_record WHERE family='chat-link'`]],
  ["directory", receipts.map((receipt, at) => action(`d${at}`, receipt))],
  ...receipts.map(
    (_, at) =>
      [
        "directory",
        [
          sql`UPDATE pending_delivery SET due_ms=6,receipt='{"status":"done"}' WHERE delivery_id=${`d${at}`}`,
        ],
      ] as const,
  ),
  ["directory", [sql`DELETE FROM pending_delivery WHERE delivery_id='d3'`]],
  // The kept changes of a head are no part of an entry, also where a read comes
  // late or goes and the triggers write more rows than the decision did.
  ["work", [headRead(1, 10, "a"), headRead(2, 20, "b"), headRead(3, 30, "b")]],
  ["work", [headRead(4, 25, "a")]],
  ["work", [sql`DELETE FROM observation WHERE source='forge' AND revision<4`]],
  [
    "work",
    [
      sql`INSERT INTO work_order VALUES ('work','w','target',1,1,NULL,1,'{}')`,
      sql`INSERT INTO attempt VALUES ('work','w',1,'host','boot',1,'lease',1000,NULL,NULL,NULL,1)`,
      sql`INSERT INTO effect VALUES ('work','r','w',1,${"a".repeat(32)},'launch','{}','digest',1000,'running','{}',5)`,
    ],
  ],
  // The number of a row is no part of the entry, whichever row it is of.
  [
    "work",
    [
      sql`INSERT INTO charge ${charge} VALUES ('work','engine','bill','one',1,'b',NULL,1,NULL,0,'USD',0,NULL)`,
      sql`INSERT INTO charge ${charge} VALUES ('work','engine','bill','one',2,'b','w',1,NULL,9,'USD',0,NULL)
        ON CONFLICT(p,provider,account_id,charge_id) DO UPDATE SET revision=excluded.revision,conflicted=1`,
      sql`UPDATE effect SET status='settled' WHERE reservation='r'`,
    ],
  ],
  // Every table of schema 14 (topics, decisions, tasks and the shelf) records
  // identical redo bytes on both engines and replays across them.
  [
    "work",
    [
      sql`INSERT INTO topics_used VALUES (1,100)`,
      sql`INSERT INTO topic VALUES ('work','t1','active','off',1,1,1,0,1,'td1',100,NULL)`,
      sql`INSERT INTO topic_member VALUES ('work','person:11111111111111111111111111111111','t1','owner')`,
      sql`INSERT INTO topic_lead VALUES ('work','t1',1,'person:11111111111111111111111111111111','session:11111111111111111111111111111111','kd1',0,100,NULL,NULL)`,
      sql`INSERT INTO ask VALUES ('work','a1','t1','decision',1,1,'cd1','open','ordinary','opt-a','b1','phone','person:11111111111111111111111111111111',1,1,0,100,500,900,NULL)`,
      sql`INSERT INTO ask VALUES ('work','a2','t1','decision',2,1,'cd2','open','ordinary',NULL,'b1','computer','person:11111111111111111111111111111111',0,1,0,101,NULL,NULL,NULL)`,
      sql`INSERT INTO ask_revision VALUES ('work','a1',1,'cd1','obj-1',100)`,
      sql`INSERT INTO ask_answer VALUES ('work','a1',1,1,'cd1','opt-a','person:11111111111111111111111111111111',NULL,'browser','ans-d1',120,NULL,NULL)`,
      sql`INSERT INTO ask_link VALUES ('work','t1','a1','affects','a2','opt-a',1)`,
      sql`INSERT INTO ask_cause VALUES ('work','a2','answer','a1',1,120,NULL)`,
      sql`INSERT INTO subject_link VALUES ('work','t1','a1','repo:r1','pr:42','about','merged')`,
      sql`INSERT INTO shelf_item VALUES ('work','s1','person:11111111111111111111111111111111','nd1','sd1',1)`,
      sql`INSERT INTO shelf_banned VALUES ('work','sha256:bad',130)`,
      sql`INSERT INTO shelf_version VALUES ('work','s1',1,'page','sha256:m1','sha256:st1',2048,'txd1','session:11111111111111111111111111111111',NULL,0,100,'person:11111111111111111111111111111111',NULL,NULL,NULL)`,
      sql`INSERT INTO topic_shelf VALUES ('work','t1','s1',1,1,105)`,
      sql`INSERT INTO citation VALUES ('work','a1',1,'s1',1,'opt-a')`,
      sql`INSERT INTO entry_comment VALUES ('work','c1','t1','a1',1,'person:11111111111111111111111111111111','session:11111111111111111111111111111111',1,1,'cmtd1',115,NULL)`,
    ],
  ],
  [
    "work",
    [
      sql`UPDATE ask SET state='answered',answer_no=1,closed_ms=120 WHERE p='work' AND ask_id='a1'`,
      sql`UPDATE entry_comment SET removed_ms=140 WHERE p='work' AND comment_id='c1'`,
      sql`DELETE FROM ask_cause WHERE p='work' AND ask_id='a2' AND cause='answer' AND source='a1' AND cause_no=1`,
    ],
  ],
];

const bytes = (payload: Uint8Array) => new TextDecoder().decode(payload);

async function engines() {
  const f = fixture();
  const { sqlite } = connect(f.config);
  const lite = drizzle(sqlite);
  const database = await disposableDatabase(address ?? "", "storage", [], "C");
  const config = { url: database.url.href, instance, timeoutMs: 30_000 };
  await provisionPostgres(config);
  const store = await openPostgresStorage(config);
  for (const text of RECORDING) store.db.run(text);
  const rows = recoveryRows(sqlite);
  const own = postgresRecoveryRows(store.db);
  const begin = rows.capture();
  /** Run a decision, take what it wrote, and keep it or not. */
  const decide =
    (
      db: Queries,
      capture: (partition: string) => (discarded: bigint) => Uint8Array,
    ) =>
    (
      partition: string,
      writes: readonly SQL[],
      isKept: boolean,
      discarded = 0n,
    ) => {
      db.run(sql`BEGIN`);
      try {
        const take = capture(partition);
        for (const write of writes) db.run(write);
        return take(discarded);
      } finally {
        db.run(isKept ? sql`COMMIT` : sql`ROLLBACK`);
      }
    };
  const all = (db: Queries) =>
    RECORDED_TABLES.map((table) => {
      const names = rows
        .columns(table)
        .map((name) => `"${name}"`)
        .join(",");
      return [
        table,
        db.all(sql.raw(`SELECT ${names} FROM ${table} ORDER BY ${names}`)),
      ];
    });
  return {
    sqlite: {
      decide: decide(lite, begin),
      apply: rows.apply,
      all: () => all(lite),
    },
    postgres: {
      db: store.db,
      decide: decide(store.db, own.capture),
      apply(partition: string, payload: Uint8Array) {
        store.db.run(sql`BEGIN`);
        own.apply(partition, payload);
        store.db.run(sql`COMMIT`);
      },
      all: () => all(store.db),
    },
    async [Symbol.asyncDispose]() {
      sqlite.close();
      f[Symbol.dispose]();
      store[Symbol.dispose]();
      await database[Symbol.asyncDispose]();
    },
  };
}

test.skipIf(!address)(
  "both engines record the same bytes, and each writes back what the other recorded",
  async () => {
    await using both = await engines();
    for (const [at, [partition, writes]] of decisions.entries()) {
      // One engine decides and the other gets the entry, in turn.
      const [first, second] =
        at % 2 ? [both.postgres, both.sqlite] : [both.sqlite, both.postgres];
      const other = second.decide(partition, writes, false);
      const payload = first.decide(partition, writes, true);
      expect(bytes(other)).toBe(bytes(payload));
      second.apply(partition, payload);
      expect(second.all()).toEqual(first.all());
      // It fits once: the rows are no longer those that it was made from.
      expect(() => second.apply(partition, payload)).toThrow(
        "invalid recovery row change",
      );
      if (second === both.postgres) both.postgres.db.run(sql`ROLLBACK`);
    }
  },
  60_000,
);

test.skipIf(!address)(
  "a write that no trigger recorded, or one of another partition, gives no entry",
  async () => {
    await using both = await engines();
    const order = sql`INSERT INTO work_order VALUES ('work','w','target',1,1,NULL,1,'{}')`;
    const head = sql`INSERT INTO partition_head VALUES ('host:a','host',0,NULL,NULL)`;
    for (const { decide } of [both.sqlite, both.postgres]) {
      for (const [partition, writes] of [
        ["work", []],
        ["work", [order, head]],
        ["directory", [order]],
      ] as const)
        expect(() => decide(partition, writes, false)).toThrow(
          "invalid recovery row change",
        );
      expect(bytes(decide("work", [order], false))).toContain("work_order");
    }
    // What a savepoint took back was counted, and is in no entry.
    const halfway = [
      order,
      sql`SAVEPOINT half`,
      sql`UPDATE work_order SET target='other'`,
      sql`ROLLBACK TO half`,
    ];
    for (const { decide } of [both.sqlite, both.postgres]) {
      expect(() => decide("work", halfway, false)).toThrow(
        "invalid recovery row change",
      );
      expect(bytes(decide("work", halfway, false, 2n))).toBe(
        bytes(decide("work", [order], false)),
      );
    }
    // A session that asked for no record writes none, and needs no table.
    const { db } = both.postgres;
    db.run("SET hub.redo = 'off'");
    expect(() => both.postgres.decide("work", [order], false)).toThrow(
      "invalid recovery row change",
    );
  },
  60_000,
);

test.skipIf(!address)(
  "a value that a constraint refuses is named the same by both engines",
  async () => {
    await using both = await engines();
    const row = ["directory", "upkeep", "one", 1, "one", 1, null];
    const payload = new TextEncoder().encode(
      canonicalJson([change("event_record", row)]),
    );
    for (const { apply } of [both.sqlite, both.postgres])
      expect(() => apply("directory", payload)).toThrow(
        expect.objectContaining({
          code: "invalid-database",
          problem: "refused-value",
          of: { kind: "event_record", family: "upkeep" },
        }),
      );
    both.postgres.db.run(sql`ROLLBACK`);
  },
  60_000,
);
