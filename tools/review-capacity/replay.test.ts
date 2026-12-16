/**
 * The replay: a new pickup waits only where even the observed queue holds,
 * starts only where even the upper bound is clear (and only when that bound
 * is one), and is unknown anywhere else; a person's release lets it start;
 * how long it would have waited runs to where the hold lifts; and every
 * other kind of start is never judged, only counted while the rule held.
 */
import { describe, expect, it } from "bun:test";
import type { Decision } from "./decisions.ts";
import { replay, summary, verdictSpans } from "./replay.ts";
import type { Rule, Span } from "./rule.ts";
import { HOUR, REPO, T0 } from "./test-rows.ts";
import type { Segment } from "./timeline.ts";

const rule: Rule = { holdDepth: 2, holdAgeMs: 0, resumeDepth: 1 };
const window = { fromMs: T0, toMs: T0 + 10 * HOUR };
const at = (hours: number) => T0 + hours * HOUR;

function spans(parts: [number, number, Span["state"]][]): Span[] {
  return parts.map(([from, to, state]) => ({
    fromMs: at(from),
    toMs: at(to),
    state,
  }));
}

function segment(
  from: number,
  to: number,
  depth: number,
  observed = true,
): Segment {
  return {
    fromMs: at(from),
    toMs: at(to),
    depth,
    oldestMs: depth === 0 ? null : at(from),
    observed,
  };
}

const pickup = (hours: number, target: string): Decision => ({
  kind: "new pickup",
  ms: at(hours),
  repo: REPO,
  target,
});
const drive = (hours: number): Decision => ({
  kind: "drive",
  ms: at(hours),
  repo: REPO,
  target: "PR #1",
});

describe("verdictSpans", () => {
  it("waits where the observed queue holds, starts where the upper bound is clear, and is unknown between", () => {
    const low = spans([
      [0, 2, "clear"],
      [2, 5, "hold"],
      [5, 10, "clear"],
    ]);
    const high = spans([
      [0, 1, "clear"],
      [1, 7, "hold"],
      [7, 10, "clear"],
    ]);
    const v = verdictSpans(low, high, window, true);
    expect(v.map((s) => [(s.fromMs - T0) / HOUR, s.verdict])).toEqual([
      [0, "start"],
      [1, "unknown"],
      [2, "wait"],
      [5, "unknown"],
      [7, "start"],
    ]);
  });

  it("never says start when the upper series is no bound", () => {
    const clear = spans([[0, 10, "clear"]]);
    expect(
      verdictSpans(clear, clear, window, false).map((s) => s.verdict),
    ).toEqual(["unknown"]);
  });
});

describe("replay", () => {
  const observed = [
    segment(0, 2, 0),
    segment(2, 4, 3),
    segment(4, 6, 0, false),
    segment(6, 10, 1),
  ];
  const upper = [
    segment(0, 2, 0),
    segment(2, 4, 3),
    segment(4, 6, 0, false),
    segment(6, 10, 1),
  ];
  const decisions = [
    pickup(1, "#1"),
    pickup(3, "#2"),
    drive(3),
    pickup(5, "#3"),
    pickup(7, "#4"),
    pickup(8, "#5"),
  ];

  it("judges each new pickup, and only new pickups", () => {
    const result = replay({
      rule,
      observed,
      upper,
      upperBounds: true,
      decisions,
      releases: [],
      window,
    });
    expect(result.judged.map((j) => [j.pickup.target, j.verdict])).toEqual([
      ["#1", "start"],
      ["#2", "wait"],
      ["#3", "unknown"],
      ["#4", "start"],
      ["#5", "start"],
    ]);
    expect(result.judged.every((j) => j.pickup.kind === "new pickup")).toBe(
      true,
    );
    expect(result.preservedWhileHeld.drive).toBe(1);
  });

  it("times a held pickup's wait to where the hold lifts, and leaves the most open when it lifts into the unknown", () => {
    const result = replay({
      rule,
      observed,
      upper,
      upperBounds: true,
      decisions,
      releases: [],
      window,
    });
    const held = result.judged.find((j) => j.verdict === "wait");
    expect(held?.waitLeastMs).toBe(HOUR);
    expect(held?.waitMostMs).toBe(3 * HOUR);
  });

  it("lets a pickup start in a stretch a person released", () => {
    const releases = [{ fromMs: at(2.5), toMs: at(3.5) }];
    const result = replay({
      rule,
      observed,
      upper,
      upperBounds: true,
      decisions,
      releases,
      window,
    });
    expect(result.judged.find((j) => j.pickup.target === "#2")?.verdict).toBe(
      "released",
    );
  });

  it("lifts a hold when a person's release starts, and cuts the hold time at the release", () => {
    const held = [segment(0, 2, 0), segment(2, 5, 3), segment(5, 10, 0)];
    const result = replay({
      rule,
      observed: held,
      upper: held,
      upperBounds: true,
      decisions: [pickup(2, "#a"), pickup(3, "#b"), drive(3.25)],
      releases: [{ fromMs: at(2.5), toMs: at(3.5) }],
      window,
    });
    const a = result.judged.find((j) => j.pickup.target === "#a");
    expect(a).toMatchObject({
      verdict: "wait",
      waitLeastMs: 0.5 * HOUR,
      waitMostMs: 0.5 * HOUR,
    });
    expect(result.judged.find((j) => j.pickup.target === "#b")?.verdict).toBe(
      "released",
    );
    expect(result.preservedWhileHeld.drive).toBe(0);
    expect(summary(rule, [result]).holdMs).toBe(2 * HOUR);
  });

  it("reads a person's releases in any order, overlapping or not", () => {
    const releases = [
      { fromMs: at(7.5), toMs: at(8.5) },
      { fromMs: at(2.5), toMs: at(3.2) },
      { fromMs: at(2.8), toMs: at(3.5) },
    ];
    const result = replay({
      rule,
      observed,
      upper,
      upperBounds: true,
      decisions,
      releases,
      window,
    });
    const released = result.judged
      .filter((j) => j.verdict === "released")
      .map((j) => j.pickup.target);
    expect(released).toEqual(["#2", "#5"]);
  });

  it("adds replays into one summary", () => {
    const result = replay({
      rule,
      observed,
      upper,
      upperBounds: true,
      decisions,
      releases: [],
      window,
    });
    const s = summary(rule, [result, result]);
    expect([s.pickups, s.wait, s.start, s.unknown, s.holds]).toEqual([
      10, 2, 6, 2, 2,
    ]);
    expect(s.holdMs).toBe(4 * HOUR);
    expect(s.waitedLeastMs).toBe(2 * HOUR);
  });
});
