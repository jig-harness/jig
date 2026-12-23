import { describe, expect, it } from "bun:test";
import {
  type Analysis,
  type Band,
  type BandRates,
  type OutcomeId,
  analyze,
} from "./analysis.ts";
import { edit } from "./model.ts";
import { DEFAULT_PROTOCOL, type Protocol } from "./protocol.ts";
import { Line, SCENARIOS, added } from "./scenarios.ts";

function run(name: string, protocol: Protocol = DEFAULT_PROTOCOL): Analysis {
  const scenario = SCENARIOS[name];
  expect(scenario).toBeDefined();
  return analyze(
    (scenario as NonNullable<typeof scenario>).build().history(),
    protocol,
  );
}

function band(analysis: Analysis, name: Band, reading = 0): BandRates {
  const found = analysis.readings[reading]?.bands.find((b) => b.band === name);
  expect(found).toBeDefined();
  return found as BandRates;
}

function rate(
  analysis: Analysis,
  outcome: OutcomeId,
  name: Band = "medium",
  reading = 0,
) {
  return band(analysis, name, reading).rates[outcome];
}

describe("outcomes apart", () => {
  it("counts a stated revert and not a candidate repair for it", () => {
    const analysis = run("stated-revert");
    expect(rate(analysis, "stated-revert").over).toBe(1);
    expect(rate(analysis, "candidate-type").over).toBe(0);
    expect(rate(analysis, "any-revision").over).toBe(1);
  });

  it("counts a stated repair apart from a candidate repair", () => {
    const analysis = run("stated-repair");
    expect(rate(analysis, "stated-repair").over).toBe(1);
    expect(rate(analysis, "candidate-type").over).toBe(0);
  });

  it("flags a candidate repair above the declared thresholds", () => {
    const analysis = run("candidate-repair");
    expect(rate(analysis, "candidate-type").over).toBe(1);
    expect(rate(analysis, "candidate-fallback").over).toBe(0);
    const lodged = analysis.readings[0]?.pairs.filter(
      (p) => p.group === "flagged",
    );
    expect(lodged).toHaveLength(1);
    expect(lodged?.[0]?.matched).toBe(10);
  });

  it("leaves an overlap under the thresholds unflagged", () => {
    const analysis = run("overlap-under");
    expect(rate(analysis, "candidate-type").over).toBe(0);
    expect(rate(analysis, "candidate-type", "small").over).toBe(0);
    expect(rate(analysis, "any-revision", "medium").over).toBe(1);
    expect(
      analysis.readings[0]?.pairs.filter((p) => p.group === "loosely-flagged"),
    ).toHaveLength(1);
  });

  it("counts a planned follow-up as expected work, never a repair", () => {
    const analysis = run("planned-follow-up");
    expect(rate(analysis, "planned-follow-up").over).toBe(1);
    expect(rate(analysis, "candidate-type").over).toBe(0);
    expect(rate(analysis, "stated-repair").over).toBe(0);
  });

  it("leaves a mechanical regeneration out of tracing and repairs", () => {
    const analysis = run("mechanical-regeneration");
    expect(rate(analysis, "candidate-type").over).toBe(0);
    expect(rate(analysis, "any-revision").over).toBe(0);
  });

  it("reports a fallback repair apart from a declared commit type", () => {
    const line = new Line();
    added(line, "pr#1", 60, [
      "a1",
      "a2",
      "a3",
      "a4",
      "a5",
      "a6",
      "a7",
      "a8",
      "a9",
      "a10",
      "a11",
      "a12",
    ]);
    const fallback = added(line, "pr#2", 50, ["new1"], {
      subject: "fix: repair from the title only",
      removed: ["a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8"],
    });
    delete fallback.commitType;
    const analysis = analyze(line.history(), DEFAULT_PROTOCOL);
    expect(rate(analysis, "candidate-type").over).toBe(0);
    expect(rate(analysis, "candidate-fallback").over).toBe(1);
  });
});

describe("windows, bounds and coverage", () => {
  it("keeps an open window open, not clean", () => {
    const analysis = run("open-window");
    const r = rate(analysis, "candidate-type");
    expect(r.over).toBe(0);
    expect(r.open).toBe(1);
    expect(r.low).toBe(0);
    expect(r.high).toBe(1);
    expect(r.coverage).toBe(0);
  });

  it("prints the 28-day reading beside the 14-day second reading", () => {
    const line = new Line();
    added(line, "pr#1", 60, [
      "a1",
      "a2",
      "a3",
      "a4",
      "a5",
      "a6",
      "a7",
      "a8",
      "a9",
      "a10",
      "a11",
      "a12",
    ]);
    added(line, "pr#2", 40, [], {
      commitType: "fix",
      subject: "fix: late repair",
      removed: ["a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8"],
    });
    const analysis = analyze(line.history(), DEFAULT_PROTOCOL);
    expect(analysis.readings.map((r) => r.windowDays)).toEqual([28, 14]);
    expect(rate(analysis, "candidate-type", "medium", 0).over).toBe(1);
    expect(rate(analysis, "candidate-type", "medium", 1).over).toBe(0);
  });

  it("changes an outcome when a threshold changes", () => {
    const strict: Protocol = {
      ...DEFAULT_PROTOCOL,
      candidate: { ...DEFAULT_PROTOCOL.candidate, minLines: 11 },
    };
    expect(rate(run("candidate-repair"), "candidate-type").over).toBe(1);
    expect(rate(run("candidate-repair", strict), "candidate-type").over).toBe(
      0,
    );
  });

  it("keeps a missing line field unknown, never zero", () => {
    const line = new Line();
    added(line, "pr#1", 60, ["a1", "a2"]);
    const base = line.changes[0];
    expect(base).toBeDefined();
    if (base) delete base.edits;
    added(line, "pr#2", 50, ["new1"], {
      commitType: "fix",
      subject: "fix: touches nothing known",
    });
    const analysis = analyze(line.history(), DEFAULT_PROTOCOL);
    const r = rate(analysis, "candidate-type", "unknown");
    expect(r.unknown).toBe(1);
    expect(r.under).toBe(0);
    expect(r.coverage).toBe(0);
    expect(r.high).toBe(1);
  });
});

describe("line tracing rules", () => {
  it("leaves a whitespace-only later change as no revision", () => {
    const line = new Line();
    added(line, "pr#1", 60, ["if (x) {", "a2", "a3"]);
    added(line, "pr#2", 50, ["if(x){", "a2", "a3"], {
      commitType: "fix",
      subject: "fix: whitespace only",
      removed: ["if (x) {", "a2", "a3"],
    });
    const analysis = analyze(line.history(), DEFAULT_PROTOCOL);
    expect(rate(analysis, "any-revision", "small").over).toBe(0);
    expect(rate(analysis, "candidate-type", "small").over).toBe(0);
  });

  it("leaves out paths the protocol or repository declares", () => {
    const line = new Line();
    const base = added(
      line,
      "pr#1",
      60,
      ["src1", "src2", "src3", "gen1", "gen2"],
      {
        edits: [
          edit("src/a.ts", [], ["src1", "src2", "src3"]),
          edit("dist/gen.js", [], ["gen1", "gen2"]),
        ],
      },
    );
    void base;
    added(line, "pr#2", 50, [], {
      commitType: "fix",
      subject: "fix: rewrite the generated path",
      edits: [
        edit("dist/gen.js", ["gen1", "gen2"], []),
        edit("src/a.ts", [], ["unrelated"]),
      ],
    });
    const analysis = analyze(line.history(), DEFAULT_PROTOCOL);
    expect(rate(analysis, "any-revision", "small").over).toBe(0);
    expect(rate(analysis, "candidate-type", "small").over).toBe(0);
  });

  it("counts a repeated line once per copy", () => {
    const line = new Line();
    added(line, "pr#1", 60, ["x", "x", "y", "y"]);
    added(line, "pr#2", 50, ["new"], {
      commitType: "fix",
      subject: "fix: remove both copies and more",
      removed: ["x", "x", "x", "y"],
    });
    const analysis = analyze(line.history(), DEFAULT_PROTOCOL);
    const flagged = analysis.readings[0]?.pairs.filter(
      (p) => p.group === "flagged",
    );
    expect(flagged?.[0]?.matched).toBe(3);
  });

  it("treats a rename-only change as no revision", () => {
    const line = new Line();
    added(line, "pr#1", 60, []);
    added(line, "pr#2", 50, [], {
      subject: "chore: rename the file",
      edits: [],
    });
    const analysis = analyze(line.history(), DEFAULT_PROTOCOL);
    expect(rate(analysis, "any-revision", "small").over).toBe(0);
    expect(rate(analysis, "candidate-type", "small").over).toBe(0);
  });
});

describe("like-for-like attributes", () => {
  it("keeps a missing attribute unknown, never zero", () => {
    const analysis = run("missing-attribute");
    const rows = analysis.readings[0]?.attributes.filter(
      (r) => r.attribute === "kindOfWork" && r.band === "small",
    );
    const feature = rows?.find((r) => r.value === "feature");
    const unknown = rows?.find((r) => r.value === "unknown");
    expect(feature?.rates["candidate-type"].over).toBe(0);
    expect(unknown?.rates["candidate-type"].over).toBe(1);
    expect(unknown?.den).toBe(2);
    const rounds = analysis.readings[0]?.attributes.filter(
      (r) => r.attribute === "reviewRounds",
    );
    expect(rounds?.every((r) => r.value === "unknown")).toBe(true);
  });

  it("compares within a size band, not across bands", () => {
    const analysis = run("candidate-repair");
    const rows = analysis.readings[0]?.attributes.filter(
      (r) => r.attribute === "kindOfWork",
    );
    expect(rows?.map((r) => `${r.band}/${r.value}`)).toEqual([
      "medium/feature",
      "medium/unknown",
    ]);
  });
});
