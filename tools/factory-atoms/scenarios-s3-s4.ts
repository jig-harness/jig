/**
 * Scenarios S3 (Bounded Drive Loop) and S4 (Five Canonical Review Outcomes).
 */
import type { PrThread, ScenarioSpec } from "./model.ts";
import { atom, host, makeStep, PULSE_TRACK, pr } from "./scenario-builders.ts";

function s4Threads(
  o: readonly [
    PrThread["outcome"],
    PrThread["outcome"],
    PrThread["outcome"],
    PrThread["outcome"],
    PrThread["outcome"],
  ],
): readonly PrThread[] {
  return [
    { id: "T1", summary: "Guard empty salt input", outcome: o[0] },
    { id: "T2", summary: "Padding rule misread", outcome: o[1] },
    { id: "T3", summary: "Stylistic rename", outcome: o[2] },
    {
      id: "T4",
      summary: "Add rotation metrics",
      outcome: o[3],
      ...(o[3] === "deferred" ? { filedIssueId: "I-4" } : {}),
    },
    { id: "T5", summary: "Removed helper note", outcome: o[4] },
  ];
}

export const SCENARIO_S3: ScenarioSpec = {
  id: "S3",
  title: "Bounded Drive Loop",
  summary:
    "Inside drive-pr on PR #101: bounded fix-ci (fail -> fixing -> pass) and base drift -> resolve-conflicts.",
  primaryScale: "micro",
  adrs: ["ADR-0010"],
  restStepIndex: 2,
  waapiTracks: [PULSE_TRACK],
  steps: [
    makeStep(
      1,
      0,
      "Round 1 · CI check fails -> fix-ci",
      "unit-tests fails on PR #101; drive-pr launches a fresh bounded fix-ci pass.",
      ["PR-101", "CI-1"],
      [
        atom(
          "PR-101",
          "pr",
          "PR #101 · Token parser",
          "Round 1/5 · CI failed",
          "model",
          "driven",
          "sym-pr",
          "round 1/5",
          "ADR-0010",
        ),
        atom(
          "CI-1",
          "ci-check",
          "fix-ci",
          "unit tests: fail -> fixing",
          "model",
          "driven",
          "sym-ci-check",
          "fail",
        ),
      ],
      [
        host(
          "host-a",
          "Host A",
          ["wt-101"],
          { driven: 1 },
          "fix-ci on PR #101",
        ),
      ],
      {
        prs: [
          pr("PR #101", "Token parser", "I-1", "wt-101", "driving", {
            driveRound: 1,
            ciStatus: "fail",
            conflictResolved: false,
          }),
        ],
      },
    ),
    makeStep(
      2,
      1400,
      "Round 2 · Base drift -> resolve-conflicts",
      "fix-ci repairs tests while main advances; resolve-conflicts preserves both sides.",
      ["PR-101", "S-2"],
      [
        atom(
          "PR-101",
          "pr",
          "PR #101 · Token parser",
          "Round 2/5 · conflict detected",
          "model",
          "driven",
          "sym-pr",
          "round 2/5",
        ),
        atom(
          "S-2",
          "session",
          "resolve-conflicts",
          "Merging base drift cleanly",
          "model",
          "driven",
          "sym-owner-model",
          "fixing",
        ),
      ],
      [
        host(
          "host-a",
          "Host A",
          ["wt-101"],
          { driven: 1 },
          "Resolving conflict",
        ),
      ],
      {
        prs: [
          pr("PR #101", "Token parser", "I-1", "wt-101", "driving", {
            driveRound: 2,
            ciStatus: "fixing",
            hasConflict: true,
            conflictResolved: false,
          }),
        ],
      },
    ),
    makeStep(
      3,
      2800,
      "Round 3 · CI green and base clean",
      "Both CI failure and base conflict resolve within round 3 of 5.",
      ["PR-101", "CI-1"],
      [
        atom(
          "PR-101",
          "pr",
          "PR #101 · Token parser",
          "Round 3/5 · checks pass",
          "script",
          "driven",
          "sym-pr",
          "round 3/5",
          "ADR-0010",
        ),
        atom(
          "CI-1",
          "ci-check",
          "CI green",
          "format, lint, types, tests pass",
          "script",
          "driven",
          "sym-ci-check",
          "pass",
        ),
      ],
      [host("host-a", "Host A", ["wt-101"], { driven: 1 }, "PR #101 green")],
      {
        prs: [
          pr("PR #101", "Token parser", "I-1", "wt-101", "driving", {
            driveRound: 3,
            ciStatus: "pass",
          }),
        ],
      },
    ),
  ],
};

export const SCENARIO_S4: ScenarioSpec = {
  id: "S4",
  title: "Five Canonical Review Outcomes",
  summary:
    "PR #101 settles 5 threads: accepted, rejected, wont-fix, deferred (related I-4 outside E-1 per ADR-0025), and moot.",
  primaryScale: "micro",
  adrs: ["ADR-0025"],
  restStepIndex: 2,
  waapiTracks: [PULSE_TRACK],
  steps: [
    makeStep(
      1,
      0,
      "Five review threads open on PR #101",
      "Every thread stays open until an explicit canonical outcome is recorded.",
      ["PR-101"],
      [
        atom(
          "E-1",
          "epic",
          "E-1 · Auth hardening",
          "Parent epic of I-1",
          "script",
          "coming",
          "sym-epic",
        ),
        atom(
          "PR-101",
          "pr",
          "PR #101 · Token parser",
          "5 open review threads",
          "model",
          "driven",
          "sym-pr",
          "5 open",
        ),
      ],
      [host("host-a", "Host A", ["wt-101"], { driven: 1 }, "5 threads open")],
      {
        links: [{ from: "E-1", to: "PR-101", relation: "parent" }],
        prs: [
          pr("PR #101", "Token parser", "I-1", "wt-101", "driving", {
            driveRound: 2,
            threads: s4Threads(["open", "open", "open", "open", "open"]),
          }),
        ],
      },
    ),
    makeStep(
      2,
      1400,
      "Direct outcomes settle T1–T3",
      "T1 accepted with fix, T2 rejected with proof, T3 wont-fix with rationale.",
      ["PR-101"],
      [
        atom(
          "E-1",
          "epic",
          "E-1 · Auth hardening",
          "Parent epic of I-1",
          "script",
          "coming",
          "sym-epic",
        ),
        atom(
          "PR-101",
          "pr",
          "PR #101 · Token parser",
          "3/5 settled",
          "model",
          "driven",
          "sym-pr",
          "3/5",
        ),
      ],
      [host("host-a", "Host A", ["wt-101"], { driven: 1 }, "Settling threads")],
      {
        links: [{ from: "E-1", to: "PR-101", relation: "parent" }],
        prs: [
          pr("PR #101", "Token parser", "I-1", "wt-101", "driving", {
            driveRound: 3,
            threads: s4Threads([
              "accepted",
              "rejected",
              "wont-fix",
              "open",
              "open",
            ]),
          }),
        ],
      },
    ),
    makeStep(
      3,
      2800,
      "Deferred files related I-4 outside E-1; moot closes",
      "T4 files related issue I-4 outside E-1 (ADR-0025); T5 settles moot -> jig:converged.",
      ["PR-101", "I-4"],
      [
        atom(
          "E-1",
          "epic",
          "E-1 · Auth hardening",
          "Scope untouched (ADR-0025)",
          "script",
          "coming",
          "sym-epic",
          undefined,
          "ADR-0025",
        ),
        atom(
          "I-4",
          "issue",
          "I-4 · Rotation metrics",
          "Deferred from T4 · related only",
          "script",
          "coming",
          "sym-issue",
          "related",
          "ADR-0025",
        ),
        atom(
          "PR-101",
          "pr",
          "PR #101 · Token parser",
          "5/5 settled -> jig:converged",
          "script",
          "driven",
          "sym-pr",
          "jig:converged",
        ),
      ],
      [
        host(
          "host-a",
          "Host A",
          ["wt-101"],
          { coming: 1, driven: 1 },
          "5/5 threads settled",
        ),
      ],
      {
        links: [
          { from: "E-1", to: "PR-101", relation: "parent" },
          { from: "PR-101", to: "I-4", relation: "related" },
        ],
        prs: [
          pr("PR #101", "Token parser", "I-1", "wt-101", "converged", {
            driveRound: 3,
            labels: ["jig:converged"],
            threads: s4Threads([
              "accepted",
              "rejected",
              "wont-fix",
              "deferred",
              "moot",
            ]),
          }),
        ],
      },
    ),
  ],
};
