/**
 * How windows turn into warnings: the like-for-like comparison against a
 * mix shift, the streak rules, and a signal that goes missing.
 */
import { describe, expect, it } from "bun:test";
import { isoFromMs } from "../../plugin/shared/time.ts";
import { DEFAULT_PROTOCOL } from "./protocol.ts";
import { hot, Line } from "./scenarios.ts";
import {
  build,
  ids,
  parsed,
  run,
  runRaw,
  states,
  track,
} from "./test-helpers.ts";
import { report } from "./report.ts";

/** Rates in ten per window; `null` drops the conflicts' collection for the window. */
function conflicting(rates: (number | null)[]): Line {
  const line = new Line(2 + rates.length);
  line.fill(0, 10, hot(1, "rebase"));
  line.fill(1, 10, hot(1, "rebase"));
  for (const [i, n] of rates.entries())
    line.fill(2 + i, 10, (c, s, j) => {
      if (n === null) delete c.conflicts;
      else hot(n)(c, s, j);
    });
  return line;
}
const conflict = (rates: (number | null)[]) =>
  track(run(conflicting(rates)), "api", "conflict");

describe("workload mix", () => {
  it("reads a shift toward conflict-prone work as mix, not deterioration", () => {
    const r = run(build("mix-shift"));
    const t = track(r, "api", "conflict");
    for (const w of t.windows) {
      // As measured the share rose by twenty points; reweighted to the baseline's mix it did not.
      expect(w.raw?.low).toBeGreaterThanOrEqual(DEFAULT_PROTOCOL.worseMargin);
      expect(w.like?.high).toBeLessThan(DEFAULT_PROTOCOL.recoveryMargin);
      expect(w.state).toBe("clear");
    }
    expect(ids(r)).toEqual([]);
  });

  it("still warns when one workload itself got worse", () => {
    const line = new Line(4);
    for (let w = 0; w < 4; w++) {
      line.fill(w, w < 2 ? 7 : 3, undefined, "api", "docs");
      line.fill(w, w < 2 ? 3 : 7, hot(w < 2 ? 1 : 7, "rebase"));
    }
    expect(states(track(run(line), "api", "conflict"))).toEqual([
      "worse",
      "worse",
    ]);
  });

  it("calls a window incomparable when too little of the baseline mix remains", () => {
    const line = new Line(4);
    for (let w = 0; w < 4; w++) {
      line.fill(w, w < 2 ? 5 : 1, hot(1, "x"), "api", "docs");
      line.fill(w, w < 2 ? 5 : 9, hot(w < 2 ? 1 : 9, "x"));
    }
    // Docs are half the baseline but have a single change a window: only the feature half compares.
    const [w] = track(run(line), "api", "conflict").windows;
    expect(w?.comparable).toBe(0.5);
    expect(w?.state).toBe("worse");
    const sparse = { ...DEFAULT_PROTOCOL, minComparable: 0.6 };
    expect(states(track(run(line), "api", "conflict"))).toEqual([
      "worse",
      "worse",
    ]);
    expect(states(track(run(line, sparse), "api", "conflict"))).toEqual([
      "incomparable",
      "incomparable",
    ]);
  });
});

describe("work the baseline never saw", () => {
  it("does not let a warning recover on a sliver of familiar work", () => {
    const line = new Line(6);
    line.fill(0, 10, hot(1, "x"));
    line.fill(1, 10, hot(1, "x"));
    line.fill(2, 10, hot(5));
    line.fill(3, 10, hot(5));
    for (const w of [4, 5]) {
      line.fill(w, 3);
      line.fill(w, 7, hot(7), "api", "infra");
    }
    const t = track(run(line), "api", "conflict");
    expect(states(t)).toEqual([
      "worse",
      "worse",
      "incomparable",
      "incomparable",
    ]);
    expect(t.windows[2]?.comparable).toBe(0.3);
    expect(t.status).toBe("warning");
  });
});

describe("streaks", () => {
  it("warns after two worse windows, and not for a spike", () => {
    expect(conflict([5, 5]).status).toBe("warning");
    expect(conflict([5, 1, 1]).status).toBe("none");
    expect(conflict([5, 1, 5]).status).toBe("none");
  });

  it("keeps a worse streak across a window whose signal is missing", () => {
    const t = conflict([5, null, 5]);
    expect(t.windows.map((w) => w.state)).toEqual([
      "worse",
      "unavailable",
      "worse",
    ]);
    expect(t.status).toBe("warning");
  });

  it("never recovers on missing data, and does on clear windows held apart by it", () => {
    expect(conflict([5, 5, null, null, null]).status).toBe("warning");
    expect(conflict([5, 5, 1, null, 1]).status).toBe("recovered");
    expect(conflict([5, 5, 1, 1]).status).toBe("recovered");
    expect(conflict([5, 5, 1, 3, 1]).status).toBe("warning");
  });

  it("warns again after a recovery, and counts the return", () => {
    const t = conflict([5, 5, 1, 1, 5, 5]);
    expect(t.status).toBe("warning");
    expect(t.first).toBe(t.windows[0]?.from);
    expect(t.returns).toBe(1);
    expect(conflict([5, 5, 1, 1]).returns).toBe(0);
  });
});

describe("availability", () => {
  it("withholds a window below the coverage floor but not above it", () => {
    const rates = (collected: number) => {
      const line = conflicting([5, 5]);
      for (const c of line.changes
        .filter((x) => String(x.id).match(/-w3-/))
        .slice(collected))
        delete c.conflicts;
      return track(run(line), "api", "conflict");
    };
    expect(rates(10).windows[1]?.state).toBe("worse");
    expect(rates(9).windows[1]?.state).toBe("worse");
    expect(rates(7).windows[1]?.state).toBe("unavailable");
  });

  it("withholds every window when the baseline was not fully observed", () => {
    const line = conflicting([5, 5, 5]);
    const e = line.evidence();
    const gapFrom = isoFromMs(line.weekStart(0) + 24 * 3_600_000);
    const gapTo = isoFromMs(line.weekStart(0) + 48 * 3_600_000);
    e.observed = [
      { from: isoFromMs(line.observedFrom), to: gapFrom },
      { from: gapTo, to: isoFromMs(line.cut) },
    ];
    const t = track(runRaw(e), "api", "conflict");
    expect(states(t)).toEqual(["unavailable", "unavailable", "unavailable"]);
    expect(t.baseline.why).toContain("not fully observed");
    expect(t.status).toBe("none");
  });

  it("starts at the first whole window and counts the changes it leaves out", () => {
    const line = conflicting([5, 5, 5]);
    // The collector began three days into what would be an earlier, partial window.
    line.observedFrom -= 3 * 24 * 3_600_000;
    line.fill(-1, 1, (c) => {
      c.id = "early";
    });
    const r = run(line);
    expect(r.analysis.ctx.leftOut).toBe(1);
    expect(r.analysis.ctx.baseline).toHaveLength(2);
    const t = track(r, "api", "conflict");
    expect(states(t)).toEqual(["worse", "worse", "worse"]);
    expect(t.baseline.why).toBeNull();
    expect(t.baseline.tally.den).toBe(20);
    expect(
      report(parsed(line), DEFAULT_PROTOCOL, r, {
        kind: "observation",
        label: "x",
      }),
    ).toContain(
      "1 change started before the first whole window and is left out of the measures.",
    );
  });

  it("withholds a window the collector did not cover", () => {
    const line = conflicting([5, 5, 5]);
    const e = line.evidence();
    const gapFrom = isoFromMs(line.weekStart(3) + 24 * 3_600_000);
    const gapTo = isoFromMs(line.weekStart(3) + 48 * 3_600_000);
    e.observed = [
      { from: isoFromMs(line.observedFrom), to: gapFrom },
      { from: gapTo, to: isoFromMs(line.cut) },
    ];
    expect(states(track(runRaw(e), "api", "conflict"))).toEqual([
      "worse",
      "unavailable",
      "worse",
    ]);
  });

  it("calls a window with too few changes sparse, never worse", () => {
    const line = new Line(4);
    line.fill(0, 10, hot(1, "x"));
    line.fill(1, 10, hot(1, "x"));
    line.fill(2, 7, hot(7));
    line.fill(3, 8, hot(8));
    expect(states(track(run(line), "api", "conflict"))).toEqual([
      "sparse",
      "worse",
    ]);
  });
});
