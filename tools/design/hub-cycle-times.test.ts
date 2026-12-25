// Scope: the median cycle time of merged pull requests, read from Hub storage:
// it is taken over the merges of the whole window and not over its days, says
// how many merges state no time, and is never made from fewer merges than the
// reader's days are.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { dayOf } from "../../packages/hub/src/storage/measurement/periods.ts";
import { medianOf } from "../../packages/hub/src/storage/measurement/stats.ts";
import { journalTracker, settleLaunch } from "./hub-launch-fixture.ts";
import {
  ALPHA,
  BETA,
  DAY,
  DAY_ONE,
  type Delivery,
  deliveryOf,
  HOUR,
  type MeasuredHub,
  NOON,
  type Reader,
  REPOSITORIES,
  startedHub,
} from "./hub-measurement-fixture.ts";
import { accepted } from "./hub-storage-fixture.ts";
import { sha } from "./hub-storage-read-fixture.ts";
import { recoveryFixture } from "./hub-storage-recovery-fixture.ts";

const BOTH = REPOSITORIES.map(({ repoId }) => repoId);
const LAST = DAY_ONE + 6 * DAY;

/** Merges a pull request, which an attempt was launched for `hours` before. */
function merging(m: MeasuredHub) {
  const nextLink = journalTracker();
  return async (
    of: Delivery,
    prNumber: number,
    mergedAtMs: number,
    hours?: number,
    on: readonly Delivery[] = [of],
  ) => {
    const pull = { ...of.pull, target: JSON.stringify(["pull", prNumber]) };
    m.clock.ms = mergedAtMs - (hours ?? 0) * HOUR;
    await m.readPull({ ...of, pull }, { prNumber });
    if (hours !== undefined) {
      const lease = prNumber.toString(16).padStart(32, "0");
      const work = deliveryOf(
        `pull:forge:${of.repositoryId}:${prNumber}`,
        of.repositoryId,
        "d",
      );
      await m.startAttempt({ ...work, leaseId: lease }, 1, [
        pull,
        ...on.filter((other) => other !== of).map((other) => other.pull),
      ]);
      await settleLaunch(m, nextLink, {
        workId: work.workId,
        attempt: 1,
        leaseId: lease,
        reservationId: (prNumber + 0x1000).toString(16).padStart(32, "0"),
        invocationId: (prNumber + 0x2000).toString(16).padStart(32, "0"),
        workflow: "ci.repair",
        startedAtMs: m.clock.ms,
        exitedAtMs: mergedAtMs,
      });
    }
    m.clock.ms = mergedAtMs;
    await m.readPull(
      { ...of, pull },
      {
        prNumber,
        state: "merged",
        landed: {
          eventId: "merge",
          revision: 1,
          occurredAtMs: mergedAtMs,
          beforeSha: sha("b"),
          afterSha: sha("e"),
        },
      },
    );
  };
}

function medianFor(
  { hub, clock }: Pick<MeasuredHub, "hub" | "clock">,
  reader: Reader,
  days: 7 | 14 = 7,
  lastDayMs = dayOf(clock.ms),
) {
  const answer = hub.cycleTimes(reader, { days, lastDayMs, median: true });
  assert(answer.ok, "expected the reader's cycle times");
  expect(answer.series).toHaveLength(days);
  return answer.median;
}

test("the median is over the merges of the window, with stored and live days alike", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const reader = await m.grantReader(BOTH, ["health.read"]);
  const merge = merging(m);
  // Three short ones on one day and a long one on each of two others: the mean
  // is 14 h, the median of the days' figures 30 h.
  await merge(ALPHA, 21, NOON, 1);
  await merge(ALPHA, 22, NOON + HOUR, 2);
  await merge(BETA, 23, NOON + 2 * HOUR, 3);
  await merge(ALPHA, 24, NOON + 2 * DAY, 30);
  // One that a person made, so nobody knows how long it took.
  await merge(ALPHA, 25, NOON + 2 * DAY);
  await m.settle();
  await merge(BETA, 26, LAST + 12 * HOUR, 34);
  const whole = {
    kind: "measured",
    medianMs: 3 * HOUR,
    count: 5,
    missing: 1,
  } as const;
  expect(medianFor(m, reader)).toEqual(whole);
  m.clock.ms = LAST + DAY;
  // A request that began before midnight still gets the days it asked for.
  expect(medianFor(m, reader, 7, LAST)).toEqual(whole);
  const asked = m.hub.cycleTimes(reader, {
    days: 7,
    lastDayMs: LAST,
    median: false,
  });
  assert(asked.ok);
  expect(asked.series.at(-1)?.[0]?.value).toMatchObject({ total: 34 * HOUR });
  // The first day leaves the shorter window at midnight.
  expect(medianFor(m, reader)).toEqual({
    ...whole,
    medianMs: 32 * HOUR,
    count: 2,
  });
  expect(medianFor(m, reader, 14)).toEqual(whole);
  // Once every day is stored, it is still the same.
  await m.settle();
  expect(medianFor(m, reader, 14)).toEqual(whole);
  expect(
    m.hub.cycleTimes(reader, { days: 7, lastDayMs: LAST, median: false }),
  ).not.toHaveProperty("median");
});

test("a reader's median holds only merges they may see, and none that rests on hidden work", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const merge = merging(m);
  await merge(ALPHA, 21, NOON, 1);
  await merge(BETA, 22, NOON, 9);
  await merge(BETA, 23, NOON, 11);
  const one = { kind: "measured", count: 1, missing: 0 } as const;
  const wide = await m.grantReader(BOTH, ["health.read"]);
  expect(medianFor(m, wide)).toMatchObject({ medianMs: 9 * HOUR, count: 3 });
  const alpha = await m.grantReader([ALPHA.repo], ["health.read"]);
  expect(medianFor(m, alpha)).toEqual({ ...one, medianMs: HOUR });
  // The wide grant ended with the narrower one.
  expect(
    m.hub.cycleTimes(wide, { days: 7, lastDayMs: LAST, median: true }),
  ).toEqual({
    ok: false,
    code: "grant-stale",
  });

  // An attempt on both repositories led to one merge, on another day.
  await merge(ALPHA, 24, NOON + DAY, 5, [ALPHA, BETA]);
  expect(medianFor(m, alpha)).toEqual({ kind: "withheld" });
  await m.settle();
  m.clock.ms = NOON + 3 * DAY;
  await m.settle();
  expect(medianFor(m, alpha)).toEqual({ kind: "withheld" });
  const again = await m.grantReader(BOTH, ["health.read"]);
  expect(medianFor(m, again)).toMatchObject({ medianMs: 7 * HOUR, count: 4 });

  const writer = await m.grantReader(BOTH, ["work.operate"]);
  expect(
    m.hub.cycleTimes(writer, { days: 7, lastDayMs: LAST, median: true }),
  ).toEqual({
    ok: false,
    code: "outside-scope",
  });
});

test("work that has since reached another repository counts at once, before upkeep restates its day", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using hub = m.hub;
  await merging(m)(ALPHA, 21, NOON, 1);
  m.clock.ms = NOON + DAY;
  await m.settle();
  const alpha = await m.grantReader([ALPHA.repo], ["health.read"]);
  const told = {
    kind: "measured",
    medianMs: HOUR,
    count: 1,
    missing: 0,
  } as const;
  expect(medianFor(m, alpha)).toEqual(told);

  // The stored day still names one repository. The work itself names both.
  const work = deliveryOf(
    `pull:forge:${ALPHA.repositoryId}:21`,
    ALPHA.repositoryId,
    "d",
  );
  await m.offer(work, 2, [ALPHA.pull, BETA.pull]);
  expect(medianFor(m, alpha)).toEqual({ kind: "withheld" });
  const wide = await m.grantReader(BOTH, ["health.read"]);
  expect(medianFor(m, wide)).toEqual(told);
  const [, other] = REPOSITORIES;
  assert(other);
  expect(await hub.purgeMeasurements(other)).toEqual(accepted);
  expect(medianFor(m, wide)).toEqual({ kind: "withdrawn", atMs: m.clock.ms });
});

test("a purge takes the median back, also once the merges are gone", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using hub = m.hub;
  const merge = merging(m);
  await merge(ALPHA, 21, NOON, 1);
  await merge(BETA, 22, NOON + HOUR, 9);
  m.clock.ms = NOON + 2 * DAY;
  await m.settle();
  const [, other] = REPOSITORIES;
  assert(other);
  expect(await hub.purgeMeasurements(other)).toEqual(accepted);
  const gone = { kind: "withdrawn", atMs: m.clock.ms } as const;
  const wide = await m.grantReader(BOTH, ["health.read"]);
  expect(medianFor(m, wide)).toEqual(gone);
  await m.settle();
  expect(medianFor(m, wide)).toEqual(gone);
  const alpha = await m.grantReader([ALPHA.repo], ["health.read"]);
  expect(medianFor(m, alpha)).toMatchObject({ medianMs: HOUR, count: 1 });
});

test("the middle of values", () => {
  expect(medianOf([])).toBeUndefined();
  expect(medianOf([10, 9, 100])).toBe(10);
  expect(medianOf([1, 100, 2, 4])).toBe(3);
  expect(medianOf([1, 2])).toBe(2);
});
