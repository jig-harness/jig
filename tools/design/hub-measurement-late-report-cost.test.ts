// Scope: what reading a commit or a pull again costs once the day its checks
// and threads are counted on is stored. The rows read follow what the read
// changed, and never how much else that day holds. A report that changes claims
// of a stored day counts the claims of that day again, once and nothing else.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import {
  enableLoopStalls,
  observeLoopPass,
} from "../../packages/hub/src/adapters/loop-stalls.ts";
import type { Queries } from "../../packages/hub/src/storage/connection.ts";
import {
  decodeStats,
  EMPTY,
  encodeStats,
} from "../../packages/hub/src/storage/measurement/stats.ts";
import { dayTotals } from "../../packages/hub/src/storage/measurement/totals.ts";
import {
  ALPHA,
  BETA,
  claimOf,
  DAY,
  DAY_ONE,
  HOUR,
  type MeasuredHub,
  measuredHub,
  MONTH_ONE,
  MONTH_TWO,
  NOON,
  runOf,
  startedHub,
} from "./hub-measurement-fixture.ts";
import { accepted } from "./hub-storage-fixture.ts";
import { pullRead, readCommit, sha } from "./hub-storage-read-fixture.ts";
import {
  type Fixture,
  recoveryFixture,
} from "./hub-storage-recovery-fixture.ts";

const { partition } = ALPHA.pull;
const CHECKS = 30;
type Status = Parameters<MeasuredHub["readChecks"]>[1][string];

const checks = (statusOf: (index: number) => Status) =>
  Object.fromEntries(
    Array.from({ length: CHECKS }, (_, index) => [
      `check-${index}`,
      statusOf(index),
    ]),
  );

/** Read a pull whose first threads, `resolved` in number, are resolved. */
async function readThreads({ hub, clock }: MeasuredHub, resolved: number) {
  const reviewThreads = Array.from({ length: 20 }, (_, index) => ({
    threadId: `thread-${index}`,
    resolved: index < resolved,
    comments: [
      {
        commentId: `comment-${index}`,
        author: "reviewer",
        createdAtMs: NOON,
        headSha: null,
      },
    ],
  }));
  const read = readCommit(
    hub.captureSourceTarget(ALPHA.pull),
    [pullRead({ observedAtMs: clock.ms })],
    { sourceUpdatedAtMs: clock.ms, reviewThreads },
  );
  expect(await hub.recordTrustedRead(read)).toEqual(accepted);
}

/** The rows that the Hub's own loop monitor counts for one step. */
async function rowsOf(step: () => Promise<unknown>): Promise<number> {
  let rows = 0;
  {
    using _monitor = enableLoopStalls({
      limitMs: -1,
      emit: (stall) => {
        rows += stall.rows;
      },
    });
    await observeLoopPass("source-refresh", step);
  }
  return rows;
}

const byKey = (a: readonly string[], b: readonly string[]) =>
  JSON.stringify(a) < JSON.stringify(b) ? -1 : 1;

/** The stored totals of the first day, which must be what its evidence says. Its
 * month holds no other day, so the same is stored for both, and nothing is
 * withdrawn. */
function storedDay(f: Fixture): readonly string[][] {
  const counted = [...dayTotals(drizzle(f.db), partition, DAY_ONE).values()]
    .map(({ measure, dimensions, stats }) => [
      measure,
      dimensions,
      encodeStats(stats),
    ])
    .sort(byKey);
  const storedOf = (resolution: string, startMs: number) => {
    const rows = f.db
      .query<
        {
          measure: string;
          dimensions: string;
          stats: string;
          withdrawn_ms: number | null;
        },
        [string, string, number]
      >(
        `SELECT measure,dimensions,stats,withdrawn_ms FROM period_summary
          WHERE p=? AND resolution=? AND start_ms=?`,
      )
      .all(partition, resolution, startMs);
    expect(rows.filter((row) => row.withdrawn_ms !== null)).toEqual([]);
    // A group that lost its last fact stays, without figures.
    const [held = [], empty = []] = [true, false].map((holds) =>
      rows.filter(({ stats }) => {
        const { count, missing } = decodeStats(stats);
        return count + missing > 0 === holds;
      }),
    );
    for (const { stats } of empty)
      expect(decodeStats(stats)).toEqual({
        ...EMPTY,
        denominator: expect.any(Number),
      });
    return held
      .map(({ measure, dimensions, stats }) => [measure, dimensions, stats])
      .sort(byKey);
  };
  expect(storedOf("day", DAY_ONE)).toEqual(counted);
  expect(storedOf("month", MONTH_ONE)).toEqual(counted);
  return counted;
}

const countOf = (day: readonly string[][], measure: string, value: string) => {
  const row = day.find(
    ([name, dimensions]) => name === measure && dimensions?.includes(value),
  );
  assert(row?.[2], `expected ${measure} of ${value}`);
  return JSON.parse(row[2]).count;
};

/** Store a day with this many commits, and read one of them and its pull again
 * once its month is stored as well. */
async function costsAfter(commits: number) {
  using f = recoveryFixture();
  const m = await measuredHub(f, { ms: NOON });
  using _hub = m.hub;
  for (let commit = 0; commit < commits; commit++)
    await m.readChecks(
      ALPHA,
      checks(() => "queued"),
      commit.toString(16).padStart(40, "0"),
    );
  await m.readChecks(
    ALPHA,
    checks(() => "queued"),
  );
  await readThreads(m, 0);
  m.clock.ms = MONTH_TWO + HOUR;
  await m.settle();
  const all = (commits + 1) * CHECKS;
  expect(countOf(storedDay(f), "check-runs", "queued")).toBe(all);

  m.clock.ms += HOUR;
  const unchanged = await rowsOf(() =>
    m.readChecks(
      ALPHA,
      checks(() => "queued"),
      sha("a"),
    ),
  );
  expect(countOf(storedDay(f), "check-runs", "queued")).toBe(all);

  m.clock.ms += HOUR;
  const changed = await rowsOf(() =>
    m.readChecks(
      ALPHA,
      checks((index) => (index % 3 === 0 ? "failed" : "passed")),
      sha("a"),
    ),
  );
  const finished = storedDay(f);
  expect(countOf(finished, "check-runs", "failed")).toBe(CHECKS / 3);
  expect(countOf(finished, "check-runs", "passed")).toBe((CHECKS * 2) / 3);

  m.clock.ms += HOUR;
  const threads = await rowsOf(() => readThreads(m, 15));
  const resolved = storedDay(f);
  expect(countOf(resolved, "review-threads", "true")).toBe(15);
  expect(countOf(resolved, "review-threads", "false")).toBe(5);
  return { unchanged, changed, threads };
}

test("a repeated read costs the same however many checks the stored day holds", async () => {
  const small = await costsAfter(1);
  const large = await costsAfter(12);
  expect(small.unchanged).toBeGreaterThan(CHECKS);
  expect(large).toEqual(small);
});

/** Trim the first reports of a head's checks from a day that keeps this many
 * others, change them, and then read the same again. */
async function costAfterTrim(others: number) {
  using f = recoveryFixture();
  const m = await measuredHub(f, { ms: NOON });
  using _hub = m.hub;
  const queued = checks(() => "queued");
  await readThreads(m, 0);
  await m.readChecks(ALPHA, {
    ...queued,
    ...Object.fromEntries(
      Array.from({ length: others }, (_, index) => [
        `other-${index}`,
        "queued",
      ]),
    ),
  });
  m.clock.ms += DAY;
  await m.readChecks(ALPHA, queued);
  m.clock.ms += 35 * DAY;
  await m.settle();
  const trimmed = f.db
    .query<{ n: number }, []>(
      "SELECT count(*) AS n FROM trimmed_evidence WHERE source='ci'",
    )
    .get();
  expect(trimmed?.n).toBe(CHECKS);
  const passed = checks(() => "passed");
  await m.readChecks(ALPHA, passed);
  m.clock.ms += 1_000;
  return await rowsOf(() => m.readChecks(ALPHA, passed));
}

test("a repeated read after a change to trimmed checks reads nothing of their day", async () => {
  expect(await costAfterTrim(60)).toBe(await costAfterTrim(10));
});

/** Report a parent whose child's charge is also claimed on two stored days,
 * each with this many other runs that share a parent and have a charge each. */
async function costOfParent(others: number) {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const later = DAY_ONE + 10 * DAY;
  const days = [DAY_ONE, DAY_ONE + DAY];
  await m.report(BETA, {
    runEvidence: runOf("other", {
      charges: days.map((occurredAtMs, day) =>
        claimOf(`shared-${day}`, { occurredAtMs }),
      ),
    }),
  });
  await m.report(ALPHA, {
    ...({ resultKind: "proposal" } as object),
    completedAtMs: later,
    runEvidence: runOf("child", {
      parentRunId: "parent",
      charges: days.map((_, day) =>
        claimOf(`shared-${day}`, { occurredAtMs: later }),
      ),
    }),
  });
  const insert = f.db.query(`INSERT INTO observation
    (p,source,event_id,revision,binding,occurred_ms,observed_ms,coverage,work_id,attempt_no,run_id,parent_id,boundary,details)
    VALUES ('work','["host","h"]',?,1,'b',?,?,'complete',?,1,?,'other','["owner/repository"]',?)`);
  f.db.transaction(() => {
    for (const at of days)
      for (let index = 0; index < others; index++) {
        const run = `run-${at}-${index}`;
        const charge = claimOf(run, { occurredAtMs: at });
        const { provider, accountId, chargeId } = charge;
        const said = { outcome: "completed", resultKind: "terminal" };
        for (const [event, details] of [
          [["result", run, 1, "terminal"], said],
          [
            ["charge", provider, accountId, chargeId, run, 1, run],
            { stage: "implement", charge },
          ],
        ])
          insert.run(
            JSON.stringify(event),
            at,
            at,
            run,
            run,
            JSON.stringify({ version: 1, ...details }),
          );
      }
  })();
  m.clock.ms = DAY_ONE + 20 * DAY;
  await m.settle();
  const spent = () =>
    f.db
      .query<{ stats: string }, []>(
        `SELECT stats FROM period_summary WHERE p='work' AND resolution='day'
          AND measure='reported-spend' AND start_ms<${DAY_ONE + 2 * DAY}`,
      )
      .all()
      .reduce((sum, { stats }) => sum + decodeStats(stats).count, 0);
  expect(spent()).toBe(2 * others);
  const rows = await rowsOf(() =>
    m.report(ALPHA, {
      completedAtMs: later,
      runEvidence: runOf("parent", {
        includesChildren: true,
        charges: [claimOf("own", { occurredAtMs: later })],
      }),
    }),
  );
  // The parent has the child's charges now, so the claims of old stand again.
  expect(spent()).toBe(2 * others + 2);
  let statements = 0;
  const db: Queries = drizzle(f.db);
  const counted: Queries = {
    all<Row>(query: Parameters<Queries["all"]>[0]) {
      statements++;
      return db.all<Row>(query);
    },
    run: db.run.bind(db),
  };
  dayTotals(counted, "work", DAY_ONE, new Set(["claim"]));
  return { rows, statements };
}

test("a report that changes claims of stored days counts the claims of each day again once", async () => {
  const [few, many] = [await costOfParent(5), await costOfParent(25)];
  // Each claim is read as one of its day and as one of its charge.
  expect(many.rows - few.rows).toBe(2 * 20 * 2);
  // PostgreSQL takes its time for each statement, so a full day has no more.
  expect(many.statements).toBe(few.statements);
});
