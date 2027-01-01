// What became of the comments of a review: who raised each one, as a kind, and
// how an attempt answered it. A row holds no ID, login or text, what nobody said
// stays unknown, and nothing that a host says can refuse its result.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { openSession } from "../../packages/hub/src/storage/postgres/session.ts";
import { standstill } from "../../packages/hub/src/storage/postgres/standstill.ts";
import { digest } from "./hub-measurement-fixture.ts";
import {
  answered,
  answersOf,
  DAY,
  digestOf,
  type Given,
  HEAD,
  HOUR,
  kept,
  type Kind,
  mark,
  MIDNIGHT,
  NEXT_HEAD,
  NOON,
  pullMark,
  reviewedPull,
  seen,
  seenOf,
  thread,
  versionMark,
  WORK,
} from "./hub-review-answers-fixture.ts";
import { imagesOf } from "./hub-storage-recovery-fixture.ts";
import { pull } from "./hub-storage-read-fixture.ts";
import { onPostgres } from "./hub-storage-fixture.ts";

const PATCH = digest("7");
const byThread = (one: { thread: string }, other: { thread: string }) =>
  one.thread < other.thread ? -1 : 1;

test("each comment stays by its digest, with its kind, its version and its day", async () => {
  using on = await reviewedPull();
  on.clock.ms += 2 * DAY;
  await on.read([
    thread("PRRT_person", "person"),
    thread("PRRT_robot", "automatic", { headSha: NEXT_HEAD }),
    thread("PRRT_nobody", undefined, { headSha: null }),
  ]);
  expect(seen(on.f)).toHaveLength(3);
  for (const row of seen(on.f))
    expect(row).toMatchObject({
      p: 'repo:["forge","repository"]',
      revision: 1,
      binding: '["repository"]',
      // The day it was raised, not the time, which GitHub shows beside it.
      occurred_ms: MIDNIGHT,
    });
  expect(seenOf(on.f, "PRRT_person")).toEqual({
    version: 1,
    pull: pullMark("PRRT_person"),
    raisedBy: "person",
    seenOn: versionMark(HEAD),
  });
  expect(seenOf(on.f, "PRRT_robot")).toEqual({
    version: 1,
    pull: pullMark("PRRT_robot"),
    raisedBy: "automatic",
    seenOn: versionMark(NEXT_HEAD),
  });
  expect(seenOf(on.f, "PRRT_nobody")).toEqual({
    version: 1,
    pull: pullMark("PRRT_nobody"),
  });
});

test("nothing in the rows of two comments says that they are on one pull", async () => {
  using on = await reviewedPull();
  await on.read([
    thread("T1", "person"),
    thread("T2", "person", { headSha: NEXT_HEAD }),
  ]);
  const said = seen(on.f).map(({ body }) => [body.pull, body.seenOn]);
  expect(new Set(said.flat()).size).toBe(4);
});

test("a commit stands in no row and in no image of one, only what tells versions apart", async () => {
  using on = await reviewedPull();
  await on.read([
    thread("T1", "person"),
    thread("T2", "person"),
    thread("T3", "person", { headSha: NEXT_HEAD }),
  ]);
  const given = ["T1", "T2", "T3"];
  await on.round(1, given);
  await on.say(given.map((threadId) => ({ threadId, answer: "fixed" })));
  const rows = kept(on.f);
  const images: string[] = [];
  for (const partition of new Set(rows.map(({ p }) => p)))
    images.push(
      ...(await imagesOf(on.f, on.hub().fence, partition, ["review-answers"])),
    );
  expect(rows).toHaveLength(4);
  expect(images).toHaveLength(4);
  const [first, same, other] = given.map(
    (threadId) => seenOf(on.f, threadId)?.seenOn,
  );
  expect(same).toBe(first);
  expect(other).not.toBe(first);
  for (const commit of [HEAD, NEXT_HEAD])
    expect([JSON.stringify(rows), ...images].join()).not.toContain(commit);
});

test("a later read adds what was not known and takes nothing back", async () => {
  const cases: readonly (readonly [Kind, Kind, Kind])[] = [
    // Before, then, and what stays.
    ["person", undefined, "person"],
    ["automatic", undefined, "automatic"],
    [undefined, "person", "person"],
    [undefined, "automatic", "automatic"],
    // The first comment was deleted, and an app wrote the next one.
    ["person", "automatic", "person"],
    ["automatic", "person", "automatic"],
    ["person", "person", "person"],
  ];
  using on = await reviewedPull();
  await on.read(cases.map(([before], n) => thread(`T${n}`, before)));
  const first = seen(on.f);
  on.clock.ms += DAY;
  await on.read(
    cases.map(([before, then], n) =>
      // Another comment is on the next version, and the same one stays on its own.
      thread(`T${n}`, then, { headSha: before ? NEXT_HEAD : HEAD }),
    ),
    NEXT_HEAD,
  );
  for (const [n, [, , stays]] of cases.entries())
    expect(seenOf(on.f, `T${n}`)).toEqual({
      version: 1,
      pull: pullMark(`T${n}`),
      ...(stays && { raisedBy: stays }),
      seenOn: versionMark(HEAD),
    });
  expect(seen(on.f).map(({ occurred_ms }) => occurred_ms)).toEqual(
    first.map(({ occurred_ms }) => occurred_ms),
  );
  // A read that missed a part tells nothing, and takes nothing away.
  const rows = seen(on.f);
  on.clock.ms += DAY;
  await on.read(null, NEXT_HEAD);
  expect(seen(on.f)).toEqual(rows);
});

test("a fact is filled in only by what can be the same comment", async () => {
  type Shown = readonly [Kind, string | null];
  const cases: readonly (readonly [Shown, Shown, Shown])[] = [
    // Before, then on the same day, and what stays.
    [
      [undefined, HEAD],
      ["person", HEAD],
      ["person", HEAD],
    ],
    [
      ["person", null],
      [undefined, HEAD],
      ["person", HEAD],
    ],
    [
      ["person", null],
      ["person", HEAD],
      ["person", HEAD],
    ],
    // The first comment was deleted, and the next one is on another version,
    // on one that nobody knows, or from the other kind.
    [
      [undefined, HEAD],
      ["person", NEXT_HEAD],
      [undefined, HEAD],
    ],
    [
      [undefined, HEAD],
      ["person", null],
      [undefined, HEAD],
    ],
    [
      ["person", null],
      ["automatic", HEAD],
      ["person", null],
    ],
  ];
  using on = await reviewedPull();
  const shown = (of: 0 | 1) =>
    cases.map((one, n) => {
      const [kind, headSha] = one[of];
      return thread(`T${n}`, kind, { headSha });
    });
  await on.read(shown(0));
  on.clock.ms += HOUR;
  await on.read(shown(1));
  for (const [n, [, , [kind, headSha]]] of cases.entries())
    expect(seenOf(on.f, `T${n}`)).toEqual({
      version: 1,
      pull: pullMark(`T${n}`),
      ...(kind && { raisedBy: kind }),
      ...(headSha && { seenOn: versionMark(headSha) }),
    });
});

test("a read that shows some threads whole keeps their comments and no review", async () => {
  using on = await reviewedPull();
  const facts = () =>
    on.f.db
      .query<{ source: string; coverage: string }, []>(
        "SELECT source,coverage FROM observation WHERE source LIKE 'forge-%' ORDER BY observed_ms,source",
      )
      .all();
  const before = facts();
  on.clock.ms += HOUR;
  await on.read(null, HEAD, [thread("T1", "person")]);
  expect(seen(on.f).map(({ entity }) => entity)).toEqual([mark("T1")]);
  // The review itself stays unread, and none of its threads is a fact.
  expect(facts()).toEqual([
    ...before,
    { source: "forge-review-page", coverage: "partial" },
  ]);
  const rows = seen(on.f);
  on.clock.ms += HOUR;
  await on.read(null, HEAD, [thread("T1", "person")]);
  expect(seen(on.f)).toEqual(rows);
});

test("an attempt keeps every answer with what is known of its comment", async () => {
  const given: Given = [
    { threadId: "T1", answer: "fixed" },
    { threadId: "T2", answer: "answered" },
    { threadId: "T3", answer: "deferred" },
    { threadId: "T4", answer: "person" },
    { threadId: "T5", answer: "rejected" },
  ];
  using on = await reviewedPull();
  await on.read([
    thread("T1", "person"),
    thread("T2", "automatic"),
    thread("T3", undefined, { headSha: null }),
    thread("T4", "person", { headSha: null }),
  ]);
  await on.round(
    1,
    given.map(({ threadId }) => threadId),
  );
  on.clock.ms += HOUR;
  await on.say(given, { patchDigest: PATCH });
  expect(answered(on.f)).toEqual([
    {
      p: "work",
      entity: WORK,
      revision: 1,
      binding: '["repository"]',
      occurred_ms: NOON + HOUR,
      body: {
        version: 1,
        hasCommit: true,
        answers: [
          {
            thread: mark("T1"),
            answer: "fixed",
            raisedBy: "person",
            seenOn: versionMark(HEAD),
          },
          {
            thread: mark("T2"),
            answer: "answered",
            raisedBy: "automatic",
            seenOn: versionMark(HEAD),
          },
          { thread: mark("T3"), answer: "deferred" },
          { thread: mark("T4"), answer: "person", raisedBy: "person" },
          // No read showed this one.
          { thread: mark("T5"), answer: "rejected" },
        ].sort(byThread),
      },
    },
  ]);
});

test("answers and comments stay when the single facts of their day are gone", async () => {
  using on = await reviewedPull();
  await on.read([thread("T1", "person")]);
  await on.round(1, ["T1"]);
  await on.say([{ threadId: "T1", answer: "fixed" }], { patchDigest: PATCH });
  await on.end();
  const facts = () =>
    on.f.db.query("SELECT 1 FROM observation WHERE p='work'").all().length;
  const rows = [...answered(on.f), ...seen(on.f)];
  expect(rows).toHaveLength(2);
  expect(facts()).toBeGreaterThan(0);
  on.clock.ms += 60 * DAY;
  await on.settle();
  expect(facts()).toBe(0);
  expect([...answered(on.f), ...seen(on.f)]).toEqual(rows);
});

test("a round without a commit says so, and one that says nothing is not known", async () => {
  using on = await reviewedPull();
  await on.read([thread("T1", "person")]);
  await on.round(1, ["T1"]);
  await on.say(undefined, { patchDigest: PATCH });
  expect(answered(on.f)).toEqual([]);
  // The same host says it after all, once it has the field.
  await on.say([{ threadId: "T1", answer: "answered" }]);
  expect(answersOf(on.f)).toMatchObject({
    hasCommit: false,
    answers: [{ answer: "answered" }],
  });
  await on.end();
  expect(answered(on.f)).toHaveLength(1);
  await on.round(2, ["T1"]);
  await on.say([], { attempt: 2 });
  expect(answersOf(on.f, 2)).toEqual({
    version: 1,
    hasCommit: false,
    answers: [],
  });
});

test("what its offer did not name is dropped and marked, and refuses nothing", async () => {
  using on = await reviewedPull();
  await on.read([thread("T1", "person"), thread("T9", "person")]);
  await on.round(1, ["T1", "T2"]);
  await on.say([
    { threadId: "octocat", answer: "rejected" },
    { threadId: "packages/hub/src/secret.ts", answer: "fixed" },
    { threadId: "T9", answer: "fixed" },
    { threadId: "T1", answer: "fixed" },
    { threadId: "T1", answer: "rejected" },
  ]);
  expect(answersOf(on.f)).toEqual({
    version: 1,
    hasCommit: false,
    dropped: true,
    answers: [
      {
        thread: mark("T1"),
        answer: "fixed",
        raisedBy: "person",
        seenOn: versionMark(HEAD),
      },
    ],
  });
  const stored = JSON.stringify(kept(on.f));
  for (const word of ["octocat", "secret.ts", "some-login", "T1", "T9"])
    expect(stored).not.toContain(word);
});

const ONE: Given = [{ threadId: "T1", answer: "fixed" }];
const onRound = (change: string) => `UPDATE offer SET payload=${change}`;
test.each<[string, Given, { task?: string; damage?: string }]>([
  ["the repair of a check", ONE, { task: "ci.repair" }],
  ["the repair of a check, without one", [], { task: "ci.repair" }],
  ["the repair of a conflict", ONE, { task: "conflict.resolve" }],
  [
    "a round that is no round",
    ONE,
    { damage: onRound("json_set(payload,'$.round','T1')") },
  ],
  [
    "threads that are no list",
    ONE,
    { damage: onRound("json_set(payload,'$.round.points','T1')") },
  ],
  [
    "threads without an ID",
    ONE,
    {
      damage: onRound("json_set(payload,'$.round.points',json('[null,1]'))"),
    },
  ],
  [
    "an offer without a round",
    ONE,
    { damage: onRound("json_remove(payload,'$.round')") },
  ],
  [
    "an offer without a round, without one",
    [],
    { damage: onRound("json_remove(payload,'$.round')") },
  ],
])(
  "only a review round answers comments: %s",
  async (_name, given, { task, damage }) => {
    using on = await reviewedPull();
    await on.round(1, ["T1"], task ? { task } : {});
    if (damage) on.f.db.run(damage);
    await on.say(given);
    expect(answersOf(on.f)).toEqual({
      version: 1,
      hasCommit: false,
      dropped: true,
      answers: [],
    });
  },
);

test("the order of the rows and of their images is not GitHub's", async () => {
  using on = await reviewedPull();
  const shown = Array.from({ length: 8 }, (_, n) => `T${n}`);
  await on.read(shown.map((threadId) => thread(threadId, "person")));
  const sorted = shown.map(mark).sort();
  expect(sorted).not.toEqual(shown.map(mark));
  const stored = on.f.db
    .query<{ entity: string }, []>(
      `SELECT entity FROM event_record WHERE family='review-answers' AND p<>'work'
        ORDER BY ${onPostgres ? "ctid" : "rowid"}`,
    )
    .all();
  expect(stored.map(({ entity }) => entity)).toEqual(sorted);
  const images = await imagesOf(on.f, on.hub().fence, pull.partition, [
    "review-answers",
  ]);
  expect(
    images.map((image) => sorted.find((entity) => image.includes(entity))),
  ).toEqual(sorted);
});

test("a thread whose first comment was deleted keeps its day and learns nothing of the next one", async () => {
  using on = await reviewedPull();
  await on.read([thread("T1", undefined, { headSha: null })]);
  const first = seen(on.f);
  expect(first).toHaveLength(1);
  on.clock.ms += 2 * DAY;
  await on.read([thread("T1", "person", { atMs: on.clock.ms })]);
  expect(seen(on.f)).toEqual(first);
});

test.skipIf(!onPostgres)(
  "a session opens with a configuration that holds a function",
  () => {
    const url = process.env.JIG_HUB_POSTGRES_TEST_URL;
    assert(url, "expected the address of a PostgreSQL server");
    const config = { url, timeoutMs: 10_000, reviewDigest: digestOf };
    const session = openSession(config, standstill(config.timeoutMs, false));
    try {
      expect(session.send("SELECT 1::int AS one")).toHaveLength(1);
    } finally {
      session.close();
    }
  },
);

test("the same thread in a later round keeps both answers under one digest", async () => {
  using on = await reviewedPull();
  await on.read([thread("T1", "person")]);
  await on.round(1, ["T1"]);
  await on.say([{ threadId: "T1", answer: "deferred" }]);
  await on.end();
  on.clock.ms += DAY;
  await on.read([thread("T1", "person")], NEXT_HEAD);
  await on.round(2, ["T1"]);
  await on.say([{ threadId: "T1", answer: "fixed" }], {
    attempt: 2,
    patchDigest: PATCH,
  });
  const same = {
    thread: mark("T1"),
    raisedBy: "person",
    seenOn: versionMark(HEAD),
  };
  expect(answersOf(on.f, 1)?.answers).toEqual([
    { ...same, answer: "deferred" },
  ]);
  expect(answersOf(on.f, 2)?.answers).toEqual([{ ...same, answer: "fixed" }]);
});

test("the first statement of an attempt stands, and another one marks it", async () => {
  using on = await reviewedPull();
  await on.round(1, ["T1"]);
  await on.say([{ threadId: "T1", answer: "fixed" }]);
  const first = answered(on.f);
  expect(first).toHaveLength(1);
  // The Hub learned who raised it. That is no other statement of the host.
  await on.read([thread("T1", "person")]);
  await on.say([{ threadId: "T1", answer: "fixed" }]);
  expect(answered(on.f)).toEqual(first);
  await on.say([{ threadId: "T1", answer: "rejected" }]);
  const marked = first.map((row) => ({
    ...row,
    body: { ...row.body, disputed: true },
  }));
  expect(answered(on.f)).toEqual(marked);
  await on.say([{ threadId: "T1", answer: "fixed" }]);
  expect(answered(on.f)).toEqual(marked);
});

test("an attempt's row that can't be read refuses nothing and is begun again", async () => {
  const given: Given = [{ threadId: "T1", answer: "fixed" }];
  using on = await reviewedPull();
  await on.round(1, ["T1"]);
  for (const body of [
    "{",
    "[]",
    "null",
    '{"version":2,"hasCommit":true,"answers":[]}',
    '{"version":1,"answers":[]}',
    '{"version":1,"hasCommit":true,"answers":{}}',
    '{"version":1,"hasCommit":true,"answers":[{"thread":"x","answer":"new"}]}',
    '{"version":1,"hasCommit":true,"answers":[{"answer":"fixed"}]}',
    '{"version":1,"hasCommit":true,"answers":[{"thread":"x","answer":"fixed","raisedBy":"octocat"}]}',
  ]) {
    await on.say(given);
    on.f.db.run(
      "UPDATE event_record SET body=? WHERE family='review-answers'",
      [body],
    );
    await on.say(given);
    expect(answersOf(on.f)).toEqual({
      version: 1,
      hasCommit: false,
      answers: [{ thread: mark("T1"), answer: "fixed" }],
      lost: true,
    });
  }
});

test("a comment's row that can't be read tells an answer nothing and is written anew", async () => {
  using on = await reviewedPull();
  await on.round(1, ["T1"]);
  const damaged = [
    "{",
    "[]",
    "null",
    '{"version":2,"raisedBy":"person"}',
    '{"version":1,"raisedBy":"octocat"}',
    '{"version":1,"seenOn":7}',
  ];
  for (const [n, body] of damaged.entries()) {
    await on.read([thread("T1", "person")]);
    on.f.db.run(
      "UPDATE event_record SET body=? WHERE family='review-answers' AND p<>'work'",
      [body],
    );
    if (n === 4) await on.say([{ threadId: "T1", answer: "fixed" }]);
    on.clock.ms += HOUR;
    await on.read([thread("T1", "automatic", { headSha: NEXT_HEAD })]);
    expect(seenOf(on.f, "T1")).toEqual({
      version: 1,
      pull: pullMark("T1"),
      raisedBy: "automatic",
      seenOn: versionMark(NEXT_HEAD),
      lost: true,
    });
  }
  expect(answersOf(on.f)?.answers).toEqual([
    { thread: mark("T1"), answer: "fixed" },
  ]);
});

test("a Hub without a key for the digest keeps nothing of either", async () => {
  using on = await reviewedPull(null);
  await on.read([thread("T1", "person")]);
  await on.round(1, ["T1"]);
  await on.say([{ threadId: "T1", answer: "fixed" }]);
  expect(kept(on.f)).toEqual([]);
});

test("a database that can't write the answers takes no result either", async () => {
  using on = await reviewedPull();
  await on.round(1, ["T1"]);
  on.f.db.run(
    onPostgres
      ? "ALTER TABLE event_record ADD CONSTRAINT refused CHECK (family<>'review-answers')"
      : `CREATE TRIGGER refused BEFORE INSERT ON event_record WHEN NEW.family='review-answers'
          BEGIN SELECT RAISE(ABORT,'refused'); END`,
  );
  const isTaken = await on.propose([{ threadId: "T1", answer: "fixed" }]).then(
    ({ ok }) => ok,
    () => false,
  );
  expect(isTaken).toBe(false);
  expect(
    on.f.db.query("SELECT 1 FROM observation WHERE p='work'").all(),
  ).toEqual([]);
});
