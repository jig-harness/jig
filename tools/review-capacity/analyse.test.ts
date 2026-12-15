/**
 * The study end to end on the three demonstrations and on partial logs: a
 * growing queue holds new pickups while drives, a conflict repair,
 * follow-ups and a delegated merge carry on; a transient burst is ignored
 * by an age limit and held by a depth-only rule; a recovering queue resumes
 * once it drains, after a person's release; a stretch the rows do not cover
 * and a log that begins after need rows did never read as a clear queue;
 * and a baseline window is compared or withheld.
 */
import { describe, expect, it } from "bun:test";
import { analyse, type StudyOptions } from "./analyse.ts";
import type { Rule } from "./rule.ts";
import { readRows } from "./rows.ts";
import { type ScenarioName, scenario } from "./scenarios.ts";
import {
  DAY,
  ended,
  HOUR,
  heartbeat,
  MINUTE,
  need,
  rowsOf,
  T0,
} from "./test-rows.ts";

const RULE: Rule = { holdDepth: 4, holdAgeMs: 24 * HOUR, resumeDepth: 2 };

function options(
  window: StudyOptions["window"],
  extra: Partial<StudyOptions> = {},
): StudyOptions {
  return {
    window,
    baselineFromMs: null,
    repos: null,
    pool: false,
    scope: "review",
    rule: RULE,
    sweep: [],
    gapMs: HOUR,
    reopenMs: 30 * MINUTE,
    coverageFloor: 0.9,
    unseenWaitMs: null,
    releases: [],
    ...extra,
  };
}

function demo(name: ScenarioName, extra: Partial<StudyOptions> = {}) {
  const built = scenario(name);
  const rows = readRows([built.text]);
  expect(rows.unreadable).toBe(0);
  return analyse(
    { rows: rows.rows, facts: [] },
    options(built.window, { releases: built.releases, ...extra }),
  );
}

const verdicts = (study: ReturnType<typeof analyse>) =>
  study.queues.flatMap((q) => q.replay.judged.map((j) => j.verdict));

describe("demonstrations", () => {
  it("holds new pickups once a growing queue is deep and old, while the work it must not hold carries on", () => {
    const study = demo("growing");
    const judged = study.queues.flatMap((q) => q.replay.judged);
    const firstHeld = judged.find((j) => j.verdict === "wait");
    expect(firstHeld?.pickup.ms).toBeGreaterThan(
      scenario("growing").window.fromMs + DAY,
    );
    expect(firstHeld?.pickup.ms).toBeLessThan(
      scenario("growing").window.fromMs + 2 * DAY,
    );
    expect(
      judged
        .filter((j) => j.pickup.ms > (firstHeld?.pickup.ms ?? 0))
        .every((j) => j.verdict === "wait"),
    ).toBe(true);
    const preserved = study.queues[0]?.replay.preservedWhileHeld;
    expect(preserved).toMatchObject({ "conflict repair": 1, merge: 1 });
    expect(
      (preserved?.drive ?? 0) + (preserved?.["follow-up"] ?? 0),
    ).toBeGreaterThan(0);
    expect(study.total.measures.observed.atEnd).toBeGreaterThan(
      study.total.measures.observed.atStart,
    );
    expect(study.total.measures.lost.map((r) => r.cause)).toEqual(["conflict"]);
    expect(study.total.work.delegatedMerges).toBe(1);
  });

  it("lets an age limit ignore a transient burst that a depth-only rule holds", () => {
    expect(verdicts(demo("burst")).every((v) => v === "start")).toBe(true);
    const depthOnly = verdicts(
      demo("burst", { rule: { ...RULE, holdAgeMs: 0 } }),
    );
    expect(depthOnly.filter((v) => v === "wait")).toHaveLength(2);
    expect(depthOnly.filter((v) => v === "unknown")).toHaveLength(0);
  });

  it("resumes a recovering queue once it drains, and lets a person's release through first", () => {
    const study = demo("recovery");
    const base = scenario("recovery").window.fromMs;
    const at = (hours: number) =>
      study.queues[0]?.replay.judged.find(
        (j) => j.pickup.ms === base + hours * HOUR,
      );
    expect([1, 3, 5].map((h) => at(h)?.verdict)).toEqual([
      "released",
      "released",
      "released",
    ]);
    expect([7, 9].map((h) => [at(h)?.verdict, at(h)?.waitLeastMs])).toEqual([
      ["wait", 3 * HOUR],
      ["wait", HOUR],
    ]);
    expect(at(11)?.verdict).toBe("start");
    expect(study.total.measures.alreadyWaiting).toBe(7);
    expect(study.startKnown).toBe(true);
  });
});

describe("partial logs", () => {
  const window = { fromMs: T0, toMs: T0 + DAY };
  const pickups = [1, 7, 13, 19].map((h, i) =>
    ended({
      launch: T0 + h * HOUR,
      minutes: 30,
      stage: "pickup",
      target: `#${i + 1}`,
    }),
  );

  it("never reads a stretch the rows do not cover as a clear queue", () => {
    const rows = rowsOf(
      heartbeat(T0 - 2 * DAY, T0 - DAY, null),
      heartbeat(T0 - DAY, T0 + 5 * HOUR),
      heartbeat(T0 + 9 * HOUR, T0 + DAY + HOUR),
      pickups,
    );
    const study = analyse({ rows, facts: [] }, options(window));
    expect(verdicts(study)).toEqual(["start", "unknown", "start", "start"]);
    expect(study.total.measures.coverage.status).toBe("partial");
  });

  it("judges no pickup clear when the log begins after need rows began", () => {
    const rows = rowsOf(
      heartbeat(T0 - DAY, T0 + DAY + HOUR),
      need("#9", "parked", T0 + HOUR, T0 + 2 * HOUR),
      pickups,
    );
    const study = analyse({ rows, facts: [] }, options(window));
    expect(study.startKnown).toBe(false);
    expect(verdicts(study).includes("start")).toBe(false);
  });

  it("judges no pickup clear on the ready queue alone, since no row marks a pull request already ready when the rows begin", () => {
    const rows = rowsOf(
      heartbeat(T0 - 2 * DAY, T0 - DAY, null),
      heartbeat(T0 - DAY, T0 + DAY + HOUR),
      pickups,
    );
    const study = analyse(
      { rows, facts: [] },
      options(window, { scope: "ready" }),
    );
    expect(study.startKnown).toBe(false);
    expect(verdicts(study).includes("start")).toBe(false);
  });

  it("compares a baseline window of the same length, and withholds a conclusion below the coverage floor", () => {
    const merged = (day: number) => [
      ended({
        launch: T0 + day * DAY + HOUR,
        minutes: 30,
        stage: "rearm",
        target: `PR #${day + 10}`,
      }),
      ended({
        launch: T0 + day * DAY + 3 * HOUR,
        minutes: 10,
        stage: "followup",
        target: `PR #${day + 10}`,
      }),
    ];
    const rows = rowsOf(
      heartbeat(T0 - 3 * DAY, T0 - 2 * DAY, null),
      heartbeat(T0 - 2 * DAY, T0 + DAY + HOUR),
      need("#9", "parked", T0 + 6 * HOUR, T0 + 18 * HOUR),
      merged(-1),
      merged(0),
    );
    const compared = analyse(
      { rows, facts: [] },
      options(window, { baselineFromMs: T0 - DAY }),
    ).comparison;
    expect(compared?.withheld).toBeNull();
    const row = (label: string) =>
      compared?.rows.find((r) => r.label === label);
    expect(row("merged pull requests")).toMatchObject({
      window: 1,
      baseline: 1,
    });
    // Each day's pull request waits 1.5 h between its drive and its
    // follow-up; the window adds the need's 12 h.
    expect(
      row("review queue depth, time-weighted mean (observed)"),
    ).toMatchObject({ window: (12 + 1.5) / 24, baseline: 1.5 / 24 });
    const unseen = analyse(
      { rows, facts: [] },
      options(window, { baselineFromMs: T0 - 3 * DAY }),
    ).comparison;
    expect(unseen?.withheld).toContain("below the floor");
    // That baseline predates need rows: its queue is unknown, not empty.
    expect(
      unseen?.rows.find(
        (r) => r.label === "review queue depth, time-weighted mean (observed)",
      ),
    ).toMatchObject({ window: (12 + 1.5) / 24, baseline: null });
  });
});
