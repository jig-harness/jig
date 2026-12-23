/**
 * Demonstrating the handoff from shaping through follow-up to an
 * independent outcome check on synthetic handoff records: an improved goal
 * is retained, a passing deployment with a worse outcome is regressed and
 * nothing is reverted automatically, a missing or changed denominator
 * prevents a verdict, a repeat observation reopens its finding without a
 * fix, and a historical replay settles no live obligation.
 */
import { describe, expect, it } from "bun:test";
import { renderStudy } from "./report.ts";
import { SCENARIOS, scenario } from "./scenarios.ts";
import { studyOf } from "./study.ts";

function study(name: string) {
  const s = scenario(name);
  return studyOf(s.handoff, s.nowMs, { scenario: s.name });
}

describe("outcome check study demonstrations", () => {
  it("carries an improved goal through one outcome record to a retained result", () => {
    const report = study("improved");
    expect(report.owed).toBe(true);
    expect(report.link?.key).toBe("example/app#pr#42");
    expect(report.link?.created).toBe(true);
    expect(report.link?.replayCreated).toBe(false);
    expect(report.link?.records).toBe(1);
    expect(report.verdict?.status).toBe("improved");
    expect(report.review?.independence).toBe("unverified");
    expect(report.review?.recommendation).toBe("retain");
    expect(report.automaticReversal).toBe(false);
    const rendered = renderStudy(report);
    expect(rendered).toContain("independence unverified");
    expect(rendered).not.toContain("independent reviewer");
  });

  it("shows a passing deployment with a worse outcome and no automatic reversal", () => {
    const report = study("worse");
    expect(report.delivery?.passed).toBe(true);
    expect(report.verdict?.status).toBe("regressed");
    expect(report.review?.recommendation).toBe("revert");
    expect(report.automaticReversal).toBe(false);
  });

  it("prevents a verdict for a missing or changed completed-work denominator", () => {
    const missing = study("inconclusive");
    expect(missing.verdict?.status).toBe("inconclusive");
    expect(missing.verdict?.reason).toContain(
      "follow-up window has no completed-work denominator",
    );
    const changed = study("changed-denominator");
    expect(changed.verdict?.status).toBe("inconclusive");
    expect(changed.verdict?.reason).toContain(
      "completed-work denominator changed",
    );
  });

  it("prevents a verdict when the conflict share is not comparable", () => {
    const report = study("skewed");
    expect(report.verdict?.status).toBe("inconclusive");
    expect(report.verdict?.reason).toContain(
      "conflict share changed between windows",
    );
  });
});

describe("outcome check study recurrence and waiting", () => {
  it("reopens a finding on a repeat observation without triggering its own fix", () => {
    const report = study("reopen");
    expect(report.reopening).toEqual({ reopened: ["f-1"], fixesTriggered: 0 });
    expect(report.review?.recommendation).toBe("retain");
  });

  it("does not let a historical replay settle a live obligation", () => {
    const report = study("replay");
    expect(report.verdict?.status).toBe("pending");
    expect(report.verdict?.reason).toContain("historical replay");
    expect(report.verdict?.historicalReplayed).toBe(1);
  });

  it("distinguishes pending, overdue and no outcome check owed", () => {
    expect(study("pending").verdict?.status).toBe("pending");
    expect(study("overdue").verdict?.status).toBe("overdue");
    const none = study("no-check");
    expect(none.owed).toBe(false);
    expect(none.reason).toBe(
      "internal refactor with no observable product effect",
    );
    expect(none.verdict).toBeNull();
    expect(none.link).toBeNull();
  });

  it("lists every demonstration and refuses an unknown one", () => {
    expect(SCENARIOS.map((s) => s.name)).toEqual([
      "improved",
      "worse",
      "inconclusive",
      "changed-denominator",
      "skewed",
      "reopen",
      "replay",
      "pending",
      "overdue",
      "no-check",
    ]);
    expect(() => scenario("missing")).toThrow("unknown scenario: missing");
  });
});
