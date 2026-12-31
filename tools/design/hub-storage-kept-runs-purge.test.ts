// What a purge does to the kept row of an attempt's runs: it takes all that the
// purged repository had until then, wherever the row or anything else says that
// the work was about it, and nothing brings that back.
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  bodyOf,
  copyAt,
  forgetRows,
  kept,
  NOBODYS,
  offeredAlso,
  proposal,
  PROPOSED,
  purge,
  reopened,
  reportsOf,
  rowOf,
  SAID,
  say,
  startedCases,
  terminal,
} from "./hub-kept-runs-fixture.ts";
import {
  ALPHA,
  BETA,
  DAY,
  type Delivery,
  HOUR,
  type MeasuredHub,
  NOON,
  startedHub,
} from "./hub-measurement-fixture.ts";
import { recoveryFixture } from "./hub-storage-recovery-fixture.ts";

/** An issue of the other repository, which can move to another one. */
const ISSUE: Delivery = {
  ...BETA,
  workId: "issue:tracker:team:beta",
  leaseId: "c".repeat(32),
};
const readIn = (m: MeasuredHub, repositoryId: string) =>
  m.readIssue({ ...ISSUE, repositoryId }, { itemId: "beta" });
async function startedIssue(m: MeasuredHub, repositoryId = "other") {
  await readIn(m, repositoryId);
  await m.startAttempt({ ...ISSUE, repositoryId }, 1, [ISSUE.issue]);
}

test("a purge takes what was reported before it, and nothing brings it back", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  await say(m, terminal());
  await say(m, proposal(BETA), BETA);
  await m.settle();
  const alpha = rowOf(f);
  const before = join(f.dir, "before-purge.sqlite");
  f.db.query("VACUUM INTO ?").run(before);
  m.clock.ms += HOUR;
  await m.hub.purgeMeasurements({
    repositoryId: "other",
    repoId: "owner/other",
  });
  // The end of the run is reported after the purge, before upkeep came to it.
  m.clock.ms += HOUR;
  await say(m, terminal(BETA), BETA);
  const left = {
    version: 1,
    reports: [{ ...SAID, atMs: NOON + 2 * HOUR }],
  };
  await m.settle();
  expect(bodyOf(f, BETA)).toEqual(left);
  expect(rowOf(f)).toEqual(alpha);

  // The purged report is sent again, the Hub starts again, a day passes.
  await m.report(BETA, proposal(BETA, { completedAtMs: NOON }));
  m.clock.ms += DAY;
  const next = await reopened(f, m);
  await next.settle();
  expect(bodyOf(f, BETA)).toEqual(left);
  const rows = kept(f);

  // A copy from before the purge learns of it from the log.
  const old = await reopened(f, next, before);
  using _old = old.hub;
  await old.settle();
  using db = copyAt(before);
  expect(kept({ db } as never)).toEqual(rows);
  // A later purge takes the rest.
  await purge(old);
  expect(kept({ db } as never)).toEqual(rows.slice(0, 1));
});

test("a purge finds the known repository of work whose other one is not known", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  for (const work of [ALPHA, BETA]) {
    offeredAlso(f, [NOBODYS], work);
    await say(m, terminal(work), work);
  }
  // Also one that no branch of the work is in.
  offeredAlso(
    f,
    [{ partition: 'repo:["forge","third"]', target: "[]" }],
    ALPHA,
  );
  await say(m, proposal());
  const said = { version: 1, isPartial: true };
  expect(kept(f)).toMatchObject([
    { entity: "alpha", binding: '["repository","third"]', body: said },
    { entity: "beta", binding: '["other"]', body: said },
  ]);
  // The row alone says it, also when the offer can no longer be read.
  f.db.run("UPDATE offer SET payload='{'");
  await purge(m);
  expect(kept(f)).toMatchObject([{ entity: "alpha", body: said }]);
  // The report itself stays for its time, and no start takes it up again.
  const next = await reopened(f, m);
  using _next = next.hub;
  await next.settle();
  expect(kept(f)).toMatchObject([{ entity: "alpha" }]);
});

test("a purge of either repository takes the run of work on both", async () => {
  for (const repositoryId of ["other", "repository"]) {
    using f = recoveryFixture();
    const m = await startedHub(f);
    using _hub = m.hub;
    await startedIssue(m);
    await say(m, proposal(ISSUE), ISSUE);
    // The end of the run is reported when the issue has moved on.
    await readIn(m, "repository");
    await say(m, terminal(ISSUE), ISSUE);
    expect(rowOf(f, ISSUE)).toMatchObject({
      binding: '["other","repository"]',
      body: { reports: [PROPOSED, SAID] },
    });
    // Neither report can be told apart by its repository, so both go.
    await purge(m, repositoryId);
    expect(rowOf(f, ISSUE)).toBeUndefined();
    const next = await reopened(f, m);
    using _next = next.hub;
    await next.settle();
    expect(rowOf(f, ISSUE)).toBeUndefined();
  }
});

test.each([
  ["left", "other", "repository"],
  ["came to", "repository", "other"],
])(
  "a purge takes the runs of an issue that %s the repository",
  async (_name, then, now) => {
    using f = recoveryFixture();
    const m = await startedHub(f);
    using _hub = m.hub;
    await startedIssue(m, then);
    await say(m, terminal(ISSUE), ISSUE);
    await readIn(m, now);
    expect(rowOf(f, ISSUE)).toBeDefined();
    await purge(m);
    expect(kept(f)).toEqual([]);
  },
);

test("a report in the very millisecond of a purge goes with it", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  await purge(m);
  // Upkeep has looked already, and the clock still stands.
  await say(m, terminal(BETA, { completedAtMs: m.clock.ms }), BETA);
  // As a Hub that did not know of the purge would have written it.
  f.db.run(
    `INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
      VALUES ('work','run-record','beta',1,'["other"]',?,?) ON CONFLICT DO NOTHING`,
    [
      m.clock.ms,
      JSON.stringify({
        version: 1,
        reports: [{ kind: "terminal", atMs: m.clock.ms }],
      }),
    ],
  );
  await m.settle();
  m.clock.ms += 1;
  await m.settle();
  expect(kept(f)).toEqual([]);
  await say(m, terminal(BETA, { completedAtMs: m.clock.ms }), BETA);
  await m.settle();
  expect(kept(f)).toMatchObject([{ entity: "beta" }]);
});

test("a purge takes a run whose host's clock was ahead", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  await say(m, terminal(BETA, { completedAtMs: NOON + 2 * HOUR }), BETA);
  // A report that arrives late names the end of its run.
  await say(m, terminal(ALPHA, { completedAtMs: NOON - HOUR }));
  await purge(m, "other", HOUR);
  const next = await reopened(f, m);
  using _next = next.hub;
  await next.settle();
  expect(kept(f)).toMatchObject([{ entity: "alpha" }]);
  expect(reportsOf(f)).toMatchObject([{ atMs: NOON - HOUR }]);
});

test("a late report from before a purge leaves no row", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  offeredAlso(f, [NOBODYS], BETA);
  await purge(m);
  m.clock.ms += HOUR;
  await say(m, terminal(BETA, { completedAtMs: NOON }), BETA);
  await m.settle();
  expect(kept(f)).toEqual([]);
  // Nor does it where only the row says that the work was of that repository.
  await say(m, proposal());
  f.db.run(
    "UPDATE event_record SET binding='[\"other\",\"repository\"]' WHERE family='run-record'",
  );
  const rows = kept(f);
  await say(m, terminal(ALPHA, { completedAtMs: NOON }));
  expect(kept(f)).toEqual(rows);
});

test("a purge takes a pull's run for good, also when its offer cannot be read", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  const pull = {
    ...BETA,
    workId: "pull:forge:other:7",
    leaseId: "c".repeat(32),
  };
  await m.startAttempt(pull, 1, [pull.pull]);
  await say(m, terminal(pull), pull);
  // The row names nothing, and no longer does the offer.
  f.db.run("UPDATE event_record SET binding='[]' WHERE family='run-record'");
  f.db.run("UPDATE offer SET payload='{' WHERE work_id=?", [pull.workId]);
  await purge(m);
  expect(kept(f)).toEqual([]);
  const next = await reopened(f, m);
  using _next = next.hub;
  await next.settle();
  expect(kept(f)).toEqual([]);
});

const hashed = (n: number) =>
  createHash("sha512").update(String(n)).digest("hex").slice(0, 90);
test.each([
  [60, hashed],
  [40_000, (n: number) => String(100_000_000 + n * 7_919)],
])(
  "a report on work of %p repositories is taken in, and a purge finds each",
  async (count, nameOf) => {
    using f = recoveryFixture();
    const m = await startedHub(f);
    using _hub = m.hub;
    // Names without a pattern, because an index entry is compressed.
    const names = Array.from({ length: count }, (_, n) => nameOf(n));
    offeredAlso(
      f,
      names.map((name) => ({
        partition: `repo:["forge","${name}"]`,
        target: '["pull",1]',
      })),
      BETA,
    );
    await say(m, terminal(BETA), BETA);
    expect(rowOf(f, BETA)).toMatchObject({
      binding: "[]",
      body: {
        version: 1,
        reports: [SAID],
        repositories: ["other", ...names].sort(),
      },
    });
    // The row names them itself, also when the offer can no longer be read.
    f.db.run("UPDATE offer SET payload='{' WHERE work_id='beta'");
    m.clock.ms += HOUR;
    const repositoryId = names.at(-1) ?? "";
    await m.hub.purgeMeasurements({ repositoryId, repoId: "owner/last" });
    // The first step alone: the totals of a day take no such list on PostgreSQL.
    expect(await m.hub.maintainMeasurements("work")).toMatchObject({
      changed: true,
    });
    expect(kept(f)).toEqual([]);
  },
  120_000,
);

test("any purge takes a row that cannot be read, whatever time it has", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const cases = await startedCases(m, [
    "body='{'",
    "body='null'",
    `body='{"reports":[{"atMs":1,"calls":"7","kind":"terminal"}],"version":1}'`,
    "binding='{'",
    "binding='{}'",
  ]);
  for (const [work, damage] of cases) {
    await say(m, terminal(work), work);
    f.db.run(
      `UPDATE event_record SET ${damage},occurred_ms=? WHERE family='run-record' AND entity=?`,
      [NOON + DAY, work.workId],
    );
  }
  await say(m, terminal());
  // While the evidence is there, the rows are written again from it.
  f.db.run("DELETE FROM token_line");
  f.db.run("DELETE FROM observation WHERE p='work'");
  await purge(m);
  // They are about another repository, but nobody can read that any more.
  expect(kept(f).map(({ entity }) => entity)).toEqual(["alpha"]);
});

test("no offer of other work stops a purge, whatever it holds", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const cases = await startedCases(m, [
    "{",
    "",
    "null",
    '{"inputs":{}}',
    '{"inputs":[1]}',
  ]);
  for (const [work] of cases) await say(m, terminal(work), work);
  await say(m, terminal(BETA), BETA);
  await m.settle();
  for (const [{ workId }, payload] of cases)
    f.db.run("UPDATE offer SET payload=? WHERE work_id=?", [payload, workId]);
  await purge(m);
  expect(kept(f).map(({ entity }) => entity)).toEqual(
    cases.map(([{ workId }]) => workId),
  );
});

test("what a purge has not removed yet is not taken up", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  await say(m, terminal());
  await say(m, terminal(BETA), BETA);
  forgetRows(f);
  m.clock.ms += HOUR;
  await m.hub.purgeMeasurements({
    repositoryId: "other",
    repoId: "owner/other",
  });
  const next = await reopened(f, m);
  using _next = next.hub;
  await next.settle();
  expect(kept(f)).toMatchObject([{ entity: "alpha" }]);
});

test("a purge takes the kept rows, also when a stored report cannot be read", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  await say(m, terminal());
  await say(m, terminal(BETA), BETA);
  f.db.run("UPDATE observation SET details='{' WHERE work_id='alpha'");
  // The totals of that day can't be counted, and upkeep says so.
  await expect(purge(m, "other", 2 * DAY)).rejects.toThrow(
    "invalid stored evidence",
  );
  expect(kept(f)).toMatchObject([{ entity: "alpha" }]);
});
