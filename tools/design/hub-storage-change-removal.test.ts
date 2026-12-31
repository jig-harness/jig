// The row of a change goes 180 days after its end, each of its runs 180 days
// after its own, and all of it with a purge. Nothing that comes late, is read
// again or is restored brings it back.
import { expect, test } from "bun:test";
import { join } from "node:path";
import {
  attemptsOf,
  changeHub,
  changeOf,
  changes,
  compared,
  editRun,
  ends,
  launching,
  merged,
  ONE,
  pullWork,
  reading,
  runsOf,
  takenOver,
  TWO,
} from "./hub-change-row-fixture.ts";
import { opened } from "./hub-kept-removal-fixture.ts";
import {
  copyAt,
  proposal,
  purge,
  reopened,
  say,
} from "./hub-kept-runs-fixture.ts";
import {
  DAY,
  DAY_ONE,
  HOUR,
  type MeasuredHub,
} from "./hub-measurement-fixture.ts";
import { sha } from "./hub-storage-read-fixture.ts";
import {
  type Fixture,
  recoveryFixture,
} from "./hub-storage-recovery-fixture.ts";

const KEPT = 180 * DAY;

/** A copy of the store as it is now, and what upkeep makes of it later. */
async function copyOf(f: Fixture) {
  const path = join(f.dir, `copy-${crypto.randomUUID()}.sqlite`);
  f.db.query("VACUUM INTO ?").run(path);
  return async (m: MeasuredHub) => {
    const old = await reopened(f, m, path);
    await old.settle();
    using db = copyAt(path);
    const left = changes({ db } as Fixture);
    return { left, hub: old };
  };
}

test("a run goes 180 days after its day, and the change after its own", async () => {
  using f = recoveryFixture();
  let m = await changeHub(f);
  const launch = launching(m);
  const first = await launch(ONE);
  m.clock.ms += 100 * DAY;
  await launch(ONE, 2);
  opened(f, ONE.workId, 2, 7);
  m.clock.ms += 50 * DAY;
  await ends(m);
  await m.settle();
  expect(attemptsOf(f)).toEqual([`${ONE.workId} 1`, `${ONE.workId} 2`]);
  expect(changeOf(f)).not.toHaveProperty("isPartial");
  const restored = await copyOf(f);

  m.clock.ms = DAY_ONE + KEPT - 1;
  await m.settle();
  expect(runsOf(f)).toHaveLength(2);
  m.clock.ms += 1;
  await m.settle();
  const left = changes(f);
  expect(attemptsOf(f)).toEqual([`${ONE.workId} 2`]);
  expect(changeOf(f)).toMatchObject({ isPartial: true });
  // Neither a late report nor a start brings the run back.
  await say(m, proposal(first, { completedAtMs: DAY_ONE + HOUR }), first);
  await m.settle();
  m = await reopened(f, m);
  await m.settle();
  expect(changes(f)).toEqual(left);

  m.clock.ms = DAY_ONE + 100 * DAY + KEPT;
  await m.settle();
  expect(changeOf(f)).toMatchObject({ runs: [], isPartial: true });
  m.clock.ms = DAY_ONE + 150 * DAY + KEPT;
  await m.settle();
  expect(changes(f)).toEqual([]);
  m = await reopened(f, m);
  await m.settle();
  expect(changes(f)).toEqual([]);
  const copy = await restored(m);
  expect(copy.left).toEqual([]);
  await copy.hub.hub.stop();
});

test("a purge of the repository ends the change for good, also in a restored copy", async () => {
  using f = recoveryFixture();
  const made = await merged(f);
  const restored = await copyOf(f);
  await purge(made, "repository", HOUR);
  expect(changes(f)).toEqual([]);
  const m = await reopened(f, made);
  await m.settle();
  expect(changes(f)).toEqual([]);
  const copy = await restored(m);
  expect(copy.left).toEqual([]);
  await copy.hub.hub.stop();
});

test("a change keeps no parent of a purged repository", async () => {
  using f = recoveryFixture();
  let m = await changeHub(f);
  await launching(m)(ONE);
  opened(f, ONE.workId, 1, 7);
  f.db.run(
    `UPDATE event_record SET body=json_set(body,'$.size','s','$.parent',
      json('{"id":"issue:tracker:team:90","repository":"other"}'))
      WHERE family='claim-facts' AND entity=?`,
    [ONE.workId],
  );
  await ends(m);
  await m.settle();
  expect(runsOf(f)[0]?.start).toMatchObject({ parent: {}, size: "s" });
  const restored = await copyOf(f);
  await purge(m, "other", HOUR);
  const left = changes(f);
  expect(runsOf(f)[0]?.start).toEqual({ size: "s" });
  m = await reopened(f, m);
  await m.settle();
  expect(changes(f)).toEqual(left);
  const copy = await restored(m);
  expect(copy.left).toEqual(left);
  await copy.hub.hub.stop();
});

test("a parent goes with a purge from after the start, also when the report came later", async () => {
  using f = recoveryFixture();
  let m = await changeHub(f);
  const work = await launching(m)(ONE, 1, "pickup", null);
  opened(f, ONE.workId, 1, 7);
  f.db.run(
    `UPDATE event_record SET body=json_set(body,'$.parent',
      json('{"id":"issue:tracker:team:90","repository":"other"}'))
      WHERE family='claim-facts' AND entity=?`,
    [ONE.workId],
  );
  m.clock.ms += DAY;
  await purge(m, "other", HOUR);
  m.clock.ms += DAY;
  await say(m, proposal(work, { completedAtMs: m.clock.ms }), work);
  await ends(m);
  await m.settle();
  expect(runsOf(f)[0]).toMatchObject({
    startDayMs: DAY_ONE,
    dayMs: DAY_ONE + 2 * DAY,
  });
  expect(runsOf(f)[0]?.start).not.toHaveProperty("parent");
  // An older Hub leaves the copy of the parent behind its own purge.
  const parent = { id: "issue:tracker:team:90", repository: "other" };
  editRun(f, 7, { start: { parent } });
  f.db.run("DELETE FROM event_record WHERE family='claim-facts'");
  expect(runsOf(f)[0]?.start).toHaveProperty("parent");
  m = await reopened(f, m);
  await m.settle();
  expect(runsOf(f)[0]?.start).not.toHaveProperty("parent");
  await m.hub.stop();
});

test("a purge of a pull request ends its change, or its runs in the one that replaced it", async () => {
  using f = recoveryFixture();
  let m = await changeHub(f);
  const launch = launching(m);
  await launch(ONE);
  opened(f, ONE.workId, 1, 7);
  await launch(pullWork(7), 1, "ci.repair");
  await launch(ONE, 2);
  opened(f, ONE.workId, 2, 8);
  await launch(TWO);
  opened(f, TWO.workId, 1, 9);
  await ends(m, 7, "closed");
  for (const number of [8, 9]) await ends(m, number);
  await m.settle();
  expect(attemptsOf(f, 8)).toHaveLength(3);
  const beside = changeOf(f, 9);
  expect(beside).toBeDefined();
  const restored = await copyOf(f);
  const purged = async (prNumber: number) => {
    m.clock.ms += DAY;
    expect(
      await m.hub.purgePullMeasurements({
        sourceInstanceId: "forge",
        repositoryId: "repository",
        prNumber,
      }),
    ).toMatchObject({ ok: true });
    await m.settle();
  };
  await purged(7);
  expect(attemptsOf(f, 8)).toEqual([`${ONE.workId} 2`]);
  expect(changeOf(f, 8)).toMatchObject({ isPartial: true });
  const left = changes(f);
  m = await reopened(f, m);
  await m.settle();
  expect(changes(f)).toEqual(left);
  await purged(8);
  expect(changes(f).map(({ entity }) => entity)).toEqual(['["pull",9]']);
  expect(changeOf(f, 9)).toEqual(beside);
  m = await reopened(f, m);
  await m.settle();
  expect(changes(f)).toHaveLength(1);
  const copy = await restored(m);
  expect(copy.left.map(({ entity }) => entity)).toEqual(['["pull",9]']);
  await copy.hub.hub.stop();
});

test("a change that a purge of another repository leaves alone stays as it is", async () => {
  using f = recoveryFixture();
  const m = await merged(f);
  const row = changes(f);
  await purge(m, "other", HOUR);
  expect(changes(f)).toEqual(row);
  await m.hub.stop();
});

test("a row that an older Hub left behind its purge goes at the next start", async () => {
  using f = recoveryFixture();
  const made = await merged(f);
  const row = changes(f);
  await purge(made, "repository", HOUR);
  // An older Hub leaves a row of this kind behind its own purge.
  for (const { entity, revision, binding, body } of row)
    f.db.run(
      `INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
        VALUES ('repo:["forge","repository"]','change-record',?,?,?,?,?)`,
      [entity, revision, binding, DAY_ONE, JSON.stringify(body)],
    );
  const m = await reopened(f, made);
  await m.settle();
  expect(changes(f)).toEqual([]);
  await m.hub.stop();
});

test("a purge takes a run whose host's clock was ahead", async () => {
  using f = recoveryFixture();
  const m = await changeHub(f);
  await launching(m)(ONE, 1, "pickup", null);
  opened(f, ONE.workId, 1, 7);
  const { evidence } = f.db
    .query<{ evidence: string }, []>(
      "SELECT evidence FROM effect WHERE effect_kind='launch'",
    )
    .get() ?? { evidence: "{}" };
  const said = JSON.parse(evidence);
  said.startedAtMs += 5 * DAY;
  f.db.run("UPDATE effect SET evidence=? WHERE effect_kind='launch'", [
    JSON.stringify(said),
  ]);
  await purge(m, "repository", HOUR);
  m.clock.ms += 2 * DAY;
  await ends(m);
  await m.settle();
  expect(changeOf(f)).toMatchObject({ runs: [], isPartial: true });
  await m.hub.stop();
});

test("a change has no size from the day of a purge", async () => {
  using f = recoveryFixture();
  const m = await changeHub(f);
  await purge(m, "repository", HOUR);
  // Later on the day of the purge, and on the day after it.
  reading(f, 1, m.clock.ms + HOUR, compared("c", "b", [[5, 5]]));
  m.clock.ms += DAY;
  await launching(m)(ONE);
  opened(f, ONE.workId, 1, 7);
  reading(f, 2, m.clock.ms - 1, compared("d", "b", [[1, 0]]));
  await ends(m);
  await m.settle();
  expect(changeOf(f)).toMatchObject({
    isPartial: true,
    versions: [{ head: sha("d"), additions: 1 }, { head: sha("a") }],
  });
  await m.hub.stop();
});

test("a purge ends a row whose days nobody can read", async () => {
  for (const damage of [{ startDayMs: "x" }, { start: 7 }]) {
    using f = recoveryFixture();
    const m = await merged(f);
    editRun(f, 7, damage);
    takenOver(f, 7, pullWork(7).workId);
    f.db.run("UPDATE event_record SET body='{' WHERE family='pull-takeover'");
    await purge(m, "other", HOUR);
    expect(changes(f)).toEqual([]);
    await m.hub.stop();
  }
});

test("a purge takes the parent also from a change that can't be made again", async () => {
  using f = recoveryFixture();
  const m = await merged(f, undefined, {
    id: "issue:tracker:team:90",
    repository: "other",
  });
  expect(runsOf(f)[0]?.start).toHaveProperty("parent");
  takenOver(f, 7, pullWork(7).workId);
  f.db.run("UPDATE event_record SET body='{' WHERE family='pull-takeover'");
  // Its report came days after the start that copied the parent.
  editRun(f, 7, { dayMs: DAY_ONE + 5 * DAY });
  await purge(m, "other", HOUR);
  expect(runsOf(f)[0]?.start).toEqual({});
  await m.hub.stop();
});

test("a change that ends after a purge has the runs from after it alone", async () => {
  using f = recoveryFixture();
  const m = await changeHub(f);
  const launch = launching(m);
  await launch(ONE);
  await purge(m, "repository", DAY);
  m.clock.ms += DAY;
  await launch(ONE, 2);
  opened(f, ONE.workId, 2, 7);
  await ends(m);
  await m.settle();
  expect(attemptsOf(f)).toEqual([`${ONE.workId} 2`]);
  expect(changeOf(f)).toMatchObject({ isPartial: true });
  await m.hub.stop();
});
