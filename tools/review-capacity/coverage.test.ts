/**
 * What the rows can speak for: a silence longer than the gap, rows from a
 * release that did not log needs, and failure notices each leave a stretch
 * unknown, with its reason; a park's receipt-timed row is no heartbeat; a
 * window wholly inside the ticks is complete.
 */
import { describe, expect, it } from "bun:test";
import { coverage, NEED_ROWS_SINCE, windowCoverage } from "./coverage.ts";
import {
  DAY,
  ended,
  event,
  HOUR,
  heartbeat,
  MINUTE,
  REPO,
  rowsOf,
  T0,
} from "./test-rows.ts";

const options = { gapMs: HOUR, needs: true };
const day = { fromMs: T0, toMs: T0 + DAY };

describe("coverage", () => {
  it("observes a window the tick wrote rows through", () => {
    const cov = coverage(
      rowsOf(heartbeat(T0 - HOUR, T0 + DAY + HOUR)),
      options,
    );
    const w = windowCoverage(cov, day, new Set([REPO]));
    expect(w.status).toBe("complete");
    expect(w.share).toBe(1);
    expect(w.gaps).toEqual([]);
  });

  it("leaves a silence longer than the gap unknown, and none of the window before the first row", () => {
    const rows = rowsOf(
      heartbeat(T0 + HOUR, T0 + 6 * HOUR),
      heartbeat(T0 + 9 * HOUR, T0 + DAY + HOUR),
    );
    const w = windowCoverage(coverage(rows, options), day, null);
    expect(w.status).toBe("partial");
    expect(w.gaps.map((g) => [g.toMs - g.fromMs, g.reason])).toEqual([
      [HOUR, "no rows"],
      [3 * HOUR + 10 * MINUTE, "no rows"],
    ]);
  });

  it("leaves rows from before need rows began unknown when needs count, and observed when they do not", () => {
    const rows = rowsOf(
      heartbeat(T0 - HOUR, T0 + 12 * HOUR, null),
      heartbeat(T0 + 12 * HOUR, T0 + DAY + HOUR),
    );
    const cov = coverage(rows, options);
    expect(cov.needHistoryMs).toBe(T0 + 12 * HOUR);
    const w = windowCoverage(cov, day, null);
    expect(w.gaps[0]?.reason).toBe("need rows not written");
    expect(w.share).toBeCloseTo(0.5, 2);
    expect(
      windowCoverage(coverage(rows, { ...options, needs: false }), day, null)
        .status,
    ).toBe("complete");
    expect(NEED_ROWS_SINCE).toBe("0.314.0");
  });

  it("does not take a park's receipt-timed row for the tick", () => {
    const rows = rowsOf(
      heartbeat(T0 - HOUR, T0 + HOUR),
      event({ at: T0 + 5 * HOUR, event: "park-answered" }),
      heartbeat(T0 + 10 * HOUR, T0 + DAY + HOUR),
    );
    const w = windowCoverage(coverage(rows, options), day, null);
    expect(w.gaps).toHaveLength(1);
    expect(w.gaps[0]?.toMs).toBe(T0 + 10 * HOUR);
  });

  it("marks a repository's reads failing until its next row, and the tick's until the next need row", () => {
    const other = "example/site";
    const rows = rowsOf(
      heartbeat(T0 - HOUR, T0 + DAY + HOUR),
      event({
        at: T0 + 2 * HOUR + MINUTE,
        event: "repository-failing",
        repo: other,
      }),
      event({ at: T0 + 5 * HOUR, event: "nudge", repo: other }),
      event({ at: T0 + 8 * HOUR + MINUTE, event: "ticks-failing" }),
      event({
        at: T0 + 9 * HOUR,
        event: "need-opened",
        stage: "line",
        target: "#1",
      }),
    );
    const cov = coverage(rows, options);
    const site = windowCoverage(cov, day, new Set([other]));
    expect(site.gaps.map((g) => [g.fromMs, g.toMs, g.reason])).toEqual([
      [T0 + 2 * HOUR + MINUTE, T0 + 5 * HOUR, "repository failing"],
      [T0 + 8 * HOUR + MINUTE, T0 + 9 * HOUR, "ticks failing"],
    ]);
    const app = windowCoverage(cov, day, new Set([REPO]));
    expect(app.gaps.map((g) => g.reason)).toEqual(["ticks failing"]);
  });

  it("ends a repository's failing reads only at the tick's own row that shows a read working, not another notice, an ended row, a heartbeat or a defect", () => {
    const other = "example/site";
    const rows = rowsOf(
      heartbeat(T0 - HOUR, T0 + DAY + HOUR),
      event({
        at: T0 + 2 * HOUR,
        event: "repository-failing",
        repo: other,
      }),
      event({
        at: T0 + 3 * HOUR,
        event: "repository-failing",
        repo: other,
      }),
      ended({
        launch: T0 + 4 * HOUR,
        minutes: 10,
        stage: "pickup",
        target: "#1",
        repo: other,
      }),
      event({
        at: T0 + 4 * HOUR + MINUTE,
        event: "notices_read",
        repo: other,
      }),
      event({ at: T0 + 4 * HOUR + 2 * MINUTE, event: "defect", repo: other }),
      event({ at: T0 + 5 * HOUR, event: "nudge", repo: other }),
    );
    const site = windowCoverage(coverage(rows, options), day, new Set([other]));
    expect(site.gaps.map((g) => [g.fromMs, g.toMs, g.reason])).toEqual([
      [T0 + 2 * HOUR, T0 + 5 * HOUR, "repository failing"],
    ]);
  });

  it("calls a window with no rows unknown, never empty", () => {
    const w = windowCoverage(
      coverage(rowsOf(heartbeat(T0 + 2 * DAY, T0 + 3 * DAY)), options),
      day,
      null,
    );
    expect(w.status).toBe("unknown");
    expect(w.share).toBe(0);
  });
});
