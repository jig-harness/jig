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
        SELECT ?,?,?,i,CASE WHEN i>1000 THEN '["other","repository"]' ELSE '["repository"]' END,1,'{"version":1}' FROM n`,
      [OWN, family, PULL],
    );
  await purge(m);
  expect(left(f)).toHaveLength(1000);
  expect(left(f).at(-1)).toBe(1000);
});
