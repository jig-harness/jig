// Scope: what reading a commit or a pull again costs once the day its checks
// and threads are counted on is stored. The rows read follow what the read
// changed, and never how much else that day holds.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import {
  enableLoopStalls,
  observeLoopPass,
} from "../../packages/hub/src/adapters/loop-stalls.ts";
import { encodeStats } from "../../packages/hub/src/storage/measurement/stats.ts";
import { dayTotals } from "../../packages/hub/src/storage/measurement/totals.ts";
import {
  ALPHA,
  DAY,
  DAY_ONE,
  HOUR,
  type MeasuredHub,
  measuredHub,
  NOON,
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
async function rowsOf(step: () => Promise<void>): Promise<number> {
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

/** The stored totals of the first day, which must be what its evidence says. */
function storedDay(f: Fixture): readonly string[][] {
  const stored = f.db
    .query(
      `SELECT measure,dimensions,stats FROM period_summary
        WHERE p=? AND resolution='day' AND start_ms=? AND withdrawn_ms IS NULL
          AND json_extract(stats,'$.denominator')>0`,
    )
    .values(partition, DAY_ONE) as string[][];
  const counted = [...dayTotals(drizzle(f.db), partition, DAY_ONE).values()];
  expect(stored.sort(byKey)).toEqual(
    counted
      .map(({ measure, dimensions, stats }) => [
        measure,
        dimensions,
        encodeStats(stats),
      ])
      .sort(byKey),
  );
  return stored;
}

const countOf = (day: readonly string[][], measure: string, value: string) => {
  const row = day.find(
    ([name, dimensions]) => name === measure && dimensions?.includes(value),
  );
  assert(row?.[2], `expected ${measure} of ${value}`);
  return JSON.parse(row[2]).count;
};

/** Store a day with this many commits, and read one of them and its pull again
 * on the next day. */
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
  m.clock.ms = DAY_ONE + DAY + HOUR;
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
