// Scope: the reads behind the pages of topics on the stored rows alone: each
// uses an index, both engines give the same answers, and a role that changes
// while words are read decides what the reader gets.
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { type SQL as DrizzleSQL, sql } from "drizzle-orm/sql";
import { success } from "../../packages/hub/src/recovery-log/integrity.ts";
import type { Queries } from "../../packages/hub/src/storage/connection.ts";
import {
  openPostgresStorage,
  provisionPostgres,
} from "../../packages/hub/src/storage/postgres/connection.ts";
import { migrateHub } from "../../packages/hub/src/storage/schema.ts";
import { topicPageReads } from "../../packages/hub/src/storage/topic-page-reads.ts";
import type { ReadText } from "../../packages/hub/src/storage/topic-texts.ts";
import { instance } from "../design/hub-storage-fixture.ts";
import { question } from "./hub-topic-write-fixture.ts";
import { disposableDatabase } from "./postgres-test-database.ts";

const address = process.env.JIG_HUB_POSTGRES_TEST_URL;
const [OWNER, LEADER, MEMBER, ASKED] = ["1", "2", "3", "4"].map(
  (digit) => `person:${digit.repeat(32)}`,
) as [string, string, string, string];

/** A topic with every kind of change, three questions and four people. */
const SEED = `
  INSERT INTO topic VALUES ('work','t','active','off',1,8,3,0,2,'head',900,NULL),
    ('work','old','archived','off',1,1,0,0,1,'head',800,NULL),
    ('work','gone','deleted','off',1,1,0,0,1,'head',950,NULL);
  INSERT INTO topic_member VALUES ('work','${OWNER}','t','owner'),('work','${LEADER}','t','may-lead'),
    ('work','${MEMBER}','t','member'),('work','${ASKED}','t','asked'),
    ('work','${OWNER}','old','owner'),('work','${OWNER}','gone','owner');
  INSERT INTO topic_lead VALUES
    ('work','t',1,'${OWNER}','session:${"1".repeat(32)}','k1',0,100,300,'taken-over'),
    ('work','t',2,'${LEADER}','session:${"2".repeat(32)}','k2',0,300,NULL,NULL);
  INSERT INTO ask VALUES
    ('work','a1','t','decision',1,2,'q1-2','answered','ordinary','o1','b','phone','${ASKED}',0,1,1,400,NULL,NULL,600),
    ('work','a2','t','decision',2,1,'q2','withdrawn','ordinary','o1','b','phone','${OWNER}',0,1,0,410,NULL,NULL,600),
    ('work','a3','t','decision',3,1,'q3','open','ordinary','o1','b','phone','${OWNER}',1,1,0,420,NULL,NULL,NULL),
    ('work','task','t','task',1,1,'t1','open','ordinary',NULL,'b','phone','${OWNER}',1,1,0,430,NULL,NULL,NULL);
  INSERT INTO ask_revision VALUES ('work','a1',1,'q1-1','words-1',400),('work','a1',2,'q1-2','words-2',500),
    ('work','a2',1,'q2','words-3',410),('work','a3',1,'q3','words-4',420),('work','task',1,'t1','words-5',430);
  INSERT INTO ask_answer VALUES
    ('work','a1',1,1,'q1-1','o1','${ASKED}','session:${"1".repeat(32)}','reported',NULL,600,NULL,NULL);
  INSERT INTO ask_link VALUES ('work','t','a3','replaces','a2','',0);
  INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body) VALUES ${[
    ["created", 1],
    ["journal", 1],
    ["lead-taken", 2],
    ["journal", 2],
    ["asked", 2],
    ["answered", 2],
    ["archived", 2],
    ["taken-back", 2],
  ]
    .map(
      ([what, term], at) =>
        `('work','topic-event','t',${at + 1},'t',${(at + 1) * 100},'{"digest":"d","term":${term},"text":"note-${at + 1}","version":1,"what":"${what}"}')`,
    )
    .join(",")};
`;

/** The words by the name of their object. `during` runs at the first one. */
function texts(during?: () => void): ReadText {
  let waits = during;
  return async <Words>({ objectId }: { readonly objectId: string }) => {
    waits?.();
    waits = undefined;
    const words = objectId.startsWith("note-")
      ? { text: objectId }
      : objectId.startsWith("topic-brief:")
        ? {
            title: "A topic",
            brief: { nextAct: "Go", owed: "", running: "", cautions: "" },
          }
        : { question: question(objectId), optionKeys: { o1: "a", o2: "b" } };
    return success(words as Words);
  };
}

function sqlite() {
  using made = new Database(":memory:");
  migrateHub(made);
  made.exec(SEED);
  return Database.deserialize(made.serialize(), { safeIntegers: true });
}

/** Every read, for each person. */
async function everything(db: Queries) {
  const reads = topicPageReads(db, texts());
  const told: Record<string, unknown> = {};
  for (const [name, person] of Object.entries({
    OWNER,
    LEADER,
    MEMBER,
    ASKED,
    nobody: `person:${"9".repeat(32)}`,
  }))
    told[name] = [
      await reads.listTopicPages(person, "active"),
      await reads.listTopicPages(person, "active", {
        topicId: "t",
        changedAtMs: 900,
      }),
      await reads.listTopicPages(person, "archived"),
      await reads.readTopicPage(person, "t"),
      await reads.readTopicSettled(person, "t", 2),
      await reads.readTopicJournal(person, "t", 4),
      await reads.readTopicRecord(person, "t", 1),
      await reads.readTopicRecord(person, "t", 2),
      await reads.readTopicPage(person, "gone"),
    ];
  return told;
}

test("each read uses an index on SQLite without ANALYZE", async () => {
  using db = sqlite();
  const inner = drizzle(db);
  const dialect = new SQLiteSyncDialect();
  const plans: string[] = [];
  await everything({
    all<T>(query: DrizzleSQL) {
      const { sql: text, params } = dialect.sqlToQuery(query);
      plans.push(
        db
          .query<{ detail: string }, SQLQueryBindings[]>(
            `EXPLAIN QUERY PLAN ${text}`,
          )
          .all(...(params as SQLQueryBindings[]))
          .map(({ detail }) => detail)
          .join("\n"),
      );
      return inner.all<T>(query);
    },
    run: (query: DrizzleSQL) => inner.run(query),
  });
  expect(plans.length).toBeGreaterThan(40);
  // The one scan is of the page of topics that the inner query has cut.
  const scans = plans
    .flatMap((plan) => plan.split("\n"))
    .filter((line) => /\bSCAN\b/.test(line));
  expect(new Set(scans)).toEqual(new Set(["SCAN x"]));
  // Nothing is looked up by the partition alone, which holds every topic.
  const wide = plans.flatMap((plan) =>
    plan.split("\n").filter((step) => step.endsWith("(p=?)")),
  );
  expect(wide).toEqual([]);
  // The history of a topic is read from its end, and nothing sorts it.
  const journal = plans.filter(
    (plan) => /event_record/.test(plan) || /SEARCH e /.test(plan),
  );
  expect(journal.length).toBeGreaterThan(0);
  for (const plan of journal) expect(plan).not.toContain("TEMP B-TREE");
  const settled = plans.filter((plan) => plan.includes("ask_topic"));
  expect(settled.length).toBeGreaterThan(0);
});

test("the journal holds what the agent noted, and nothing of lead or access", async () => {
  using db = sqlite();
  const reads = topicPageReads(drizzle(db), texts());
  const shown = await reads.readTopicPage(OWNER, "t");
  expect(shown).toMatchObject({
    ok: true,
    value: {
      lead: { actor: LEADER, sinceMs: 300 },
      // Archiving is the person's act, and an answer is too.
      reported: { atMs: 500, actor: LEADER },
      waiting: [{ number: 3, stopped: true }],
      settledInAll: 2,
      settled: {
        entries: [
          { number: 2, state: "withdrawn", answer: null },
          {
            number: 1,
            question: "Which way for words-1?",
            answer: { actor: ASKED, option: "Left" },
          },
        ],
      },
      journal: {
        entries: [
          { revision: 4, text: "note-4", actor: LEADER },
          { revision: 2, text: "note-2", actor: OWNER },
        ],
        more: false,
      },
    },
  });
  expect(await reads.readTopicRecord(MEMBER, "t", 1)).toMatchObject({
    value: {
      record: {
        wording: 1,
        newest: 2,
        answer: { how: "reported" },
        yours: false,
      },
    },
  });
  expect(await reads.readTopicRecord(OWNER, "t", 2)).toMatchObject({
    value: { record: { replacedBy: [3], yours: false } },
  });
});

test("topics that all close while their titles are read leave the way to the rest", async () => {
  using db = sqlite();
  const id = (at: number) => `topic-${String(at).padStart(3, "0")}`;
  for (let at = 0; at < 60; at += 1)
    db.exec(`INSERT INTO topic VALUES
        ('work','${id(at)}','active','off',1,1,0,0,1,'head',${5_000 - at},NULL);
      INSERT INTO topic_member VALUES ('work','${LEADER}','${id(at)}','owner')`);
  const closing = topicPageReads(
    drizzle(db),
    texts(() =>
      db.exec(
        `DELETE FROM topic_member WHERE topic_id BETWEEN '${id(0)}' AND '${id(49)}'`,
      ),
    ),
  );
  const first = await closing.listTopicPages(LEADER, "active");
  const next = { topicId: id(49), changedAtMs: 4_951 };
  expect(first).toEqual({
    ok: true,
    value: { topics: [], next, archivedInAll: 0 },
  });
  const reads = topicPageReads(drizzle(db), texts());
  const rest = await reads.listTopicPages(LEADER, "active", next);
  if (!rest.ok) throw new Error("no list");
  expect(rest.value.topics.map(({ topicId }) => topicId)).toEqual([
    ...Array.from({ length: 10 }, (_, at) => id(50 + at)),
    "t",
  ]);
  expect(rest.value.next).toBeUndefined();
});

test("a topic that is archived or taken back while titles are read leaves the list of before", async () => {
  using db = sqlite();
  const during = (state: string) =>
    topicPageReads(
      drizzle(db),
      texts(() =>
        db.run(`UPDATE topic SET state='${state}' WHERE topic_id='t'`),
      ),
    );
  const list = async (from: "active" | "archived", to: string) => {
    const read = await during(to).listTopicPages(LEADER, from);
    if (!read.ok) throw new Error("no list");
    const { topics, archivedInAll } = read.value;
    return [topics.map(({ topicId }) => topicId), archivedInAll];
  };
  expect(await list("active", "active")).toEqual([["t"], 0]);
  expect(await list("active", "archived")).toEqual([[], 1]);
  expect(await list("archived", "archived")).toEqual([["t"], 1]);
  expect(await list("archived", "active")).toEqual([[], 0]);
});

test("a role that changes while words are read decides what the reader gets", async () => {
  const role = (to: string) =>
    `UPDATE topic_member SET role='${to}' WHERE principal='${LEADER}'`;
  const gone = `DELETE FROM topic_member WHERE principal='${LEADER}'`;
  using db = sqlite();
  const during = (change: string) =>
    topicPageReads(
      drizzle(db),
      texts(() => db.run(change)),
    );
  const demoted = await during(role("member")).readTopicPage(LEADER, "t");
  expect(demoted).toMatchObject({ value: { topic: { role: "member" } } });
  expect(
    JSON.stringify(demoted, (_, one) =>
      typeof one === "bigint" ? Number(one) : one,
    ),
  ).not.toContain("note-");
  db.run(role("may-lead"));
  expect(await during(role("member")).readTopicJournal(LEADER, "t", 9)).toEqual(
    success(undefined),
  );
  const nothing = success(undefined);
  for (const read of [
    () => during(gone).readTopicPage(LEADER, "t"),
    () => during(gone).readTopicSettled(LEADER, "t", 9),
    () => during(gone).readTopicJournal(LEADER, "t", 9),
    () => during(gone).readTopicRecord(LEADER, "t", 1),
    () => during(role("asked")).readTopicPage(LEADER, "t"),
  ]) {
    db.run(gone);
    db.run(
      `INSERT INTO topic_member VALUES ('work','${LEADER}','t','may-lead')`,
    );
    expect(await read()).toEqual(nothing);
  }
  db.run(gone);
  db.run(`INSERT INTO topic_member VALUES ('work','${LEADER}','t','may-lead')`);
  expect(await during(gone).listTopicPages(LEADER, "active")).toMatchObject({
    value: { topics: [] },
  });
});

test.skipIf(!address)(
  "PostgreSQL gives each person the same answers as SQLite",
  async () => {
    using lite = sqlite();
    await using database = await disposableDatabase(
      address ?? "",
      "storage",
      [],
      "C",
    );
    const config = { url: database.url.href, instance, timeoutMs: 30_000 };
    await provisionPostgres(config);
    await database.owner.unsafe(SEED).simple();
    using store = await openPostgresStorage(config);
    expect(
      store.db.all(sql`SELECT topic_id FROM topic ORDER BY topic_id`),
    ).toHaveLength(3);
    expect(await everything(store.db)).toEqual(await everything(drizzle(lite)));
  },
  60_000,
);
