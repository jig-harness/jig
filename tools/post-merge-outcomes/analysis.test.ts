import { describe, expect, it } from "bun:test";
import {
  type Analysis,
  type Band,
  type BandRates,
  type OutcomeId,
  analyze,
} from "./analysis.ts";
import { applyEvidence, parseEvidenceFile, SCHEMA } from "./evidence.ts";
import { edit, lineKey } from "./model.ts";
import { DEFAULT_PROTOCOL, type Protocol } from "./protocol.ts";
import { pct, report, sanitizeText, type StudyResult } from "./report.ts";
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
    added(
      line,
      "pr#1",
      60,
      Array.from({ length: 12 }, (_, i) => `a${i + 1}`),
    );
    const fallback = added(line, "pr#2", 50, ["new1"], {
      subject: "fix: repair from the title only",
      removed: ["a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8"],
    });
    delete fallback.commitType;
    const analysis = analyze(line.history(), DEFAULT_PROTOCOL);
    expect(rate(analysis, "candidate-type").over).toBe(0);
    expect(rate(analysis, "candidate-fallback").over).toBe(1);
  });

  it("treats unmatched statements as ordinary work eligible for candidate matching", () => {
    const line = new Line();
    added(line, "pr#1", 60, ["a1", "a2", "a3", "a4", "a5"]);
    added(line, "pr#2", 50, ["new1"], {
      commitType: "fix",
      subject: "fix: unmatched repair trailer",
      removed: ["a1", "a2", "a3", "a4"],
      repairs: "pr#999",
    });
    const analysis = analyze(line.history(), DEFAULT_PROTOCOL);
    expect(analysis.unmatched.repairs).toHaveLength(1);
    expect(rate(analysis, "candidate-type", "small").over).toBe(1);
  });

  it("keeps a stated repair distinct when its target predates the cohort", () => {
    const line = new Line();
    const earlier = added(line, "pr#1", 61, ["earlier"], { path: "other.ts" });
    earlier.replayOnly = true;
    const baseLines = ["a1", "a2", "a3", "a4"];
    added(line, "pr#2", 60, baseLines);
    added(line, "pr#3", 59, ["new1"], {
      commitType: "fix",
      removed: baseLines,
      repairs: earlier.mergeCommit,
    });
    const analysis = analyze(line.history(), DEFAULT_PROTOCOL);
    expect(analysis.unmatched.repairs).toEqual([]);
    expect(rate(analysis, "candidate-type", "small")).toMatchObject({
      den: 2,
      over: 0,
    });
    expect(rate(analysis, "any-revision", "small").over).toBe(1);
  });

  it("applies consistent exclusions across mechanical, planned, revert and repair statements", () => {
    const line = new Line();
    const base = added(line, "pr#1", 60, ["a1", "a2", "a3", "a4"]);
    added(line, "pr#2", 55, [], {
      commitType: "revert",
      subject: "chore(release): revert release",
      mechanical: true,
      reverts: base.mergeCommit,
    });
    added(line, "pr#3", 54, [], {
      commitType: "fix",
      subject: "fix: planned follow-up with revert trailer",
      plannedFollowUp: "pr#1",
      reverts: base.mergeCommit,
      repairs: "pr#1",
    });
    added(line, "pr#4", 53, [], {
      commitType: "revert",
      subject: "revert: also claims repair",
      reverts: base.mergeCommit,
      repairs: "pr#1",
    });
    const analysis = analyze(line.history(), DEFAULT_PROTOCOL);
    const overall = analysis.readings[0]?.overall.rates;
    expect(overall?.["planned-follow-up"].over).toBe(1);
    expect(overall?.["stated-revert"].over).toBe(1);
    expect(overall?.["stated-repair"].over).toBe(0);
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

  it("keeps an open window with an observed candidate open while raising low bound", () => {
    const line = new Line();
    added(line, "pr#1", 10, ["a1", "a2", "a3", "a4", "a5"]);
    added(line, "pr#2", 9, ["new1"], {
      commitType: "fix",
      subject: "fix: early repair inside open window",
      removed: ["a1", "a2", "a3", "a4"],
    });
    added(line, "pr#3", 8, ["b1", "b2", "b3", "b4", "b5"], {
      path: "src/b.ts",
    });
    added(line, "pr#4", 7, ["c1", "c2", "c3", "c4", "c5"], {
      path: "src/c.ts",
    });
    added(line, "pr#5", 6, ["d1", "d2", "d3", "d4", "d5"], {
      path: "src/d.ts",
    });
    const analysis = analyze(line.history(), DEFAULT_PROTOCOL);
    const overall = analysis.readings[0]?.overall.rates["candidate-type"];
    expect(overall?.den).toBe(5);
    expect(overall?.over).toBe(1);
    expect(overall?.open).toBe(5);
    expect(overall?.under).toBe(0);
    expect(overall?.low).toBeCloseTo(0.2);
    expect(overall?.high).toBe(1);
    expect(overall?.coverage).toBe(0);
  });

  it("prints the 28-day reading beside the 14-day second reading", () => {
    const line = new Line();
    added(
      line,
      "pr#1",
      60,
      Array.from({ length: 12 }, (_, i) => `a${i + 1}`),
    );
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

  it("keeps a missing line field unknown, never zero, and excludes incomplete medians and controls", () => {
    const line = new Line();
    added(line, "pr#1", 60, ["a1", "a2"]);
    const base = line.changes[0];
    expect(base).toBeDefined();
    if (base) delete base.edits;
    added(line, "pr#2", 55, ["b1", "b2", "b3", "b4"], { path: "src/b.ts" });
    const missingLater = added(line, "pr#3", 50, [], {
      commitType: "feat",
      subject: "feat: missing lines later",
    });
    delete missingLater.edits;
    added(line, "pr#4", 49, ["x1", "x2"], {
      commitType: "fix",
      subject: "fix: unrelated",
      path: "src/c.ts",
    });
    const analysis = analyze(line.history(), DEFAULT_PROTOCOL);
    const unknownBand = rate(analysis, "candidate-type", "unknown");
    expect(unknownBand.unknown).toBe(2);
    expect(unknownBand.under).toBe(0);
    expect(unknownBand.coverage).toBe(0);
    expect(unknownBand.high).toBe(1);
    // pr#2 has a later change with missing edits in its window, so its median
    // fraction is incomplete and it cannot supply an unflagged control.
    const small = band(analysis, "small");
    expect(small.revisionSharesCollected).toBe(1);
    expect(small.revisionSharesEligible).toBe(2);
    const pr2Controls = (analysis.readings[0]?.pairs ?? []).filter(
      (p) => p.baseId === "pr#2" && p.group === "unflagged",
    );
    expect(pr2Controls).toEqual([]);
  });

  it("drops pre-gap ownership and traces lines added after the gap", () => {
    const line = new Line();
    const before = ["before1", "before2", "before3"];
    const after = ["after1", "after2", "after3"];
    added(line, "pr#1", 60, before);
    const gap = added(line, "pr#2", 59, []);
    delete gap.edits;
    const shifted = ["shift1", "shift2", "shift3"];
    added(line, "pr#3", 58, [], {
      commitType: "fix",
      edits: [
        {
          ...edit("src/a.ts", shifted, []),
          hunks: [
            {
              oldStart: 1,
              oldCount: 3,
              newStart: 0,
              newCount: 0,
              removed: shifted.map(lineKey),
              added: [],
            },
          ],
        },
      ],
    });
    added(line, "pr#4", 57, after, { path: "src/b.ts" });
    added(line, "pr#5", 56, [], {
      commitType: "fix",
      path: "src/b.ts",
      removed: after,
    });

    const primary = analyze(line.history(), DEFAULT_PROTOCOL).readings[0];
    expect(primary?.overall.rates["candidate-type"]).toMatchObject({
      over: 1,
      unknown: 2,
      low: 0.2,
    });
    expect(primary?.overall.rates["any-revision"].over).toBe(1);
    expect(
      primary?.pairs
        .filter((pair) => pair.group === "flagged")
        .map(({ baseId, laterId }) => [baseId, laterId]),
    ).toEqual([["pr#4", "pr#5"]]);
  });

  it("aggregates overall revision shares and excludes zero-addition bases from median and controls", () => {
    const line = new Line();
    added(line, "pr#1", 60, ["a1", "a2", "a3", "a4"]);
    added(line, "pr#2", 55, [], {
      commitType: "chore",
      subject: "chore: deletion only",
      removed: ["a1", "a2"],
    });
    added(line, "pr#3", 54, ["c1", "c2"], {
      commitType: "fix",
      subject: "fix: unrelated",
      path: "src/c.ts",
    });
    const analysis = analyze(line.history(), DEFAULT_PROTOCOL);
    const overall = analysis.readings[0]?.overall;
    // pr#1 (4 added, 2 touched = 0.5) and pr#3 (2 added, 0 touched = 0) are eligible;
    // pr#2 (0 added, deletion-only) is excluded from median and unflagged controls.
    expect(overall?.revisionSharesEligible).toBe(2);
    expect(overall?.revisionSharesCollected).toBe(2);
    expect(overall?.revisionMedianShare).toBeCloseTo(0.25);
    expect(
      (analysis.readings[0]?.pairs ?? []).filter((p) => p.baseId === "pr#2"),
    ).toEqual([]);
  });

  it("handles committer clock skew consistently along first-parent order", () => {
    const line = new Line();
    const base = added(line, "pr#1", 60, ["a1", "a2", "a3", "a4"]);
    const skewedFix = added(line, "pr#2", 61, ["new1"], {
      commitType: "fix",
      subject: "fix: skewed clock successor",
      removed: ["a1", "a2", "a3", "a4"],
    });
    skewedFix.replayOnly = true;
    // Preserve causal branch order: pr#2 comes AFTER pr#1 despite earlier timestamp.
    const history = {
      repository: "example/app",
      branch: "main",
      cut: line.cut,
      changes: [base, skewedFix],
    };
    const analysis = analyze(history, DEFAULT_PROTOCOL);
    expect(rate(analysis, "candidate-type", "small")).toMatchObject({
      den: 1,
      over: 1,
    });
    const flagged = analysis.readings[0]?.pairs.filter(
      (p) => p.group === "flagged",
    );
    expect(flagged?.[0]?.days).toBe(0);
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

  it("detects line reordering as substantive and ignores adjacent whitespace-only hunks", () => {
    const line = new Line();
    added(line, "pr#1", 60, ["first", "second"]);
    added(line, "pr#2", 55, ["second", "first"], {
      commitType: "fix",
      subject: "fix: reorder lines",
      removed: ["first", "second"],
    });
    const reordered = analyze(line.history(), DEFAULT_PROTOCOL);
    expect(rate(reordered, "any-revision", "small").over).toBe(1);

    const mixed = new Line();
    added(mixed, "pr#1", 60, [], {
      edits: [
        {
          path: "src/m.ts",
          added: [],
          removed: [],
          hunks: [
            {
              oldStart: 0,
              oldCount: 0,
              newStart: 1,
              newCount: 4,
              removed: [],
              added: [
                lineKey("if (x) {"),
                lineKey("return 1"),
                lineKey("return 2"),
                lineKey("}"),
              ],
            },
          ],
        },
      ],
    });
    added(mixed, "pr#2", 55, [], {
      commitType: "fix",
      subject: "fix: one line plus whitespace hunk",
      edits: [
        {
          path: "src/m.ts",
          added: [],
          removed: [],
          hunks: [
            {
              oldStart: 1,
              oldCount: 1,
              newStart: 1,
              newCount: 1,
              removed: [lineKey("if (x) {")],
              added: [lineKey("if(x){")],
            },
            {
              oldStart: 2,
              oldCount: 1,
              newStart: 2,
              newCount: 1,
              removed: [lineKey("return 1")],
              added: [lineKey("return 99")],
            },
          ],
        },
      ],
    });
    const mixedAnalysis = analyze(mixed.history(), DEFAULT_PROTOCOL);
    const loose = mixedAnalysis.readings[0]?.pairs.filter(
      (p) => p.group === "loosely-flagged",
    );
    expect(loose).toHaveLength(1);
    expect(loose?.[0]?.matched).toBe(1);
    expect(loose?.[0]?.laterTotal).toBe(2);
  });

  it("tracks line provenance across two bases adding identical text", () => {
    const line = new Line();
    added(line, "pr#1", 60, [], {
      edits: [
        {
          path: "src/dup.ts",
          added: [],
          removed: [],
          hunks: [
            {
              oldStart: 0,
              oldCount: 0,
              newStart: 1,
              newCount: 3,
              removed: [],
              added: [lineKey("dup1"), lineKey("dup2"), lineKey("dup3")],
            },
          ],
        },
      ],
    });
    added(line, "pr#2", 58, [], {
      edits: [
        {
          path: "src/dup.ts",
          added: [],
          removed: [],
          hunks: [
            {
              oldStart: 3,
              oldCount: 0,
              newStart: 4,
              newCount: 3,
              removed: [],
              added: [lineKey("dup1"), lineKey("dup2"), lineKey("dup3")],
            },
          ],
        },
      ],
    });
    added(line, "pr#3", 55, [], {
      commitType: "fix",
      subject: "fix: remove only second copy",
      edits: [
        {
          path: "src/dup.ts",
          added: [],
          removed: [],
          hunks: [
            {
              oldStart: 4,
              oldCount: 3,
              newStart: 4,
              newCount: 0,
              removed: [lineKey("dup1"), lineKey("dup2"), lineKey("dup3")],
              added: [],
            },
          ],
        },
      ],
    });
    const analysis = analyze(line.history(), DEFAULT_PROTOCOL);
    const flagged = analysis.readings[0]?.pairs.filter(
      (p) => p.group === "flagged",
    );
    expect(flagged?.map((p) => `${p.baseId}->${p.laterId}`)).toEqual([
      "pr#2->pr#3",
    ]);
  });

  it("consumes provenance on mechanical deletions without counting a revision", () => {
    const line = new Line();
    added(line, "pr#1", 60, ["shared-1", "shared-2", "shared-3"]);
    added(line, "pr#2", 58, [], {
      subject: "chore(release): regenerate",
      removed: ["shared-1", "shared-2", "shared-3"],
      mechanical: true,
    });
    added(line, "pr#3", 56, ["shared-1", "shared-2", "shared-3"]);
    added(line, "pr#4", 54, [], {
      commitType: "fix",
      subject: "fix: remove pr#3 lines",
      removed: ["shared-1", "shared-2", "shared-3"],
    });
    const analysis = analyze(line.history(), DEFAULT_PROTOCOL);
    const flagged = analysis.readings[0]?.pairs.filter(
      (p) => p.group === "flagged",
    );
    expect(flagged?.map((p) => `${p.baseId}->${p.laterId}`)).toEqual([
      "pr#3->pr#4",
    ]);
  });

  it("leaves out paths the protocol or repository declares", () => {
    const line = new Line();
    added(line, "pr#1", 60, ["src1", "src2", "src3", "gen1", "gen2"], {
      edits: [
        edit("src/a.ts", [], ["src1", "src2", "src3"]),
        edit("dist/gen.js", [], ["gen1", "gen2"]),
      ],
    });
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

  it("follows lines across pure renames without counting the rename as a revision", () => {
    const line = new Line();
    added(
      line,
      "pr#1",
      60,
      Array.from({ length: 12 }, (_, i) => `line-${i + 1}`),
      { path: "src/old.ts" },
    );
    added(line, "pr#2", 59, [], {
      subject: "chore: rename file",
      edits: [edit("src/new.ts", [], [], "src/old.ts")],
    });
    added(line, "pr#3", 58, [], {
      commitType: "fix",
      subject: "fix: remove moved lines",
      path: "src/new.ts",
      removed: ["line-1", "line-2", "line-3", "line-4", "line-5"],
    });
    const analysis = analyze(line.history(), DEFAULT_PROTOCOL);
    expect(rate(analysis, "candidate-type", "medium").over).toBe(1);
    const flagged = analysis.readings[0]?.pairs.filter(
      (p) => p.group === "flagged",
    );
    expect(
      flagged?.map((p) => `${p.baseId}->${p.laterId}:${p.matched}`),
    ).toEqual(["pr#1->pr#3:5"]);
  });

  it("surfaces ambiguous commit prefixes and duplicate ids instead of guessing", () => {
    const line = new Line();
    const first = added(line, "pr#1", 60, ["a1", "a2", "a3"]);
    const second = added(line, "pr#1", 59, ["b1", "b2", "b3"], {
      path: "src/b.ts",
    });
    first.mergeCommit = "abcdef1111111111111111111111111111111111";
    first.commits = [first.mergeCommit];
    second.mergeCommit = "abcdef2222222222222222222222222222222222";
    second.commits = [second.mergeCommit];
    added(line, "pr#2", 55, [], {
      commitType: "revert",
      subject: "revert ambiguous prefix",
      reverts: "abcdef1",
    });
    added(line, "pr#3", 54, [], {
      commitType: "fix",
      subject: "fix ambiguous id",
      repairs: "pr#1",
    });
    // Exact prefix unique to first commit resolves cleanly; shared prefix does not.
    added(line, "pr#4", 53, [], {
      commitType: "revert",
      subject: "revert shared prefix",
      reverts: "abcdef",
    });
    // Make shared 7-char prefix ambiguous explicitly:
    first.mergeCommit = "abcdef0111111111111111111111111111111111";
    first.commits = [first.mergeCommit];
    second.mergeCommit = "abcdef0222222222222222222222222222222222";
    second.commits = [second.mergeCommit];
    const targetRev = line.changes[2];
    if (targetRev) targetRev.reverts = "abcdef0";
    const analysis = analyze(line.history(), DEFAULT_PROTOCOL);
    expect(analysis.unmatched.reverts[0]?.reason).toBe("ambiguous");
    expect(analysis.unmatched.repairs[0]?.reason).toBe("ambiguous");
  });
});

describe("like-for-like attributes and evidence validation", () => {
  it("keeps a missing attribute unknown, never zero", () => {
    const analysis = run("missing-attribute");
    const rows = analysis.readings[0]?.attributes.filter(
      (r) => r.attribute === "kindOfWork" && r.band === "small",
    );
    const feature = rows?.find((r) => r.value === "feature");
    const unknown = rows?.find((r) => r.missing);
    expect(feature?.rates["candidate-type"].over).toBe(0);
    expect(unknown?.rates["candidate-type"].over).toBe(1);
    expect(unknown?.den).toBe(2);
    const rounds = analysis.readings[0]?.attributes.filter(
      (r) => r.attribute === "reviewRounds",
    );
    expect(rounds?.every((r) => r.missing)).toBe(true);
  });

  it("separates literal observed 'unknown' attribute from missing evidence", () => {
    const line = new Line();
    added(line, "pr#1", 60, ["a1", "a2", "a3"], {
      attributes: { kindOfWork: "unknown" },
    });
    added(line, "pr#2", 59, ["b1", "b2", "b3"], { path: "src/b.ts" });
    const history = line.history();
    const analysis = analyze(history, DEFAULT_PROTOCOL);
    const rows = analysis.readings[0]?.attributes.filter(
      (r) => r.attribute === "kindOfWork",
    );
    expect(rows).toHaveLength(2);
    expect(rows?.some((r) => r.value === "unknown" && !r.missing)).toBe(true);
    expect(rows?.some((r) => r.value === "unknown" && r.missing)).toBe(true);
    const result: StudyResult = {
      source: { kind: "demonstration", label: "test" },
      repository: "example/app",
      branch: "main",
      cut: "2026-06-01T00:00:00Z",
      protocol: DEFAULT_PROTOCOL,
      digest: "000000000000",
      changes: 2,
      adjudication: "unadjudicated",
      mappings: { squash: 2, merge: 0, rebase: 0, direct: 0 },
      repairOriginGaps: [],
      repairOriginIssues: [],
      repairOriginConflicts: [],
      repairOrigins: {
        total: 0,
        change: 0,
        none: 0,
        unknown: 0,
        missing: 0,
        malformed: 0,
        namedShare: null,
        unknownShare: null,
        missingShare: null,
      },
      readings: analysis.readings.map(({ pairs: _p, ...r }) => r),
      unmatched: analysis.unmatched,
      evidenceUnmatched: [],
      evidenceAmbiguous: [],
      audit: {
        sheet: {
          sheetId: "0000000000000000",
          seed: 1,
          samples: {
            flagged: { available: 0, selected: 0 },
            "loosely-flagged": { available: 0, selected: 0 },
            unflagged: { available: 0, selected: 0 },
          },
          rows: [],
        },
        precision: {
          flaggedSelected: 0,
          flaggedGraded: 0,
          flaggedRealDefects: 0,
          share: null,
        },
      },
    };
    const text = report(result);
    expect(text).toContain('"unknown" (observed)');
    expect(text).toContain("fallback:");
    expect(text).not.toContain("no attribute evidence supplied");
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

  it("rejects whitespace-only evidence, conflicting statements, and handles __proto__ safely", () => {
    const blank = parseEvidenceFile({
      schema: SCHEMA,
      changes: {
        "pr#1": { commitType: "   ", labels: ["  "] },
      },
    });
    expect(blank.evidence).toBeUndefined();
    expect(blank.errors).toContain(
      "changes.pr#1.commitType: must be a non-empty string",
    );
    expect(blank.errors).toContain(
      "changes.pr#1.labels: must be a list of non-empty strings",
    );

    const conflict = parseEvidenceFile({
      schema: SCHEMA,
      changes: {
        "pr#1": { reverts: "pr#0", repairs: "pr#0" },
      },
    });
    expect(conflict.evidence).toBeUndefined();
    expect(
      conflict.errors.some((e) => e.includes("conflicting statements")),
    ).toBe(true);

    const rawWithProto = JSON.parse(
      `{"schema":"${SCHEMA}","changes":{"__proto__":{"model":"m1"}}}`,
    );
    const protoParsed = parseEvidenceFile(rawWithProto);
    expect(protoParsed.errors).toEqual([]);
    const history = new Line().history();
    const applied = applyEvidence(
      history,
      protoParsed.evidence as NonNullable<typeof protoParsed.evidence>,
    );
    expect(applied.unmatched).toContain("__proto__");
  });

  it("escapes control characters and preserves fractional precision in report helpers", () => {
    expect(sanitizeText("ok\nforged\x1b[31mred\r")).toBe(
      "ok\\nforged\\x1b[31mred\\r",
    );
    expect(pct(0)).toBe("0%");
    expect(pct(1)).toBe("100%");
    expect(pct(0.504)).toBe("50.4%");
    expect(pct(0.996)).toBe("99.6%");
    expect(pct(0.99995)).toBe(">99.99%");
    expect(pct(0.00005)).toBe("<0.01%");
  });
});
