// The Hub keeps one row of each merged pull request that it opened or took over:
// the runs that led to it, how large it was and which areas it touched.
import { expect, test } from "bun:test";
import {
  attemptsOf,
  changeHub,
  changeOf,
  changes,
  compared,
  ends,
  launching,
  merged,
  ONE,
  OWN,
  pullWork,
  reading,
  runsOf,
  takenOver,
  TWO,
} from "./hub-change-row-fixture.ts";
import { opened } from "./hub-kept-removal-fixture.ts";
import {
  forgetRows,
  proposal,
  replaceBody,
  reopened,
  SAID,
  say,
  terminal,
} from "./hub-kept-runs-fixture.ts";
import { DAY, DAY_ONE, HOUR, NOON } from "./hub-measurement-fixture.ts";
import { sha } from "./hub-storage-read-fixture.ts";
import { recoveryFixture } from "./hub-storage-recovery-fixture.ts";

const { atMs: _atMs, run: _run, ...REPORT } = SAID;
const withoutRow = "DELETE FROM event_record WHERE family='change-record'";

test("a merged change has one row with its day, its runs and its version", async () => {
  using f = recoveryFixture();
  const m = await merged(f);
  expect(changes(f)).toEqual([
    {
      entity: '["pull",7]',
      revision: 1,
      binding: '["repository"]',
      body: {
        version: 1,
        end: "merged",
        versions: [{ head: sha("a"), base: sha("b") }],
        runs: [
          {
            workId: ONE.workId,
            attempt: 1,
            dayMs: DAY_ONE,
            beforeEndMs: HOUR,
            ranMs: HOUR,
            purpose: "first-version",
            model: "other",
            reports: [
              { ...REPORT, run: expect.any(Number), outcome: "failed" },
            ],
            start: expect.any(Object),
          },
        ],
      },
    },
  ]);
  expect(
    f.db
      .query(
        "SELECT p,occurred_ms AS at FROM event_record WHERE family='change-record'",
      )
      .get(),
  ).toMatchObject({ p: OWN });
  await m.hub.stop();
});

test("the row is the same after a second report, a late one and a restart as from one clean pass", async () => {
  using f = recoveryFixture();
  let m = await changeHub(f);
  const launch = launching(m);
  const work = await launch(ONE, 1, "pickup", null);
  opened(f, ONE.workId, 1, 7);
  await ends(m);
  await m.settle();
  expect(runsOf(f)[0]).not.toHaveProperty("reports");
  await say(m, proposal(work), work);
  await say(m, terminal(work), work);
  await m.settle();
  await say(m, terminal(work), work);
  await m.settle();
  const row = changes(f);
  expect(runsOf(f)[0]?.reports).toHaveLength(2);
  m = await reopened(f, m);
  await m.settle();
  expect(changes(f)).toEqual(row);
  f.db.run(withoutRow);
  m = await reopened(f, m);
  await m.settle();
  expect(changes(f)).toEqual(row);
  await m.hub.stop();
});

test("an attempt counts for one change: a replaced pull request's go to the next one", async () => {
  using f = recoveryFixture();
  const m = await changeHub(f);
  const launch = launching(m);
  await launch(ONE);
  opened(f, ONE.workId, 1, 7);
  await launch(pullWork(7), 1, "ci.repair");
  await launch(ONE, 2);
  await launch(ONE, 3);
  opened(f, ONE.workId, 3, 8);
  await launch(ONE, 4);
  opened(f, ONE.workId, 4, 9);
  for (const number of [8, 9]) await ends(m, number);
  await m.settle();
  // Until the first one ends, its attempts may still lead to it.
  expect(attemptsOf(f, 8)).toEqual([`${ONE.workId} 2`, `${ONE.workId} 3`]);
  await ends(m, 7, "closed");
  await m.settle();
  expect(changeOf(f, 7)).toBeUndefined();
  expect(attemptsOf(f, 8)).toEqual([
    `${ONE.workId} 1`,
    `${ONE.workId} 2`,
    `${ONE.workId} 3`,
    `${pullWork(7).workId} 1`,
  ]);
  expect(attemptsOf(f, 9)).toEqual([`${ONE.workId} 4`]);
  expect(runsOf(f, 8).map(({ purpose }) => purpose)).toEqual([
    "first-version",
    "first-version",
    "first-version",
    "checks",
  ]);
  // Open again, it may still take them.
  await m.readPull(pullWork(7), { prNumber: 7, state: "open" });
  await m.settle();
  expect(attemptsOf(f, 8)).toEqual([`${ONE.workId} 2`, `${ONE.workId} 3`]);
  await m.hub.stop();
});

test("a change for several issues has the first start of each", async () => {
  using f = recoveryFixture();
  const m = await changeHub(f);
  const launch = launching(m);
  for (const work of [ONE, TWO]) {
    await launch(work);
    opened(f, work.workId, 1, 7);
  }
  await launch(pullWork(7), 1, "ci.repair");
  await ends(m);
  await m.settle();
  expect(runsOf(f).map((run) => [run.workId, "start" in run])).toEqual([
    [ONE.workId, true],
    [TWO.workId, true],
    [pullWork(7).workId, false],
  ]);
  await m.hub.stop();
});

test("a person's own pull request has no row, and one that Jig took over says so", async () => {
  using f = recoveryFixture();
  const m = await changeHub(f);
  await ends(m, 6);
  await launching(m)(pullWork(7), 1, "ci.repair");
  takenOver(f, 7, pullWork(7).workId);
  await ends(m);
  await m.settle();
  expect(changeOf(f, 6)).toBeUndefined();
  expect(changeOf(f)).toMatchObject({ takenOver: true });
  expect(runsOf(f)).toMatchObject([{ purpose: "checks" }]);
  await m.hub.stop();
});

test("what the row knows stays when the facts below it have gone", async () => {
  using f = recoveryFixture();
  let m = await merged(f);
  reading(f, 1, NOON, compared("a", "b", [[3, 1]]));
  f.db.run(withoutRow);
  m = { ...(await reopened(f, m)), launch: m.launch };
  await m.settle();
  const row = changes(f);
  expect(changeOf(f)).toMatchObject({ versions: [{ additions: 3 }] });
  forgetRows(f);
  f.db.run(
    "DELETE FROM event_record WHERE family IN ('claim-facts','pull-readiness')",
  );
  f.db.run("UPDATE effect SET evidence='{}' WHERE effect_kind='launch'");
  const again = await reopened(f, m);
  await again.settle();
  expect(changes(f)).toEqual(row);
  await again.hub.stop();
});

test("a row that nobody can read is made again and says that something was lost", async () => {
  using f = recoveryFixture();
  let m = await changeHub(f);
  await launching(m)(ONE);
  opened(f, ONE.workId, 1, 7);
  await ends(m);
  await m.settle();
  for (const body of ["{", "[]", '{"version":1,"runs":[7],"versions":[]}']) {
    f.db.run("UPDATE event_record SET body=? WHERE family='change-record'", [
      body,
    ]);
    replaceBody(f, "{");
    m = await reopened(f, m);
    await m.settle();
    expect(changeOf(f)).toMatchObject({ lost: true, runs: [{ isLess: true }] });
  }
  await m.hub.stop();
});

test("damaged facts leave the other changes and every report alone", async () => {
  using f = recoveryFixture();
  const m = await changeHub(f);
  const launch = launching(m);
  await launch(ONE);
  opened(f, ONE.workId, 1, 7);
  const work = await launch(TWO, 1, "pickup", null);
  opened(f, TWO.workId, 1, 8);
  reading(f, 1, NOON, "{");
  reading(f, 2, NOON, { headSha: 7, facts: { changedFiles: { files: 3 } } });
  f.db.run(
    "UPDATE effect SET target_body='{' WHERE work_id=? AND effect_kind='launch'",
    [ONE.workId],
  );
  f.db.run(
    "UPDATE event_record SET body='{' WHERE family='claim-facts' AND entity=?",
    [ONE.workId],
  );
  await ends(m);
  await ends(m, 8);
  await m.settle();
  expect(changeOf(f)?.versions).toEqual([{ head: sha("a"), base: sha("b") }]);
  await say(m, terminal(work), work);
  await m.settle();
  expect(runsOf(f, 8)[0]?.reports).toHaveLength(1);
  await m.hub.stop();
});

test("each version stands once, with what a read before the merge counted", async () => {
  using f = recoveryFixture();
  const m = await changeHub(f);
  await launching(m)(ONE);
  opened(f, ONE.workId, 1, 7);
  const reads: readonly object[] = [
    compared("c", "b", [
      [5, 2],
      [1, 1],
    ]),
    // The same version again, and one that no read could compare.
    compared("c", "b", [[9, 9]]),
    { headSha: sha("d"), baseSha: sha("b"), facts: { changedFiles: null } },
    // The base moved on, and the read compared an older head.
    compared("d", "f", [[4, 0]]),
    { ...compared("c", "f", [[8, 8]]), headSha: sha("1") },
  ];
  for (const [n, body] of reads.entries()) reading(f, n + 1, NOON, body);
  m.clock.ms += HOUR;
  await ends(m);
  reading(f, 20, m.clock.ms + 1, compared("a", "b", [[7, 7]]));
  await m.settle();
  expect(changeOf(f)?.versions).toEqual([
    { head: sha("c"), base: sha("b"), additions: 6, deletions: 3 },
    { head: sha("d"), base: sha("b") },
    { head: sha("d"), base: sha("f"), additions: 4, deletions: 0 },
    { head: sha("1"), base: sha("f") },
    { head: sha("a"), base: sha("b") },
  ]);
  expect(changeOf(f)).toMatchObject({
    areas: { revision: sha("9"), names: ["hub"], isEarlier: true },
  });
  await m.hub.stop();
});

test("a comparison of no files counts none, and one without its files is a gap", async () => {
  using f = recoveryFixture();
  const m = await changeHub(f);
  await launching(m)(ONE);
  opened(f, ONE.workId, 1, 7);
  const unread = compared("a", "b", []);
  reading(f, 1, NOON, compared("c", "b", []));
  reading(f, 2, NOON, {
    ...unread,
    facts: { changedFiles: { ...unread.facts.changedFiles, files: undefined } },
  });
  await ends(m);
  await m.settle();
  expect(changeOf(f)?.versions).toEqual([
    { head: sha("c"), base: sha("b"), additions: 0, deletions: 0 },
    { head: sha("a"), base: sha("b") },
  ]);
  await m.hub.stop();
});

test("many reads are gone through in several decisions, and a row stays small", async () => {
  using f = recoveryFixture();
  const m = await changeHub(f);
  await launching(m)(ONE);
  opened(f, ONE.workId, 1, 7);
  const head = (n: number) => n.toString(16).padStart(40, "0");
  for (let n = 1; n <= 70; n += 1)
    reading(f, n, NOON, {
      ...compared("c", "b", [[n, 0]]),
      headSha: head(n),
      facts: {
        changedFiles: {
          ...compared("c", "b", [[n, 0]]).facts.changedFiles,
          headSha: head(n),
        },
      },
    });
  await ends(m);
  await m.settle();
  const versions = changeOf(f)?.versions as { head: string }[];
  expect(versions).toHaveLength(50);
  expect(versions[0]?.head).toBe(head(1));
  expect(versions.at(-1)?.head).toBe(sha("a"));
  expect(changeOf(f)).toMatchObject({ moreVersions: true });
  await m.hub.stop();
});

test("a merge that the Hub hears of on a later day has both days", async () => {
  using f = recoveryFixture();
  const m = await changeHub(f);
  await launching(m)(ONE);
  opened(f, ONE.workId, 1, 7);
  const mergedAtMs = m.clock.ms;
  m.clock.ms += 2 * DAY;
  await ends(m, 7, "merged", mergedAtMs);
  await m.settle();
  expect(changeOf(f)).toMatchObject({ learnedDayMs: DAY_ONE + 2 * DAY });
  const at = f.db
    .query<{ at: number }, []>(
      "SELECT occurred_ms AS at FROM event_record WHERE family='change-record'",
    )
    .get()?.at;
  expect(Number(at)).toBe(DAY_ONE);
  await m.hub.stop();
});

test("a run says what its round was for, also when that was two things", async () => {
  using f = recoveryFixture();
  const m = await changeHub(f);
  const launch = launching(m);
  await launch(ONE);
  opened(f, ONE.workId, 1, 7);
  const rounds: readonly (readonly [object, string])[] = [
    [{ task: "review.respond", points: [1], checks: [] }, "review"],
    [{ task: "review.respond", points: [1], checks: [1] }, "review-and-checks"],
    [{ task: "ci.repair", points: [], checks: [1] }, "checks"],
    [{ task: "conflict.resolve", points: [1], checks: [1] }, "conflict"],
  ];
  for (const [n, [round]] of rounds.entries()) {
    const attempt = n + 1;
    await launch(pullWork(7), attempt, "ci.repair");
    const offerId = `${pullWork(7).workId}-${attempt}`;
    f.db.run(
      "UPDATE offer SET payload=json_set(payload,'$.round',json(?)) WHERE offer_id=?",
      [JSON.stringify(round), offerId],
    );
    f.db.run(
      "INSERT INTO attempt_recovery(p,work_id,attempt_no,offer_id,grant_rev) VALUES ('work',?,?,?,1) ON CONFLICT DO NOTHING",
      [pullWork(7).workId, attempt, offerId],
    );
  }
  await ends(m);
  await m.settle();
  expect(runsOf(f).map(({ purpose }) => purpose)).toEqual([
    "first-version",
    ...rounds.map(([, purpose]) => purpose),
  ]);
  await m.hub.stop();
});
