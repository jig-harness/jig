// A purge of one pull request ends what the Hub keeps of its runs, claims, waits
// and review comments, and takes nothing from the pull request beside it.
import { expect, test } from "bun:test";
import { join } from "node:path";
import { issueOf } from "./hub-claim-facts-fixture.ts";
import {
  names,
  opened,
  put,
  runBody,
  type KeptRow,
} from "./hub-kept-removal-fixture.ts";
import { proposal, reopened, say, terminal } from "./hub-kept-runs-fixture.ts";
import {
  ALPHA,
  DAY,
  HOUR,
  type MeasuredHub,
  NOON,
  startedHub,
} from "./hub-measurement-fixture.ts";
import {
  digestOf,
  digestWith,
  kept,
  mark,
  pullMark,
  reviewedPull,
  seen,
  seenOf,
  thread,
  WORK,
} from "./hub-review-answers-fixture.ts";
import { databaseAt } from "./hub-storage-fixture.ts";
import { openPulls, run as check } from "./hub-storage-open-pulls-fixture.ts";
import {
  type Fixture,
  recoveryFixture,
} from "./hub-storage-recovery-fixture.ts";

const SEVEN = {
  sourceInstanceId: "forge",
  repositoryId: "repository",
  prNumber: 7,
};
const OWN = 'repo:["forge","repository"]';
const ONE = issueOf(ALPHA, "1", "c");
const TWO = issueOf(ALPHA, "2", "d");

const purgeSeven = async ({ hub }: Pick<MeasuredHub, "hub">) =>
  expect(await hub.purgePullMeasurements(SEVEN)).toMatchObject({ ok: true });

/** The first issue led to pull request 7 and, by its second attempt, to 8. Its
 * third attempt led to none. The second issue led to 8 alone. */
async function twoPulls(f: Fixture) {
  const m = await startedHub(f);
  for (const work of [ONE, TWO]) {
    await m.readIssue(work, { itemId: work.workId.at(-1) ?? "" });
    await m.startAttempt(work, 1, [work.issue]);
  }
  await m.report(ONE, { outcome: "failed" });
  await m.startAttempt({ ...ONE, leaseId: "e".repeat(32) }, 2, [ONE.issue]);
  opened(f, ONE.workId, 1, 7);
  opened(f, ONE.workId, 2, 8);
  opened(f, TWO.workId, 1, 8);
  return m;
}

const row = (
  family: string,
  entity: string,
  rest: Partial<KeptRow> = {},
): KeptRow => ({ family, entity, atMs: NOON, ...rest });
const inRepo = { p: OWN };

test("a purge of a pull request takes its rows and those of the issue that led to it", async () => {
  using f = recoveryFixture();
  const m = await twoPulls(f);
  f.db.run(
    "DELETE FROM event_record WHERE family IN ('claim-facts','run-record')",
  );
  const later = NOON + HOUR;
  put(f, [
    row("claim-facts", "pull:forge:repository:7"),
    row("run-record", "pull:forge:repository:7", {
      body: runBody(NOON, later),
      atMs: later,
    }),
    row("review-answers", "pull:forge:repository:7", {
      revision: 2,
      body: "{",
    }),
    row("ended-wait", "pull:forge:repository:7"),
    row("ended-wait", "pull:forge:repository:7", { revision: 2, atMs: later }),
    row("ended-wait", '["pull",7]', inRepo),
    // The issue: by the attempt, and what nobody can tell apart.
    row("claim-facts", ONE.workId),
    row("claim-facts", ONE.workId, { revision: 2 }),
    row("claim-facts", ONE.workId, { revision: 3 }),
    row("ended-wait", ONE.workId, { revision: 9 }),
    // Another pull request, another issue, and the same number elsewhere.
    row("claim-facts", "pull:forge:repository:8"),
    row("claim-facts", "pull:forge:repository:77"),
    row("claim-facts", TWO.workId),
    row("run-record", "pull:forge:other:7", { body: runBody(NOON) }),
    row("ended-wait", '["pull",8]', inRepo),
    row("ended-wait", '["pull",7]', { p: 'repo:["forge","other"]' }),
    // Its place says whose it is, so what nobody can read stays with that one.
    row("run-record", TWO.workId, { body: "{", binding: "{" }),
  ]);
  const before = join(f.dir, "before-purge.sqlite");
  f.db.query("VACUUM INTO ?").run(before);
  await m.settle();
  // One more: the first settle records the run whose report is stored.
  expect(names(f)).toHaveLength(18);
  m.clock.ms = NOON + 1;
  await purgeSeven(m);
  await m.settle();
  const left = [
    "claim-facts issue:tracker:team:1 2",
    "claim-facts issue:tracker:team:2 1",
    "claim-facts pull:forge:repository:77 1",
    "claim-facts pull:forge:repository:8 1",
    'ended-wait ["pull",7] 1',
    'ended-wait ["pull",8] 1',
    "ended-wait pull:forge:repository:7 2",
    "run-record issue:tracker:team:2 1",
    "run-record pull:forge:other:7 1",
    "run-record pull:forge:repository:7 1",
  ];
  expect(names(f)).toEqual(left);
  expect(
    f.db
      .query(
        "SELECT body FROM event_record WHERE family='run-record' AND entity='pull:forge:repository:7'",
      )
      .all(),
  ).toEqual([
    {
      body: `{"reports":[{"atMs":${later},"kind":"proposal","run":2}],"version":1}`,
    },
  ]);

  // The same after a start, and in a copy from before the purge.
  const next = await reopened(f, m);
  await next.settle();
  expect(names(f)).toEqual(left);
  const old = await reopened(f, next, before);
  using _old = old.hub;
  await old.settle();
  using db = databaseAt(before, { readonly: true });
  expect(names({ db })).toEqual(left);
});

test("a run from before the purge of its pull request is hidden at once and for good", async () => {
  using f = recoveryFixture();
  const m = await twoPulls(f);
  m.clock.ms += HOUR;
  await purgeSeven(m);
  // No upkeep yet. The report is late, and its attempt opened the pull request.
  const runs = () => names(f, ["run-record"]);
  f.db.run("DELETE FROM event_record WHERE family='run-record'");
  await say(m, terminal(TWO, { completedAtMs: NOON }), TWO);
  await say(m, proposal(ONE, { completedAtMs: NOON }), ONE);
  expect(runs()).toEqual(["run-record issue:tracker:team:2 1"]);
  const next = await reopened(f, m);
  using _next = next.hub;
  await next.settle();
  expect(runs()).toEqual(["run-record issue:tracker:team:2 1"]);
});

test("a purge of a pull request takes its comments, by a digest that names it", async () => {
  using on = await reviewedPull();
  await on.read([thread("T1", "person"), thread("T2", "automatic")]);
  await on.round(1, ["T1"]);
  await on.say([{ threadId: "T1", answer: "fixed" }]);
  await on.end();
  // The issue behind the round led to the pull request.
  opened(on.f, WORK, 1, 7);
  const beside = "5f".repeat(32);
  const raisedAtMs = seen(on.f)[0]?.occurred_ms ?? 0;
  put(on.f, [
    row("review-answers", beside, {
      p: OWN,
      body: {
        version: 1,
        pull: digestWith("this hub")(
          "pull",
          OWN,
          JSON.stringify(['["pull",8]', beside]),
        ),
      },
      atMs: raisedAtMs,
    }),
    // Nobody can say of which pull request this one was.
    row("review-answers", "6f".repeat(32), { p: OWN, atMs: raisedAtMs }),
    row("review-answers", "7f".repeat(32), {
      p: OWN,
      body: { version: 1, pull: "broken" },
      atMs: raisedAtMs,
    }),
  ]);
  const before = join(on.f.dir, "before-purge.sqlite");
  on.f.db.query("VACUUM INTO ?").run(before);
  on.clock.ms += DAY;
  expect(await on.hub().purgePullMeasurements(SEVEN)).toMatchObject({
    ok: true,
  });
  // Before upkeep: an answer of today learns nothing of the old comment.
  await on.round(2, ["T1"]);
  on.clock.ms += DAY;
  await on.say([{ threadId: "T1", answer: "deferred" }], { attempt: 2 });
  const raised = { atMs: on.clock.ms };
  await on.read([thread("T1", "person"), thread("T3", "person", raised)]);
  await on.settle();
  // The old comment is still shown when nothing looks for the purge any more.
  await on.read([thread("T1", "person"), thread("T3", "person", raised)]);
  await on.settle();
  const left = kept(on.f);
  expect(left.map(({ entity }) => entity).sort()).toEqual(
    [beside, mark("T3"), WORK].sort(),
  );
  expect(left.find(({ entity }) => entity === WORK)).toMatchObject({
    revision: 2,
    body: { answers: [{ thread: mark("T1"), answer: "deferred" }] },
  });
  expect(
    JSON.stringify(left.find(({ entity }) => entity === WORK)),
  ).not.toContain("raisedBy");
  await on.reopen({ databasePath: before });
  await on.settle();
  const copy = on.copyAt(before);
  using _db = copy.db;
  expect(kept(copy)).toEqual(left);
});

test("the comments of a read that was not whole go like any other", async () => {
  using on = await reviewedPull();
  const partly = (...shown: ReturnType<typeof thread>[]) =>
    on.read(null, undefined, shown);
  const left = () => seen(on.f).map(({ entity }) => entity);
  await partly(thread("T1", "person"), thread("T2", undefined));
  // A later read, whole or not, adds to a row that still says whose it is.
  on.clock.ms += HOUR;
  await partly(thread("T2", "automatic"));
  expect(seenOf(on.f, "T1")).toMatchObject({ pull: pullMark("T1") });
  expect(seenOf(on.f, "T2")).toMatchObject({
    raisedBy: "automatic",
    pull: pullMark("T2"),
  });
  const beside = "5f".repeat(32);
  const { occurred_ms: atMs = 0, body = {} } = seen(on.f)[0] ?? {};
  const pullEight = digestOf(
    "pull",
    OWN,
    JSON.stringify(['["pull",8]', beside]),
  );
  put(on.f, [
    row("review-answers", beside, {
      p: OWN,
      body: { ...body, pull: pullEight },
      atMs,
    }),
  ]);
  on.clock.ms += DAY;
  await purgeSeven({ hub: on.hub() });
  // Such a read brings none of them back, before upkeep or after it.
  const next = thread("T3", "person", { atMs: on.clock.ms + DAY });
  on.clock.ms += DAY;
  await partly(thread("T1", "person"), next);
  await on.settle();
  await partly(thread("T1", "person"), thread("T2", "automatic"), next);
  expect(left().sort()).toEqual([beside, mark("T3")].sort());

  // The whole repository, and after 180 days.
  await on.purge();
  await on.settle();
  await partly(thread("T1", "person"), next);
  expect(left()).toEqual([]);
  on.clock.ms += 2 * DAY;
  const last = thread("T4", "person", { atMs: on.clock.ms });
  await partly(last);
  expect(left()).toEqual([mark("T4")]);
  on.clock.ms += 182 * DAY;
  await on.settle();
  await partly(last);
  expect(left()).toEqual([]);
});

test("a wait that began before the purge of its pull request leaves nothing", async () => {
  using f = recoveryFixture();
  using on = await openPulls(f);
  const pending = { checks: [check("gates", "pending", "gates-1")], red: [] };
  await on.read(7, pending);
  await on.read(8, pending);
  on.pass(1);
  await purgeSeven({ hub: on.hub() });
  for (const number of [7, 8])
    await on.read(number, { checks: [check("gates", "passed")], red: [] });
  expect(names(f)).toEqual(['ended-wait ["pull",8] 1']);
});

test("a wait for a place goes with its pull request, and one that goes on begins anew", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const [seven, eight] = [7, 8].map((n) => `pull:forge:repository:${n}`);
  // Nobody can say which of its two pull requests this issue waits for.
  const issue = ONE.workId;
  await m.readIssue(ONE, { itemId: "1" });
  for (const [attempt, pull] of [
    [1, 8],
    [2, 7],
  ] as const) {
    const run = { ...ONE, leaseId: String(attempt).repeat(32) };
    await m.startAttempt(run, attempt, [ONE.issue]);
    opened(f, issue, attempt, pull);
    await m.report(run, { attempt, outcome: "failed" });
  }
  const waiting = [seven, eight, issue].map(String);
  const look = () => m.hub.keepPlaceWaits("rounds", { waiting, paused: [] });
  const since = () =>
    Object.fromEntries(
      f.db
        .query<{ entity: string; at: number | bigint }, []>(
          "SELECT entity,occurred_ms AS at FROM event_record WHERE family='place-wait'",
        )
        .all()
        .map(({ entity, at }) => [entity, Number(at)]),
    );
  await look();
  await purgeSeven(m);
  m.clock.ms += 300_000;
  // The note comes before the upkeep.
  await look();
  const anew = { [waiting[0] ?? ""]: m.clock.ms, [issue]: m.clock.ms };
  const stays = { [waiting[1] ?? ""]: NOON };
  expect(since()).toEqual({ ...anew, ...stays });
  await m.settle();
  expect(since()).toEqual({ ...anew, ...stays });
  await purgeSeven(m);
  await m.settle();
  expect(since()).toEqual(stays);
});

test.each([
  ["pull request", 5],
  ["repository", 5],
  // The mark was noted less than five minutes ago.
  ["pull request", 1],
  ["repository", 1],
])(
  "a wait that a pause's mark hid begins after a purge of its %s, %i minutes later and before upkeep",
  async (kind, minutes) => {
    using f = recoveryFixture();
    const m = await startedHub(f);
    using _hub = m.hub;
    const work = ["pull:forge:repository:7"];
    const rows = () =>
      f.db
        .query<{ family: string; at: number | bigint; body: string }, []>(
          "SELECT family,occurred_ms AS at,body FROM event_record WHERE family IN ('place-wait','ended-wait')",
        )
        .all()
        .map(({ family, at, body }) => ({
          family,
          atMs: Number(at),
          isPaused: JSON.parse(body).paused === true,
        }));
    await m.hub.keepPlaceWaits("rounds", { waiting: [], paused: work });
    expect(rows()).toEqual([
      { family: "place-wait", atMs: NOON, isPaused: true },
    ]);
    if (kind === "repository")
      await m.hub.purgeMeasurements({
        repositoryId: ALPHA.repositoryId,
        repoId: ALPHA.repo,
      });
    else await purgeSeven(m);
    // The pause ends, and a look finds that every host is full.
    m.clock.ms += minutes * 60_000;
    const fromMs = m.clock.ms;
    const look = () =>
      m.hub.keepPlaceWaits("rounds", { waiting: work, paused: [] });
    await look();
    const waits = [{ family: "place-wait", atMs: fromMs, isPaused: false }];
    expect(rows()).toEqual(waits);
    await m.settle();
    expect(rows()).toEqual(waits);
    m.clock.ms += 300_000;
    await look();
    // Nobody looks any more, so the wait ends where it was last seen.
    m.clock.ms += HOUR;
    await m.settle();
    expect(rows()).toEqual([
      { family: "ended-wait", atMs: fromMs + 300_000, isPaused: false },
    ]);
  },
);

test.each([
  ["another pull request, still paused", 8, true],
  ["another pull request, no longer paused", 8, false],
  ["its own pull request, still paused", 7, true],
] as const)(
  "looks after a purge write the mark of a pause no more often: %s",
  async (_name, prNumber, isPaused) => {
    using f = recoveryFixture();
    const m = await startedHub(f);
    using _hub = m.hub;
    const work = ["pull:forge:repository:7"];
    m.clock.ms += 1000;
    await m.hub.keepPlaceWaits("rounds", { waiting: [], paused: work });
    const purged = await m.hub.purgePullMeasurements({ ...SEVEN, prNumber });
    expect(purged).toMatchObject({ ok: true });
    for (let look = 0; look < 3; look++) {
      m.clock.ms += 1000;
      const lists = isPaused
        ? { waiting: [], paused: work }
        : { waiting: work, paused: [] };
      expect(await m.hub.keepPlaceWaits("rounds", lists)).toEqual({
        ok: true,
        changed: false,
      });
    }
  },
);

test("only a pull request that can be named is purged", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using hub = m.hub;
  for (const wrong of [
    { ...SEVEN, prNumber: 0 },
    { ...SEVEN, repositoryId: "a:b" },
  ])
    await expect(hub.purgePullMeasurements(wrong)).rejects.toThrow();
  await purgeSeven(m);
  // The marker is none of a repository, which is how an older Hub reads those.
  expect(f.db.query("SELECT object_id FROM applied_purge").all()).toEqual([
    { object_id: "measurement-pull:pull:forge:repository:7" },
  ]);
  await m.settle();
  expect(f.db.query("SELECT * FROM measurement_erasure").all()).toEqual([]);
});
