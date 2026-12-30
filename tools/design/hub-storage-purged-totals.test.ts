// The totals of a purged repository go with it: no row names it, its days or its
// models any more, and a total that shared its work never looks whole again.
import { expect, test } from "bun:test";
import { join } from "node:path";
import {
  encodeStats,
  ofValue,
} from "../../packages/hub/src/storage/measurement/stats.ts";
import { counts, GPT, OPUS, purge, reopened } from "./hub-kept-runs-fixture.ts";
import { merging } from "./hub-launch-fixture.ts";
import {
  ALPHA,
  BETA,
  DAY,
  DAY_ONE,
  type Delivery,
  figures,
  HOUR,
  type MeasuredHub,
  MONTH_ONE,
  MONTH_TWO,
  NOON,
  startedHub,
} from "./hub-measurement-fixture.ts";
import { databaseAt } from "./hub-storage-fixture.ts";
import {
  type Fixture,
  recoveryFixture,
} from "./hub-storage-recovery-fixture.ts";

const REPOSITORY = { repositoryId: "repository", repoId: "owner/repository" };
const NAMES = ["owner/repository", "owner/other"];
const SHARED = { ...BETA, workId: "shared", leaseId: "c".repeat(32) };
const LATE = { ...ALPHA, workId: "late", leaseId: "d".repeat(32) };

const spent = (model: string, inputTokens: number) => ({
  usage: counts({ model, inputTokens }),
});

/** Work of one repository each. */
async function measured(f: Fixture) {
  const m = await startedHub(f);
  await m.startAttempt(LATE, 1, [ALPHA.issue]);
  await m.report(ALPHA, spent(OPUS, 100));
  await m.report(BETA, spent(GPT, 7));
  return m;
}

const stored = ({ db }: Pick<Fixture, "db">) =>
  db
    .query<
      {
        binding: string;
        resolution: string;
        measure: string;
        dimensions: string;
      },
      []
    >("SELECT binding,resolution,measure,dimensions FROM period_summary")
    .all();

/** What the rows still say of the first repository or of a model it used. */
const traces = (f: Pick<Fixture, "db">) =>
  stored(f).filter(
    ({ binding, dimensions }) =>
      binding.includes('"repository"') || dimensions.includes(OPUS),
  );

/** The input tokens of the first day and of its month, for a reader of these. */
async function told(m: MeasuredHub, names: readonly string[]) {
  const reader = await m.grantReader(names);
  return [
    figures(m, reader, "input-tokens"),
    figures(m, reader, "input-tokens", MONTH_ONE, "month"),
  ];
}
const TAKEN = { kind: "withdrawn" };
const everyFigure = (value: object) => [
  [expect.objectContaining(value)],
  [expect.objectContaining(value)],
];

test("a purge leaves the totals of a repository that shared no work as they were", async () => {
  using f = recoveryFixture();
  const m = await measured(f);
  using _hub = m.hub;
  m.clock.ms += 40 * DAY;
  await m.settle();
  const own = await told(m, ["owner/other"]);
  const check = async () => {
    for (const names of [["owner/repository"], NAMES])
      expect(await told(m, names)).toMatchObject(everyFigure(TAKEN));
    expect(await told(m, ["owner/other"])).toEqual(own);
  };
  await m.hub.purgeMeasurements(REPOSITORY);
  await check();
  await m.settle();
  await check();
  expect(traces(f)).toEqual([]);
  await m.report(LATE, { ...spent(OPUS, 5), completedAtMs: NOON });
  await m.settle();
  await check();
  expect(traces(f)).toEqual([]);
});

/** A day whose month is stored, a stored day of an open month, and today. */
const DAYS = [DAY_ONE, DAY_ONE + 40 * DAY, DAY_ONE + 42 * DAY] as const;
const MONTHS = [MONTH_ONE, MONTH_TWO] as const;
const SIDES = [
  [ALPHA, BETA],
  [BETA, ALPHA],
] as const;

/** On each of the days a run over both repositories that has no duration, and a
 * merge, a run and a check of the one alone. A merge whose work was about both
 * leaves out the stored day, so that in its month only today has one. */
async function sharedDays(m: MeasuredHub, left: Delivery) {
  const merge = merging(m);
  for (const [n, dayMs] of DAYS.entries()) {
    m.clock.ms = dayMs;
    await m.settle();
    const number = 20 + 10 * n;
    const noon = dayMs + 12 * HOUR;
    if (dayMs !== DAYS[1])
      await merge(ALPHA, number, noon + 2 * HOUR, 1, [ALPHA, BETA]);
    await merge(left, number + 1, noon + 4 * HOUR, 1);
    await m.report(
      {
        ...left,
        workId: `pull:forge:${left.repositoryId}:${number + 1}`,
        leaseId: (number + 1).toString(16).padStart(32, "0"),
      },
      spent(GPT, 7),
    );
    await m.readChecks(left, { [`ci-${n}`]: "passed" });
    const both = {
      ...SHARED,
      workId: `shared-${n}`,
      leaseId: String(n + 1).repeat(32),
    };
    await m.startAttempt(both, 1, [ALPHA.issue, BETA.issue]);
    await m.report(both, { resultKind: "proposal", ...spent(OPUS, 1000) });
  }
  await m.settle();
}

test.each(
  SIDES.map(([gone, left]) => ({
    gone,
    left,
    name: gone.repositoryId,
  })),
)(
  "a purge of $name takes from the other one only what they shared",
  async ({ gone, left }) => {
    using f = recoveryFixture();
    const m = await startedHub(f);
    const late = DAYS.map((dayMs, n) => ({
      completedAtMs: dayMs + 12 * HOUR,
      work: { ...gone, workId: `late-${n}`, leaseId: `d${n}`.repeat(16) },
    }));
    for (const { work } of late) await m.startAttempt(work, 1, [gone.issue]);
    await sharedDays(m, left);
    const before = join(f.dir, "before-purge.sqlite");
    f.db.query("VACUUM INTO ?").run(before);

    const seenBy = async (hub: MeasuredHub, names: readonly string[]) => {
      const reader = await hub.grantReader(names);
      const of = (
        measure: Parameters<typeof figures>[2],
        days: readonly number[] = DAYS,
      ) => [
        ...days.map((at) => figures(hub, reader, measure, at)),
        ...MONTHS.map((at) => figures(hub, reader, measure, at, "month")),
      ];
      return {
        whole: [
          ...of("merges"),
          ...of("check-runs"),
          ...of("attempt-duration-ms"),
          figures(hub, reader, "cycle-time-ms", DAYS[1]),
        ],
        shared: [
          ...of("reports"),
          ...of("input-tokens"),
          ...of("cycle-time-ms", [DAYS[0], DAYS[2]]),
        ],
      };
    };
    const { whole } = await seenBy(m, [left.repo]);
    expect(whole).toHaveLength(16);
    for (const groups of whole)
      expect(groups).toEqual([
        expect.objectContaining({ count: expect.any(Number) }),
      ]);
    const check = async (hub: MeasuredHub) => {
      const now = await seenBy(hub, [left.repo]);
      expect(now.whole).toEqual(whole);
      // Work that both had part in is gone, and a smaller sum would not say so.
      for (const groups of now.shared) {
        expect(groups.length).toBeGreaterThan(0);
        for (const figure of groups)
          expect(figure).toMatchObject({ kind: "withheld" });
      }
      // Who sees the purged one gets no figure of either kind.
      for (const names of [[gone.repo], NAMES]) {
        const reader = await hub.grantReader(names);
        for (const measure of ["merges", "reports"] as const)
          for (const at of DAYS)
            expect(figures(hub, reader, measure, at)).toEqual([
              expect.objectContaining(TAKEN),
            ]);
      }
    };
    const nothingLeft = (db: Pick<Fixture, "db">) =>
      expect(
        stored(db).filter(
          ({ binding, dimensions }) =>
            binding.includes(`"${gone.repositoryId}"`) ||
            dimensions.includes(OPUS),
        ),
      ).toEqual([]);

    m.clock.ms += HOUR;
    expect(
      await m.hub.purgeMeasurements({
        repositoryId: gone.repositoryId,
        repoId: gone.repo,
      }),
    ).toMatchObject({ ok: true });
    // It counts at once, before upkeep has come.
    await check(m);
    await m.settle();
    await check(m);
    nothingLeft(f);
    // Evidence of each of the days that comes only now.
    for (const { work, completedAtMs } of late)
      expect(
        await m.report(work, { ...spent(OPUS, 5), completedAtMs }),
      ).toMatchObject({ ok: true });
    await check(m);
    // Upkeep would take a total that came back, but not its evidence.
    nothingLeft(f);
    await m.settle();
    await check(m);
    nothingLeft(f);
    expect(
      f.db
        .query("SELECT work_id FROM observation WHERE work_id LIKE 'late-%'")
        .all(),
    ).toEqual([]);
    // The close of the periods, and the same Hub after a start.
    m.clock.ms += 45 * DAY;
    await m.settle();
    await check(m);
    nothingLeft(f);
    const next = await reopened(f, m);
    await check(next);
    await next.settle();
    await check(next);
    nothingLeft(f);
    const old = await reopened(f, next, before);
    await check(old);
    await old.settle();
    using copy = databaseAt(before, { readonly: true });
    await check(old);
    nothingLeft({ db: copy });
    // A purge of the other one leaves nothing of the marks either.
    await purge(old, left.repositoryId, HOUR);
    expect(stored({ db: copy })).toEqual([]);
    await old.hub.stop();
  },
);

test("a mark speaks for its measure, also after the next purge, and one that names none for all", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  m.clock.ms += 40 * DAY;
  await m.settle();
  const mark = (binding: string, dimensions: string) =>
    f.db.run(
      `INSERT INTO period_summary(p,binding,resolution,start_ms,measure,definition,dimensions,revision,stats,withdrawn_ms)
        VALUES ('work',?,'day',?,'purged','purged/1',?,1,?,1)`,
      [binding, DAY_ONE, dimensions, encodeStats(ofValue(null))],
    );
  const marked = ['{"measure":"input-tokens"}', '{"measure":"reports"}'];
  for (const dimensions of marked) mark('["other","repository"]', dimensions);
  await m.hub.purgeMeasurements(REPOSITORY);
  await m.settle();
  const reader = await m.grantReader(["owner/other"]);
  const isWithheld = (measure: "input-tokens" | "output-tokens" | "reports") =>
    JSON.stringify(figures(m, reader, measure)).includes("withheld");
  const left = marked.map((dimensions) => ({
    binding: '["other"]',
    resolution: "day",
    measure: "purged",
    dimensions,
  }));
  expect(stored(f)).toHaveLength(2);
  expect(stored(f)).toEqual(expect.arrayContaining(left));
  expect(isWithheld("reports")).toBe(true);
  expect(isWithheld("input-tokens")).toBe(true);
  expect(isWithheld("output-tokens")).toBe(false);
  mark('["other"]', "{}");
  expect(isWithheld("output-tokens")).toBe(true);
});
