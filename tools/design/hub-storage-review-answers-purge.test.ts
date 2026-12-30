// What a purge does to the comments of a review and their answers, and what a
// restore, a move or another key does to the digest that stands for a thread.
import { expect, test } from "bun:test";
import { join } from "node:path";
import {
  answered,
  answersOf,
  DAY,
  digestWith,
  HOUR,
  kept,
  mark,
  NOON,
  reviewedPull,
  seen,
  seenOf,
  thread,
} from "./hub-review-answers-fixture.ts";

const FIXED = [{ threadId: "T1", answer: "fixed" }] as const;

test("a purge takes the comments and answers from before it, for good", async () => {
  using on = await reviewedPull();
  await on.read([thread("T1", "person")]);
  await on.round(1, ["T1"]);
  await on.say([...FIXED]);
  await on.end();
  const before = join(on.f.dir, "before-purge.sqlite");
  on.f.db.query("VACUUM INTO ?").run(before);
  on.clock.ms += DAY;
  await on.purge();
  await on.settle();
  expect(kept(on.f)).toEqual([]);

  // The next read still shows the old thread beside a new one.
  on.clock.ms += DAY;
  const raised = { atMs: on.clock.ms };
  await on.read([thread("T1", "person"), thread("T2", "automatic", raised)]);
  expect(seen(on.f).map(({ entity }) => entity)).toEqual([mark("T2")]);
  // A round after the purge answers both. What was known of the old one went.
  await on.round(2, ["T1", "T2"]);
  await on.say([...FIXED, { threadId: "T2", answer: "rejected" }], {
    attempt: 2,
  });
  // The report of the first round comes once more.
  await on.propose([...FIXED], { completedAtMs: NOON });
  await on.settle();
  const left = kept(on.f);
  expect(answered(on.f)).toHaveLength(1);
  expect(answersOf(on.f, 2)?.answers).toContainEqual({
    thread: mark("T1"),
    answer: "fixed",
  });
  expect(answersOf(on.f, 2)?.answers).toContainEqual(
    expect.objectContaining({ thread: mark("T2"), raisedBy: "automatic" }),
  );

  await on.reopen();
  await on.settle();
  expect(kept(on.f)).toEqual(left);
  // A copy from before the purge learns of it, and gets the rest from the log.
  await on.reopen({ databasePath: before });
  await on.settle();
  const copy = on.copyAt(before);
  using _db = copy.db;
  expect(kept(copy)).toEqual(left);
});

test("a purge between comment and answer leaves the answer alone", async () => {
  using on = await reviewedPull();
  await on.read([thread("T1", "person")]);
  await on.round(1, ["T1"]);
  on.clock.ms += DAY;
  await on.purge();
  on.clock.ms += HOUR;
  await on.say([...FIXED]);
  await on.settle();
  expect(seen(on.f)).toEqual([]);
  // Whether upkeep came first or the answer, the old comment tells nothing.
  expect(answersOf(on.f)?.answers).toEqual([
    { thread: mark("T1"), answer: "fixed" },
  ]);
});

test("a run that ended before a purge and is reported after it leaves nothing", async () => {
  using on = await reviewedPull();
  await on.round(1, ["T1"]);
  on.clock.ms += DAY;
  await on.purge();
  on.clock.ms += HOUR;
  await on.say([...FIXED], { completedAtMs: NOON });
  expect(kept(on.f)).toEqual([]);
});

test("a purge takes the comments of its whole day, for a row has no more", async () => {
  using on = await reviewedPull();
  await on.purge();
  on.clock.ms += HOUR;
  const later = { atMs: on.clock.ms };
  await on.read([thread("T1", "person", later)]);
  expect(seen(on.f)).toEqual([]);
  on.clock.ms += DAY;
  await on.read([thread("T1"), thread("T2", "person", { atMs: on.clock.ms })]);
  await on.settle();
  await on.reopen();
  await on.settle();
  expect(seen(on.f).map(({ entity }) => entity)).toEqual([mark("T2")]);
});

test("a purge of another repository takes nothing", async () => {
  using on = await reviewedPull();
  await on.read([thread("T1", "person")]);
  await on.round(1, ["T1"]);
  await on.say([...FIXED]);
  const rows = kept(on.f);
  expect(rows).toHaveLength(2);
  on.clock.ms += DAY;
  await on.purge("other");
  await on.settle();
  expect(kept(on.f)).toEqual(rows);
});

test("with another key a thread looks new, and its old rows stay apart", async () => {
  using on = await reviewedPull();
  await on.read([thread("T1", "person")]);
  await on.round(1, ["T1"]);
  await on.say([...FIXED]);
  await on.end();
  const old = kept(on.f);
  await on.reopen({ key: "a new key" });
  on.clock.ms += HOUR;
  await on.read([thread("T1", "person")]);
  await on.round(2, ["T1"]);
  await on.say([...FIXED], { attempt: 2 });
  const anew = digestWith("a new key")(
    "thread",
    'repo:["forge","repository"]',
    "T1",
  );
  expect(anew).not.toBe(mark("T1"));
  expect(seenOf(on.f, "T1")).toBeDefined();
  expect(seen(on.f).map(({ entity }) => entity)).toContain(anew);
  expect(answersOf(on.f, 2)?.answers).toMatchObject([{ thread: anew }]);
  expect(kept(on.f)).toEqual(expect.arrayContaining(old));
});

test("rows that an older release left behind a purge go at the next start", async () => {
  using on = await reviewedPull();
  await on.read([thread("T1", "person")]);
  await on.round(1, ["T1"]);
  await on.say([...FIXED]);
  const rows = kept(on.f);
  expect(rows).toHaveLength(2);
  on.clock.ms += DAY;
  await on.purge();
  await on.settle();
  // The older one records the purge and doesn't know these rows.
  for (const { p, entity, revision, binding, occurred_ms, body } of rows)
    on.f.db.run(
      `INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
        VALUES (?,'review-answers',?,?,?,?,?)`,
      [p, entity, revision, binding, occurred_ms, JSON.stringify(body)],
    );
  await on.reopen();
  await on.settle();
  expect(kept(on.f)).toEqual([]);
});
