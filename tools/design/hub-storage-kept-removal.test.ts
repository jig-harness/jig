// What the Hub keeps of a run goes whole 180 days after the run ended, and
// nothing that comes late, is read again or is restored brings it back.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { join } from "node:path";
import {
  names,
  put,
  runBody,
  type KeptRow,
} from "./hub-kept-removal-fixture.ts";
import { purge, reopened, say, terminal } from "./hub-kept-runs-fixture.ts";
import {
  ALPHA,
  BETA,
  DAY,
  HOUR,
  type MeasuredHub,
  NOON,
  startedHub,
} from "./hub-measurement-fixture.ts";
import {
  answersOf,
  mark,
  reviewedPull,
  seen,
  thread,
} from "./hub-review-answers-fixture.ts";
import { databaseAt } from "./hub-storage-fixture.ts";
import {
  MINUTE,
  openPulls,
  run as check,
} from "./hub-storage-open-pulls-fixture.ts";
import {
  type Fixture,
  recoveryFixture,
  runner,
} from "./hub-storage-recovery-fixture.ts";

const KEPT = 180 * DAY;
const OWN = 'repo:["forge","repository"]';
/** The day on which these tests look, and the newest time that has gone then. */
const TODAY = NOON + 200 * DAY;
const OLD = TODAY - KEPT;
const YOUNG = OLD + 1;

/** A Hub on that day, whose own first claims have gone. */
async function hubOfToday(f: Fixture) {
  const m = await startedHub(f);
  m.clock.ms = TODAY;
  await m.settle();
  expect(names(f)).toEqual([]);
  return m;
}

test("each row goes whole once its run has ended 180 days ago", async () => {
  using f = recoveryFixture();
  const m = await hubOfToday(f);
  using _hub = m.hub;
  const at = (family: string, entity: string, atMs: number) => ({
    family,
    entity,
    atMs,
  });
  const claim = (entity: string, atMs = OLD) => at("claim-facts", entity, atMs);
  const runs = (entity: string, ...times: readonly number[]): KeptRow => ({
    ...at("run-record", entity, Math.max(...times)),
    body: runBody(...times),
  });
  put(f, [
    // A claim whose run never said that it ended counts from its start.
    claim("no-end"),
    claim("no-end-young", YOUNG),
    // One whose run ended later stays as long as that one.
    claim("long-run", NOON),
    runs("long-run", YOUNG),
    claim("answered", NOON),
    at("review-answers", "answered", YOUNG),
    claim("both"),
    runs("both", OLD),
    at("review-answers", "both", OLD),
    // The row of a run goes with its last report, and until then not in part.
    runs("two-reports", NOON, YOUNG),
    // The young row of another attempt keeps nothing.
    claim("next-attempt"),
    { ...runs("next-attempt", YOUNG), revision: 2 },
    // A wait has its own end.
    at("ended-wait", "both", OLD),
    at("ended-wait", "young", YOUNG),
    // So has a row that nobody can read, or that names no repository.
    { ...claim("damaged"), body: "{", binding: "[" },
    { ...claim("damaged-young", YOUNG), body: "{", binding: "[" },
    { ...at("run-record", "nobody", OLD), binding: "[]" },
    // In a repository's own partition.
    { ...at("ended-wait", '["pull",7]', OLD), p: OWN },
    { ...at("ended-wait", '["pull",8]', YOUNG), p: OWN },
    { ...at("review-answers", "0a", OLD), p: OWN },
    { ...at("review-answers", "0b", YOUNG), p: OWN },
    // Other kinds of records have their own time.
    at("attempt-contact", "work", OLD),
  ]);
  await m.settle();
  const left = [
    "claim-facts answered 1",
    "claim-facts damaged-young 1",
    "claim-facts long-run 1",
    "claim-facts no-end-young 1",
    'ended-wait ["pull",8] 1',
    "ended-wait young 1",
    "review-answers 0b 1",
    "review-answers answered 1",
    "run-record long-run 1",
    "run-record next-attempt 2",
    "run-record two-reports 1",
  ];
  expect(names(f)).toEqual(left);
  expect(names(f, ["attempt-contact"])).toContain("attempt-contact work 1");
  m.clock.ms += 1;
  await m.settle();
  expect(names(f)).toEqual([]);
});

test("the removal goes in small steps, and other decisions pass between them", async () => {
  using f = recoveryFixture();
  const m = await hubOfToday(f);
  using hub = m.hub;
  // Many lists of repositories, for the index leads by them.
  f.db.run(
    `INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<600)
      SELECT 'work',CASE WHEN i%2=0 THEN 'claim-facts' ELSE 'ended-wait' END,'work-'||i,1,
        '["r'||(i%130)||'"]',CASE WHEN i>500 THEN ? ELSE ? END,'{"version":1}' FROM n`,
    [YOUNG, OLD],
  );
  let steps = 0;
  for (;;) {
    const before = names(f).length;
    const step = await hub.maintainMeasurements("work");
    assert(step.ok, "expected upkeep to go on");
    expect(before - names(f).length).toBeLessThanOrEqual(100);
    if (!step.changed && !("more" in step)) break;
    steps += 1;
    if (steps === 2) await m.readIssue(ALPHA, { title: "in between" });
  }
  expect(steps).toBeGreaterThanOrEqual(5);
  expect(names(f)).toHaveLength(100);
});

test("neither a late report, nor a start, nor an older copy brings a run back", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  await say(m, terminal());
  expect(names(f)).toEqual([
    "claim-facts alpha 1",
    "claim-facts beta 1",
    "run-record alpha 1",
  ]);
  const before = join(f.dir, "before.sqlite");
  f.db.query("VACUUM INTO ?").run(before);
  // Two reports that come only now: the same again, and the first of a run that
  // ended on that day as well.
  m.clock.ms = NOON + KEPT;
  const late = { completedAtMs: NOON };
  await say(m, terminal(ALPHA, late));
  await say(m, terminal(BETA, late), BETA);
  await m.settle();
  expect(names(f)).toEqual([]);
  // A Hub that starts looks at every stored report once more.
  f.db.run(
    "UPDATE observation SET occurred_ms=? WHERE event_id LIKE '[\"result\",%'",
    [NOON],
  );
  const next = await reopened(f, m);
  await next.settle();
  expect(names(f)).toEqual([]);
  // Another clock, that goes back and is set right again.
  next.clock.ms -= DAY;
  await next.settle();
  next.clock.ms += DAY;
  await next.settle();
  expect(names(f)).toEqual([]);

  const old = await reopened(f, next, before);
  using _old = old.hub;
  await old.settle();
  using db = databaseAt(before, { readonly: true });
  expect(names({ db })).toEqual([]);
});

test("a row whose time is over counts as gone before upkeep comes to it", async () => {
  using f = recoveryFixture();
  const m = await hubOfToday(f);
  using _hub = m.hub;
  put(f, [
    {
      family: "run-record",
      entity: "alpha",
      atMs: OLD,
      body: { ...runBody(OLD), lost: true },
    },
  ]);
  await say(m, terminal());
  const [row] = f.db
    .query<{ body: string }, []>(
      "SELECT body FROM event_record WHERE family='run-record'",
    )
    .all();
  const { lost, reports } = JSON.parse(row?.body ?? "{}");
  expect(lost).toBeUndefined();
  expect(reports).toMatchObject([{ atMs: TODAY }]);
});

test.each([true, false])(
  "a read that still shows an old comment doesn't write it again (upkeep first: %s)",
  async (upkeepFirst) => {
    using on = await reviewedPull();
    await on.read([thread("T1", "person")]);
    await on.round(1, ["T1", "T2"]);
    // The row has the day alone, so it goes at the start of that day.
    on.clock.ms += KEPT - 13 * HOUR;
    await on.settle();
    expect(seen(on.f)).toHaveLength(1);
    on.clock.ms += HOUR;
    if (upkeepFirst) {
      await on.settle();
      expect(seen(on.f)).toEqual([]);
    }
    const raised = { atMs: on.clock.ms };
    const shown = [thread("T1", "person"), thread("T2", "automatic", raised)];
    await on.read(shown);
    // An answer of today keeps the old thread, without what nobody knows now.
    await on.say([
      { threadId: "T1", answer: "fixed" },
      { threadId: "T2", answer: "rejected" },
    ]);
    expect(answersOf(on.f)?.answers).toContainEqual({
      thread: mark("T1"),
      answer: "fixed",
    });
    await on.settle();
    await on.read(shown);
    expect(seen(on.f).map(({ entity }) => entity)).toEqual([mark("T2")]);
  },
);

test("answers of a round that ended too long ago leave nothing", async () => {
  using on = await reviewedPull();
  await on.round(1, ["T1"]);
  on.clock.ms += KEPT;
  await on.say([{ threadId: "T1", answer: "fixed" }], { completedAtMs: NOON });
  expect(answersOf(on.f)).toBeUndefined();
});

test("a wait that began too long ago leaves nothing when it ends", async () => {
  using f = recoveryFixture();
  using on = await openPulls(f);
  const pending = { checks: [check("gates", "pending", "gates-1")], red: [] };
  await on.read(7, pending);
  // The same run of the check goes on, however long nobody looked.
  on.pass(KEPT / MINUTE);
  await on.read(7, pending);
  on.pass(1);
  await on.read(7, { checks: [check("gates", "passed")], red: [] });
  expect(names(f)).toEqual([]);
});

test.each(["paused", "gone"])(
  "a wait for a host that is %s after too long leaves nothing",
  async (end) => {
    using f = recoveryFixture();
    const m = await startedHub(f);
    using hub = m.hub;
    const look = { waiting: [], paused: [] };
    // Work without an attempt that runs, or no wait would begin.
    const workId = "pull:forge:repository:8";
    await hub.keepPlaceWaits("rounds", { ...look, waiting: [workId] });
    expect(names(f, ["place-wait"])).toHaveLength(1);
    m.clock.ms += KEPT;
    await hub.keepPlaceWaits("rounds", {
      ...look,
      paused: end === "paused" ? [workId] : [],
    });
    expect(names(f, ["ended-wait"])).toEqual([]);
  },
);

const HOST = runner.hostId;
const packages = (revision: number, binding: string, entity = HOST) => ({
  family: "host-packages",
  p: "directory",
  entity,
  revision,
  binding,
  atMs: NOON,
  body: { version: 1, packages: { dispatcher: `d${revision}` } },
});
const runsNow = ({ db }: Pick<Fixture, "db">, host: string, boot: string) =>
  db.run(
    "INSERT INTO incarnation_history(p,host_id,boot) VALUES ('directory',?,?)",
    [host, boot],
  );
const said = (f: Pick<Fixture, "db">) =>
  names(f, ["host-packages"]).map((name) =>
    name.replace("host-packages ", "").replace(HOST, "host"),
  );
const claimNames = (
  { db }: Pick<Fixture, "db">,
  workId: string,
  body: string,
) =>
  db.run(
    "UPDATE event_record SET body=? WHERE family='claim-facts' AND entity=?",
    [body, workId],
  );

/** Two claims of one host, and what it and another host said. */
async function twoClaims(f: Fixture): Promise<MeasuredHub> {
  const m = await startedHub(f);
  runsNow(f, HOST, "now");
  put(f, [
    packages(1, "before"),
    packages(2, "before"),
    packages(3, ""),
    packages(4, "now"),
    packages(5, "now"),
    packages(2, "gone", "other-host"),
  ]);
  claimNames(f, "alpha", '{"hostPackages":2,"version":1}');
  claimNames(f, "beta", '{"hostPackages":3,"version":1}');
  return m;
}

test("a host's packages go with the last claim that names them", async () => {
  using f = recoveryFixture();
  const m = await twoClaims(f);
  using _hub = m.hub;
  await m.settle();
  // The newest word of the process that runs now is what the next claim names.
  expect(said(f)).toEqual(["host 2", "host 3", "host 5"]);
  await purge(m);
  expect(said(f)).toEqual(["host 2", "host 5"]);
  m.clock.ms = NOON + KEPT;
  await m.settle();
  expect(said(f)).toEqual(["host 5"]);
  // Another process of the host takes over.
  f.db.run("UPDATE incarnation_history SET retired_ms=1 WHERE boot='now'");
  m.clock.ms += DAY;
  await m.settle();
  expect(said(f)).toEqual([]);
});

test("a host's packages go when the last claim goes in a later pass", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  await m.settle();
  put(f, [packages(9, "before")]);
  // More claims than one step of a purge reads, and the last one names them.
  f.db.run(
    `INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<510)
      SELECT 'work','claim-facts','a'||i,1,'["other"]',?,'{"version":1}' FROM n`,
    [NOON],
  );
  claimNames(f, "beta", '{"hostPackages":9,"version":1}');
  m.clock.ms += HOUR;
  const { hub } = m;
  await hub.purgeMeasurements({ repositoryId: "other", repoId: "owner/other" });
  expect(await hub.maintainMeasurements("work")).toMatchObject({ ok: true });
  for (;;) {
    const step = await hub.maintainMeasurements("directory");
    if (!step.ok || (!step.changed && !("more" in step))) break;
  }
  expect(said(f)).toEqual(["host 9"]);
  await m.settle();
  expect(said(f)).toEqual([]);
  await hub.stop();
});

test.each([
  "{",
  "{}",
  '{"version":2,"hostPackages":3}',
  '{"version":"1","hostPackages":3}',
  '{"version":9999999999999999999,"hostPackages":3}',
  '{"version":1,"hostPackages":"3"}',
  '{"version":1,"hostPackages":null}',
])(
  "a claim that can't be read may name any packages of its host: %s",
  async (body) => {
    using f = recoveryFixture();
    const m = await twoClaims(f);
    using _hub = m.hub;
    claimNames(f, "beta", body);
    await m.settle();
    expect(said(f)).toEqual([1, 2, 3, 4, 5].map((n) => `host ${n}`));
  },
);

test("the packages of one host go in small steps", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using hub = m.hub;
  await m.settle();
  const own = said(f);
  // One write: many from beside the Hub would move its journal, and it pauses.
  f.db.transaction(() =>
    put(
      f,
      Array.from({ length: 250 }, (_, n) => packages(n + 10, "before")),
    ),
  )();
  m.clock.ms += DAY;
  const gone: number[] = [];
  for (;;) {
    const before = said(f).length;
    const step = await hub.maintainMeasurements("directory");
    assert(step.ok, "expected upkeep to go on");
    if (before > said(f).length) gone.push(before - said(f).length);
    if (!step.changed && !("more" in step)) break;
  }
  expect(gone).toEqual([100, 100, 50]);
  expect(said(f)).toEqual(own);
});
