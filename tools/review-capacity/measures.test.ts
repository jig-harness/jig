/**
 * One queue's figures over a window: a wait open at the start counts from
 * the start and one open at the end to the end, neither is dropped; depth
 * counts each piece of work once; the oldest open wait says when it may be
 * older; clearances are counted by who cleared them; lost readiness is
 * counted by cause; and waits the rows do not show stay out of the
 * observed figures.
 */
import { describe, expect, it } from "bun:test";
import type { WindowCoverage } from "./coverage.ts";
import type { Episode } from "./episodes.ts";
import { queueMeasures } from "./measures.ts";
import { DAY, HOUR, REPO, T0 } from "./test-rows.ts";
import { depthSteps } from "./timeline.ts";

const window = { fromMs: T0, toMs: T0 + DAY };
const full: WindowCoverage = {
  observedMs: DAY,
  totalMs: DAY,
  share: 1,
  status: "complete",
  gaps: [],
};

function wait(
  target: string,
  open: number,
  close: number | null,
  extra: Partial<Episode> = {},
): Episode {
  return {
    source: "need",
    repo: REPO,
    target,
    cause: "parked",
    family: "review",
    openMs: T0 + open * HOUR,
    closeMs: close === null ? null : T0 + close * HOUR,
    closedBy: close === null ? null : "person",
    earliestOpenMs: T0 + open * HOUR,
    closeBounded: false,
    reopens: 0,
    ...extra,
  };
}

function measure(counted: Episode[], operations: Episode[] = []) {
  const series = { fromMs: T0 - DAY, toMs: window.toMs };
  return queueMeasures({
    queue: REPO,
    counted,
    operations,
    steps: {
      observed: depthSteps(counted, "observed", series),
      upper: depthSteps(counted, "upper", series),
    },
    coverage: full,
    window,
  });
}

describe("queueMeasures", () => {
  it("counts waits at both edges without dropping open work", () => {
    const m = measure([
      wait("#1", -10, 4),
      wait("#2", 2, 6),
      wait("#3", 20, null),
    ]);
    expect(m.alreadyWaiting).toBe(1);
    expect(m.unfinished).toBe(1);
    expect(m.waitMs).toBe((4 + 4 + 4) * HOUR);
    expect([m.arrivals, m.clearances]).toEqual([2, 2]);
    expect(m.recentArrivals).toBe(2);
    expect(m.ended).toMatchObject({
      count: 2,
      medianMs: 4 * HOUR,
      p90Ms: 14 * HOUR,
    });
    expect(m.observed).toMatchObject({ atStart: 1, atEnd: 1, peak: 2 });
  });

  it("counts a piece of work with two waits once in the depth", () => {
    const m = measure([
      wait("#1", 1, 5),
      wait("#1", 2, 6, { cause: "needs-person" }),
    ]);
    expect(m.observed.peak).toBe(1);
    expect(m.byCause.map((r) => r.cause).sort()).toEqual([
      "needs-person",
      "parked",
    ]);
  });

  it("says the oldest open wait may be older when its start is bounded", () => {
    const m = measure([
      wait("#1", -30, null, { earliestOpenMs: null }),
      wait("#2", 3, null),
    ]);
    expect(m.oldestAtEnd).toMatchObject({
      work: `${REPO} #1`,
      ageMs: 54 * HOUR,
      mayBeOlder: true,
    });
    expect(m.startsBounded).toBe(1);
  });

  it("counts clearances by who cleared them and lost readiness by cause", () => {
    const ready = (close: number, extra: Partial<Episode>) =>
      wait("PR #9", 1, close, {
        source: "ready",
        cause: "lane unrecorded",
        ...extra,
      });
    const m = measure([
      wait("#1", 1, 2),
      ready(3, {
        closedBy: "lost readiness",
        lostCause: "conflict",
        redriveMs: HOUR,
        closeBounded: true,
      }),
      ready(5, { closedBy: "merged", openMs: T0 + 4 * HOUR }),
    ]);
    expect(m.clearedBy).toEqual({ person: 1, "lost readiness": 1, merged: 1 });
    expect(
      m.byCause.find((r) => r.cause === "lane unrecorded")?.clearedBy,
    ).toEqual({ "lost readiness": 1, merged: 1 });
    expect(m.lost).toEqual([
      { cause: "conflict", count: 1, readyMs: 2 * HOUR, redriveMs: HOUR },
    ]);
    expect(m.endsBounded).toBe(1);
  });

  it("leaves an unobserved stretch out of the mean and peak, never counting it as empty", () => {
    const counted = [wait("#1", 0, 2), wait("#2", 12, 16)];
    const series = { fromMs: T0, toMs: T0 + DAY };
    const m = queueMeasures({
      queue: REPO,
      counted,
      operations: [],
      steps: {
        observed: depthSteps(counted, "observed", series),
        upper: depthSteps(counted, "upper", series),
      },
      coverage: {
        ...full,
        observedMs: DAY / 2,
        totalMs: DAY,
        share: 0.5,
        status: "partial",
        gaps: [
          {
            fromMs: T0 + 6 * HOUR,
            toMs: T0 + 18 * HOUR,
            reason: "no rows",
            repo: null,
          },
        ],
      },
      window,
    });
    expect(m.observed.mean).toBeCloseTo(2 / 12, 6);
    expect(m.observed.peak).toBe(1);
  });

  it("keeps waits the rows do not show out of the observed figures, and in the upper bound", () => {
    const m = measure([
      wait("PR #4", 5, null, { source: "ready", endUnseen: true }),
      wait("PR #5", 8, 8, {
        source: "ready",
        unseen: true,
        earliestOpenMs: null,
        closedBy: "merged",
      }),
    ]);
    expect(m.waitMs).toBe(0);
    expect(m.observed).toMatchObject({ atStart: 0, atEnd: 0, peak: 0 });
    expect(m.upper.atStart).toBe(1);
    expect(m.upper.atEnd).toBe(1);
    expect(m.unseenMerges).toBe(1);
    expect(m.endsUnseen).toEqual({ count: 1, oldestMs: 19 * HOUR });
  });

  it("counts arrivals over the window and its last week", () => {
    const fortnight = { fromMs: T0, toMs: T0 + 14 * DAY };
    const series = { fromMs: T0, toMs: T0 + 14 * DAY };
    const counted = [wait("#1", 24, 30), wait("#2", 24 * 10, 24 * 11)];
    const m = queueMeasures({
      queue: REPO,
      counted,
      operations: [],
      steps: {
        observed: depthSteps(counted, "observed", series),
        upper: depthSteps(counted, "upper", series),
      },
      coverage: {
        ...full,
        observedMs: 14 * DAY,
        totalMs: 14 * DAY,
      },
      window: fortnight,
    });
    expect(m.arrivals).toBe(2);
    expect(m.recentArrivals).toBe(1);
  });

  it("reports operations needs beside the queue, never in it", () => {
    const m = measure(
      [],
      [wait("the host", 1, 3, { cause: "low-quota", family: "operations" })],
    );
    expect(m.operations.map((r) => [r.cause, r.waits])).toEqual([
      ["low-quota", 1],
    ]);
    expect(m.waitMs).toBe(0);
  });
});
