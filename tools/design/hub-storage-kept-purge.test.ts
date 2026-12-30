// What a purge does to the rows that hold nothing of another repository in
// them: the waits that ended and the answers to reviews. The rows are made up,
// since only their place, binding and time decide.
import { expect, test } from "bun:test";
import { join } from "node:path";
import { purge, reopened } from "./hub-kept-runs-fixture.ts";
import {
  ALPHA,
  BETA,
  type Delivery,
  HOUR,
  NOON,
  startedHub,
} from "./hub-measurement-fixture.ts";
import { databaseAt } from "./hub-storage-fixture.ts";
import {
  type Fixture,
  recoveryFixture,
} from "./hub-storage-recovery-fixture.ts";

const FAMILIES = ["ended-wait", "review-answers"];
const OWN = 'repo:["forge","repository"]';
const OTHER = 'repo:["forge","other"]';
const PULL = '["pull",7]';
/** An issue that moves from one repository to the other. */
const MOVED: Delivery = {
  ...BETA,
  workId: "issue:tracker:team:beta",
  leaseId: "c".repeat(32),
};

interface Row {
  readonly entity: string;
  readonly p?: string;
  readonly binding?: string;
  readonly atMs?: number;
  readonly body?: string;
}

/** Write the same row for each kind, numbered by its place in the list. */
function add({ db }: Pick<Fixture, "db">, given: readonly Row[]) {
  for (const family of FAMILIES)
    for (const [n, row] of given.entries())
      db.run(
        `INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
          VALUES (?,?,?,?,?,?,?)`,
        [
          row.p ?? "work",
          family,
          row.entity,
          n,
          row.binding ?? '["repository"]',
          row.atMs ?? NOON,
          row.body ?? '{"version":1}',
        ],
      );
}

/** The numbers of the rows that are left, or a failure if the kinds differ. */
function left({ db }: Pick<Fixture, "db">): readonly number[] {
  const [first, second] = FAMILIES.map((family) =>
    db
      .query<{ revision: number }, [string]>(
        "SELECT revision FROM event_record WHERE family=? ORDER BY revision",
      )
      .all(family)
      .map(({ revision }) => Number(revision)),
  );
  expect(second).toEqual(first ?? []);
  return first ?? [];
}

/** A Hub with work in both repositories, and an issue that has moved. */
async function twoRepositories(f: Fixture) {
  const m = await startedHub(f);
  for (const repositoryId of ["repository", "other"])
    await m.readIssue({ ...MOVED, repositoryId }, { itemId: "beta" });
  return m;
}

test("a purge ends the rows of its repository in the work and in its own partition", async () => {
  using f = recoveryFixture();
  const m = await twoRepositories(f);
  add(f, [
    { entity: ALPHA.workId },
    { entity: BETA.workId, binding: '["other"]' },
    // Its binding names another one, or none, but its work is there now.
    { entity: MOVED.workId },
    { entity: BETA.workId, binding: "[]" },
    { entity: "pull:forge:other:7", binding: "[]" },
    // Work over two repositories.
    { entity: ALPHA.workId, binding: '["other","repository"]' },
    // In the partitions of the repositories. The place names it as well.
    { p: OWN, entity: PULL },
    { p: OTHER, entity: PULL, binding: '["other"]' },
    { p: OTHER, entity: PULL, binding: "[]" },
    { p: OTHER, entity: "5f0c", binding: '["other"]' },
    { p: OWN, entity: PULL, binding: '["other","repository"]' },
    // After the purge.
    { entity: BETA.workId, binding: '["other"]', atMs: NOON + HOUR },
    { p: OTHER, entity: PULL, binding: '["other"]', atMs: NOON + HOUR },
  ]);
  const before = join(f.dir, "before-purge.sqlite");
  f.db.query("VACUUM INTO ?").run(before);
  await m.settle();
  expect(left(f)).toHaveLength(13);
  await purge(m);
  expect(left(f)).toEqual([0, 6, 11, 12]);

  // The same after a start, and in a copy from before the purge.
  const next = await reopened(f, m);
  await next.settle();
  expect(left(f)).toEqual([0, 6, 11, 12]);
  const old = await reopened(f, next, before);
  using _old = old.hub;
  await old.settle();
  using db = databaseAt(before, { readonly: true });
  expect(left({ db })).toEqual([0, 6, 11, 12]);
});

test("any purge ends a row that can't be read, and one that nothing gives a repository", async () => {
  using f = recoveryFixture();
  const m = await twoRepositories(f);
  using _hub = m.hub;
  const nobodys = "issue:tracker:team:nobody";
  add(f, [
    { entity: ALPHA.workId, binding: "{" },
    { entity: ALPHA.workId, binding: '[""]' },
    { entity: ALPHA.workId, body: "[" },
    { entity: ALPHA.workId, body: "[]" },
    { entity: nobodys, binding: "[]" },
    { entity: nobodys, binding: "[]", atMs: NOON + HOUR },
    { entity: ALPHA.workId, binding: "{", atMs: NOON + HOUR },
    { p: OWN, entity: PULL, body: "[" },
    // The partition still says whose it is.
    { p: OWN, entity: PULL, binding: "[]" },
  ]);
  await purge(m);
  expect(left(f)).toEqual([5, 6, 8]);
});

test("a purge reads every page of a repository's partition", async () => {
  using f = recoveryFixture();
  const m = await twoRepositories(f);
  using _hub = m.hub;
  for (const family of FAMILIES)
    f.db.run(
      `INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1100)
        SELECT ?,?,?,i,CASE WHEN i>1000 THEN '["other","repository"]' ELSE '["repository"]' END,${NOON},'{"version":1}' FROM n`,
      [OWN, family, PULL],
    );
  await purge(m);
  expect(left(f)).toHaveLength(1000);
  expect(left(f).at(-1)).toBe(1000);
});

const places = ({ db }: Pick<Fixture, "db">) =>
  db
    .query<{ family: string; binding: string; body: string }, []>(
      `SELECT family,binding,body FROM event_record WHERE family IN ('place-wait','ended-wait') ORDER BY family,revision`,
    )
    .all()
    .map(({ family, binding, body }) => [
      family,
      family === "place-wait" ? JSON.parse(body).repositories : binding,
    ]);

/** An issue that waits for a place in the repository, and then moves. */
async function movedWhileItWaits(f: Fixture, isPaused = false) {
  const clock = { ms: NOON };
  const m = await startedHub(f, clock);
  const read = (repositoryId: string) =>
    m.readIssue({ ...MOVED, repositoryId }, { itemId: "beta" });
  const settle = (waiting: readonly string[], paused: readonly string[] = []) =>
    m.hub.keepPlaceWaits("rounds", { waiting, paused });
  const work = [MOVED.workId];
  await read("repository");
  await (isPaused ? settle([], work) : settle(work));
  await read("other");
  const wipe = () =>
    m.hub.purgeMeasurements({
      repositoryId: "repository",
      repoId: "owner/repository",
    });
  /** A pause ends the wait. */
  const end = () => settle([], work);
  /** The wait goes on, and the next look notes it again. */
  const goOn = async () => {
    clock.ms += 300_000;
    await settle(work);
  };
  return { m, clock, wipe, end, settle, goOn, work };
}

test("a wait for a place in a purged repository leaves nothing when its issue has moved", async () => {
  using f = recoveryFixture();
  const { m, wipe, end } = await movedWhileItWaits(f);
  using _hub = m.hub;
  expect(places(f)).toEqual([["place-wait", ["repository"]]]);
  await wipe();
  // The look comes before the upkeep.
  await end();
  await m.settle();
  expect(places(f).filter(([family]) => family === "ended-wait")).toEqual([]);
  expect(JSON.stringify(places(f))).not.toContain('"repository"');
});

test("a purge takes a wait that ended after its issue had moved", async () => {
  using f = recoveryFixture();
  const { m, wipe, end } = await movedWhileItWaits(f);
  using _hub = m.hub;
  await end();
  expect(places(f)[0]).toEqual(["ended-wait", '["other","repository"]']);
  await wipe();
  await m.settle();
  // The mark of the pause began when the issue was in the other one.
  expect(places(f)).toEqual([["place-wait", ["other"]]]);
});

test.each([false, true])(
  "a purge takes the row that stands for an issue that has moved, paused: %p",
  async (isPaused) => {
    using f = recoveryFixture();
    const { m, wipe, settle, work } = await movedWhileItWaits(f, isPaused);
    using _hub = m.hub;
    await wipe();
    await m.settle();
    expect(places(f)).toEqual([]);
    await settle(work);
    expect(places(f)).toEqual([["place-wait", ["other"]]]);
  },
);

test("a wait that goes on keeps the repositories it was in, until a purge", async () => {
  using f = recoveryFixture();
  const { m, clock, wipe, goOn } = await movedWhileItWaits(f);
  using _hub = m.hub;
  const since = () =>
    f.db
      .query<{ at: number | bigint }, []>(
        "SELECT occurred_ms AS at FROM event_record WHERE family='place-wait'",
      )
      .all()
      .map(({ at }) => Number(at));
  await goOn();
  expect(places(f)).toEqual([["place-wait", ["other", "repository"]]]);
  expect(since()).toEqual([NOON]);
  await wipe();
  // The note comes before the upkeep, and the wait begins anew.
  await goOn();
  expect(places(f)).toEqual([["place-wait", ["other"]]]);
  expect(since()).toEqual([clock.ms]);
  await m.settle();
  expect(places(f)).toEqual([["place-wait", ["other"]]]);
});

test("a row that names no repository, as an older one, goes by where its issue is", async () => {
  using f = recoveryFixture();
  const { m, wipe } = await movedWhileItWaits(f);
  using _hub = m.hub;
  const strip = () =>
    f.db.run(
      `UPDATE event_record SET body='{"seenMs":${NOON},"version":1}' WHERE family='place-wait'`,
    );
  strip();
  await wipe();
  await m.settle();
  expect(places(f)).toEqual([["place-wait", undefined]]);
  await m.hub.purgeMeasurements({
    repositoryId: "other",
    repoId: "owner/other",
  });
  await m.settle();
  expect(places(f)).toEqual([]);
});

test.each(['[""]', '["repository",123]', '"repository"', "null"])(
  "a standing row whose repositories can't be read goes with any purge, and leaves no record: %s",
  async (repositories) => {
    using f = recoveryFixture();
    const { m, clock, wipe, settle, work } = await movedWhileItWaits(f);
    using _hub = m.hub;
    const spoil = () =>
      f.db.run(
        `UPDATE event_record SET body='{"repositories":${repositories},"seenMs":${clock.ms},"version":1}' WHERE family='place-wait'`,
      );
    spoil();
    // Without a purge, the next look begins the wait anew.
    clock.ms += 60_000;
    await settle(work);
    expect(places(f)).toEqual([["place-wait", ["other"]]]);
    spoil();
    await wipe();
    await m.settle();
    expect(places(f)).toEqual([]);
  },
);
