// Scope: that the Team load run can fail, and that a small run of it on the
// installed Hub counts everything once. The times come from the whole profile
// (tools/packages/hub-team-load.ts), which a shared runner cannot vouch for.
import { expect, test } from "bun:test";
import { createLanes, laneFor } from "../../packages/hub/src/server/lanes.ts";
import {
  countProblems,
  percentile,
  SMALL,
  TEAM,
  type Times,
  timeProblems,
} from "./hub-team-load/profile.ts";
import { reportOf } from "./hub-team-load.ts";
import { firstRenewals, runLoad } from "./hub-team-load/run.ts";

const even = (count: number, ms: number) =>
  Array.from({ length: count }, () => ms);
const good: Times = {
  acknowledgements: even(200, 900),
  snapshots: even(40, 290),
  hostReads: even(40, 490),
};

test("a percentile is the sample that its share does not exceed", () => {
  const hundred = Array.from({ length: 100 }, (_, at) => 100 - at);
  expect(percentile(hundred, 0.95)).toBe(95);
  expect(percentile(hundred, 0.99)).toBe(99);
  expect(percentile([7], 0.95)).toBe(7);
  expect(percentile([], 0.95)).toBeNaN();
});

test("a slow tail or too few samples miss a target, and one outlier does not", () => {
  expect(timeProblems(good)).toEqual([]);
  const tail = (samples: readonly number[], slow: number, ms: number) => [
    ...samples.slice(slow),
    ...even(slow, ms),
  ];
  expect(
    timeProblems({ ...good, snapshots: tail(good.snapshots, 2, 9_000) }),
  ).toEqual([]);
  expect(
    timeProblems({ ...good, snapshots: tail(good.snapshots, 3, 301) }),
  ).toEqual(["snapshots: p95 is 301.0 ms, over 300"]);
  expect(
    timeProblems({ ...good, hostReads: tail(good.hostReads, 3, 501) }),
  ).toEqual(["hostReads: p95 is 501.0 ms, over 500"]);
  expect(
    timeProblems({
      ...good,
      acknowledgements: tail(good.acknowledgements, 3, 1_001),
    }),
  ).toEqual(["acknowledgements: p99 is 1001.0 ms, over 1000"]);
  expect(timeProblems({ ...good, acknowledgements: [] })).toEqual([
    "acknowledgements: 0 samples, and the target needs 100",
  ]);
});

test("a count that is off is a problem in either direction", () => {
  const count = { what: "rows", expected: 2 };
  expect(countProblems([{ ...count, found: 2 }])).toEqual([]);
  expect(countProblems([{ ...count, found: 1 }])).toEqual(["rows: 1, not 2"]);
  expect(countProblems([{ ...count, found: 3 }])).toEqual(["rows: 3, not 2"]);
});

test("a Team run answers for its times, and a small one for its counts alone", () => {
  const spread = { p50: 1, p95: 1 };
  const measured = {
    times: { ...good, snapshots: even(40, 301) },
    counts: [{ what: "rows", expected: 2, found: 2 }],
    costs: {
      sourceDelayMs: spread,
      applyToPageMs: spread,
      sourceCalls: {},
      storageBytes: 0,
      logBytes: 0,
      trimmedReports: 0,
    },
  };
  expect(reportOf(TEAM, measured, {})).toMatchObject({
    ok: false,
    problems: ["snapshots: p95 is 301.0 ms, over 300"],
  });
  expect(reportOf(SMALL, measured, {}).ok).toBe(true);
  const lost = [{ what: "rows", expected: 2, found: 1 }];
  expect(reportOf(SMALL, { ...measured, counts: lost }, {})).toMatchObject({
    ok: false,
    problems: ["rows: 1, not 2"],
  });
});

test("every host of a Team holds its feed while a claim and a report get through", () => {
  const { authentication, execution } = createLanes();
  const at = (path: string) => laneFor("host", path, false);
  const enter = (path: string) => () => {
    for (const pool of [authentication, execution]) pool(at(path));
  };
  for (let host = 0; host < TEAM.hosts; host += 1)
    expect(enter("/v1/feed")).not.toThrow();
  for (const path of ["/v1/work/claim", "/v1/work/result", "/v1/lease/renew"])
    expect(enter(path)).not.toThrow();
});

/** Whether a promise has settled once the queued work has run. */
async function settled(promise: Promise<unknown>) {
  let done = false;
  void promise.then(() => {
    done = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  return done;
}

test("the usage reports wait for every lease's first renewal answer", async () => {
  const renewals = firstRenewals(["a", "b"], 60_000);
  const waiting = renewals.awaited(new AbortController().signal);
  renewals.answered("a");
  renewals.answered("a");
  expect(await settled(waiting)).toBe(false);
  renewals.answered("b");
  expect(await settled(waiting)).toBe(true);
  await waiting;
  expect(
    await settled(firstRenewals([]).awaited(new AbortController().signal)),
  ).toBe(true);
});

test("a renewal that never gets an answer holds the reports only to the bound", async () => {
  const renewals = firstRenewals(["a", "b"], 50);
  renewals.answered("a");
  const began = performance.now();
  await renewals.awaited(new AbortController().signal);
  expect(performance.now() - began).toBeGreaterThanOrEqual(40);
});

test("the end of the run releases the wait at once, also before it began", async () => {
  const renewals = firstRenewals(["a"], 60_000);
  const over = new AbortController();
  const waiting = renewals.awaited(over.signal);
  expect(await settled(waiting)).toBe(false);
  over.abort();
  expect(await settled(waiting)).toBe(true);
  expect(await settled(renewals.awaited(over.signal))).toBe(true);
});

test("a small load records every delivery, claim and usage report once", async () => {
  // The first host renews only after the usage reports would have gone, as on
  // a slow runner: its lease still has one renewal before its run reports.
  const { counts } = await runLoad(SMALL, {
    holdFirstRenewalMs: (SMALL.burstSeconds * 1_000) / 2,
  });
  expect(countProblems(counts)).toEqual([]);
}, 90_000);
