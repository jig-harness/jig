// Storage-part test (runs on SQLite and on PostgreSQL via hub-postgres-storage):
// a freshly recovered schema 14 Hub writes no topic rows during normal work and
// topic readers stay empty until a future release adds writers.
import { expect, test } from "bun:test";
import { sql } from "drizzle-orm/sql";
import { connect } from "../../packages/hub/src/storage/connection.ts";
import * as storage from "../../packages/hub/src/storage/index.ts";
import { TOPIC_TABLES } from "../../packages/hub/src/storage/schema.ts";
import { topicReadOperations } from "../../packages/hub/src/storage/topics-reads.ts";
import {
  initial,
  recoveryFixture,
  reserveLaunch,
} from "./hub-storage-recovery-fixture.ts";

test("a schema 14 Hub serves existing work with every topic and shelf table empty", async () => {
  using f = recoveryFixture();
  const opened = await storage.recoverHubStorage(f.config, {
    log: f.anchor,
    coordinator: f.anchor,
    expectedFence: initial,
    reason: "reconcile",
    now: () => 200,
  });
  expect(opened.ok).toBe(true);
  if (!opened.ok) throw new Error(opened.code);
  using hub = opened.value;

  const consume = await reserveLaunch(hub);
  expect(await hub.consumeEffect(consume)).toMatchObject({ ok: true });
  await hub.stop();

  const { sqlite, db } = connect(f.config);
  try {
    for (const table of TOPIC_TABLES) {
      const [row] = db.all<{ n: bigint | number }>(
        sql.raw(`SELECT count(*) AS n FROM "${table}"`),
      );
      expect(Number(row?.n ?? 0), table).toBe(0);
    }

    const reads = topicReadOperations(db);
    expect({
      waiting: reads.waitingTopicAsks(
        "person:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      ),
      waitingCount: reads.countWaitingTopicAsks(
        "person:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      ),
      pageAsks: reads.topicPageAsks(
        "person:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "t1",
      ),
      pageCount: reads.countTopicAsks(
        "person:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "t1",
      ),
      timeline: reads.topicPageTimeline(
        "person:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "t1",
      ),
      shelf: reads.topicShelfItems(
        "person:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "t1",
      ),
      subject: reads.openAsksForSubject(
        "person:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "repo:r1",
        "pr:1",
      ),
      effects: reads.answerEffects(
        "person:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "a1",
      ),
      byNum: reads.topicAskByNumber(
        "person:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "t1",
        "decision",
        1,
      ),
      evidence: reads.answerEvidence(
        "person:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "a1",
        1,
      ),
      openVersion: reads.canOpenShelfVersion(
        "person:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "s1",
        1,
      ),
      answerable: reads.answerableTopicAsk({
        actor: "person:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        askId: "a1",
        revision: 1,
        contentDigest: "d1",
        answerSeen: 0,
      }),
    }).toEqual({
      waiting: [],
      waitingCount: 0,
      pageAsks: [],
      pageCount: 0,
      timeline: [],
      shelf: { items: [], more: false },
      subject: { items: [], more: false },
      effects: { items: [], more: false },
      byNum: undefined,
      evidence: { items: [], more: false },
      openVersion: undefined,
      answerable: undefined,
    });
  } finally {
    sqlite.close();
  }
});
