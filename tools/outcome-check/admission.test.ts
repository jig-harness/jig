/**
 * Comparable windows for an outcome check: the overlap-aware admission
 * measures (conflict share, validation waits and completed work) line up,
 * while an overlapping window, a missing or changed completed-work
 * denominator, or a shifted workload prevents a verdict.
 */
import { describe, expect, it } from "bun:test";
import {
  type Admission,
  CONFLICT_SHARE_TOLERANCE,
  checkAdmission,
  type Window,
} from "./admission.ts";

const baselineWindow: Window = { fromMs: 0, toMs: 100 };
const comparisonWindow: Window = { fromMs: 200, toMs: 300 };

function admission(overrides: Partial<Admission> = {}): Admission {
  return {
    baseline: {
      conflictShare: 0.1,
      validationWaitMinutes: 20,
      completedWork: 40,
      denominator: "merged pull requests",
    },
    followUp: {
      conflictShare: 0.11,
      validationWaitMinutes: 21,
      completedWork: 42,
      denominator: "merged pull requests",
    },
    ...overrides,
  };
}

describe("checkAdmission", () => {
  it("accepts comparable windows with the same denominator and close workload", () => {
    expect(
      checkAdmission(baselineWindow, comparisonWindow, admission()),
    ).toEqual({ comparable: true, problems: [] });
  });

  it("prevents a verdict when a completed-work denominator is missing", () => {
    const check = checkAdmission(
      baselineWindow,
      comparisonWindow,
      admission({
        followUp: { ...admission().followUp, completedWork: 0 },
      }),
    );
    expect(check.comparable).toBe(false);
    expect(check.problems).toContain(
      "the follow-up window has no completed-work denominator",
    );
  });

  it("prevents a verdict when the completed-work denominator changed", () => {
    const check = checkAdmission(
      baselineWindow,
      comparisonWindow,
      admission({
        followUp: {
          ...admission().followUp,
          denominator: "merged issues",
        },
      }),
    );
    expect(check.problems).toContain(
      "the completed-work denominator changed between windows",
    );
  });

  it("prevents a verdict when either window is missing a measure", () => {
    const check = checkAdmission(
      baselineWindow,
      comparisonWindow,
      admission({
        baseline: { ...admission().baseline, conflictShare: null },
      }),
    );
    expect(check.problems).toContain(
      "the baseline window has no conflict share",
    );
    expect(
      checkAdmission(baselineWindow, comparisonWindow, undefined).problems,
    ).toContain("the admission windows are missing");
  });
});

describe("checkAdmission workload and overlap", () => {
  it("refuses overlapping windows", () => {
    expect(
      checkAdmission({ fromMs: 0, toMs: 250 }, comparisonWindow, admission())
        .problems,
    ).toContain("the baseline and comparison windows overlap");
  });

  it("prevents a verdict when the conflict share or validation waits moved beyond tolerance", () => {
    const share = checkAdmission(
      baselineWindow,
      comparisonWindow,
      admission({
        followUp: {
          ...admission().followUp,
          conflictShare: 0.1 + CONFLICT_SHARE_TOLERANCE + 0.01,
        },
      }),
    );
    expect(share.problems).toContain(
      "the conflict share changed between windows",
    );
    const waits = checkAdmission(
      baselineWindow,
      comparisonWindow,
      admission({
        followUp: { ...admission().followUp, validationWaitMinutes: 27 },
      }),
    );
    expect(waits.problems).toContain(
      "the validation waits changed between windows",
    );
  });

  it("accepts a conflict share and validation waits at the edge of tolerance", () => {
    expect(
      checkAdmission(
        baselineWindow,
        comparisonWindow,
        admission({
          followUp: {
            ...admission().followUp,
            conflictShare: 0.1 + CONFLICT_SHARE_TOLERANCE,
            validationWaitMinutes: 25,
          },
        }),
      ).comparable,
    ).toBe(true);
  });
});

describe("checkAdmission window and measure validity", () => {
  it("prevents a verdict for incomparable window lengths or completed work", () => {
    expect(
      checkAdmission(baselineWindow, { fromMs: 200, toMs: 900 }, admission())
        .problems,
    ).toContain("the window lengths are not comparable");
    expect(
      checkAdmission(
        baselineWindow,
        comparisonWindow,
        admission({
          followUp: { ...admission().followUp, completedWork: 1000 },
        }),
      ).problems,
    ).toContain("the completed work changed between windows");
  });

  it("refuses measures no window can have", () => {
    const impossible = {
      ...admission().followUp,
      conflictShare: 2,
      validationWaitMinutes: -20,
      completedWork: 1.5,
    };
    const { problems } = checkAdmission(
      baselineWindow,
      comparisonWindow,
      admission({ baseline: impossible, followUp: impossible }),
    );
    expect(problems).toContain(
      "the baseline window's conflict share is not from 0 to 1",
    );
    expect(problems).toContain(
      "the follow-up window's validation waits are negative",
    );
    expect(problems).toContain(
      "the follow-up window's completed work is not a count",
    );
  });
});
