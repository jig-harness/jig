/**
 * Scenarios S5 (Escalation, Readiness & Human Stop-Wall) and
 * S6 (Post-Merge Follow-up & Indirect Re-entry).
 */
import type { ScenarioSpec } from "./model.ts";
import {
  atom,
  checks,
  host,
  MERGE_GATE,
  makeStep,
  PULSE_TRACK,
  pr,
} from "./scenario-builders.ts";

export const SCENARIO_S5: ScenarioSpec = {
  id: "S5",
  title: "Escalation, Readiness & Human Stop-Wall",
  summary:
    "PR #101 parks in Needs you, resumes on human answer, moves converged -> jig:ready (ADR-0029), and halts at Human Merge (ADR-0003).",
  primaryScale: "micro",
  adrs: ["ADR-0003", "ADR-0010", "ADR-0029"],
  restStepIndex: 2,
  waapiTracks: [PULSE_TRACK],
  steps: [
    makeStep(
      1,
      0,
      "Framed escalation parks PR #101 in Needs you",
      "Policy ambiguity parks PR #101 in Needs you (ADR-0010) awaiting a person's answer.",
      ["PR-101"],
      [
        atom(
          "PR-101",
          "pr",
          "PR #101 · Token parser",
          "Parked: 30s vs 0s clock skew",
          "model",
          "needs-you",
          "sym-pr",
          "Needs you",
          "ADR-0010",
        ),
        MERGE_GATE,
      ],
      [
        host(
          "host-a",
          "Host A",
          ["wt-101"],
          { "needs-you": 1 },
          "Parked in Needs you",
        ),
      ],
      {
        prs: [
          pr("PR #101", "Token parser", "I-1", "wt-101", "needs-human", {
            driveRound: 2,
            labels: ["jig:needs-human"],
            threads: [
              {
                id: "T1",
                summary: "Clock skew tolerance policy",
                outcome: "open",
              },
            ],
            parkedReason: "Choose 30s or 0s clock skew tolerance",
          }),
        ],
      },
    ),
    makeStep(
      2,
      1400,
      "Human answers -> jig:converged",
      "Answer applied; threads settle into jig:converged while readiness facts run.",
      ["PR-101"],
      [
        atom(
          "PR-101",
          "pr",
          "PR #101 · Token parser",
          "jig:converged · verifying facts",
          "script",
          "driven",
          "sym-pr",
          "jig:converged",
          "ADR-0029",
        ),
        MERGE_GATE,
      ],
      [host("host-a", "Host A", ["wt-101"], { driven: 1 }, "Verifying facts")],
      {
        prs: [
          pr("PR #101", "Token parser", "I-1", "wt-101", "converged", {
            driveRound: 3,
            labels: ["jig:converged"],
            checks: checks("pass", {
              id: "c4",
              name: "merge-ready facts",
              status: "fixing",
            }),
            threads: [
              {
                id: "T1",
                summary: "Clock skew tolerance policy",
                outcome: "accepted",
              },
            ],
          }),
        ],
      },
    ),
    makeStep(
      3,
      2800,
      "Fact-verified jig:ready halts at Human Merge",
      "Facts verify jig:ready (ADR-0029) and automation stops cleanly at the Human Merge wall (ADR-0003).",
      ["PR-101", "MG-1"],
      [
        atom(
          "PR-101",
          "pr",
          "PR #101 · Token parser",
          "Fact-verified jig:ready",
          "script",
          "ready-to-merge",
          "sym-pr",
          "jig:ready",
          "ADR-0029",
        ),
        MERGE_GATE,
      ],
      [
        host(
          "host-a",
          "Host A",
          ["wt-101"],
          { "ready-to-merge": 1 },
          "Ready at stop-wall",
        ),
      ],
      {
        prs: [
          pr("PR #101", "Token parser", "I-1", "wt-101", "ready", {
            driveRound: 3,
            labels: ["jig:converged", "jig:ready"],
            checks: checks("pass", {
              id: "c4",
              name: "merge-ready facts",
              status: "pass",
            }),
            threads: [
              {
                id: "T1",
                summary: "Clock skew tolerance policy",
                outcome: "accepted",
              },
            ],
          }),
        ],
      },
    ),
  ],
};

export const SCENARIO_S6: ScenarioSpec = {
  id: "S6",
  title: "Post-Merge Follow-up & Indirect Re-entry",
  summary:
    "Person merges PR #101 -> followup settles arms, unblocks I-3, files related I-5 (never opens a PR directly) -> Dispatcher enters via do-item.",
  primaryScale: "meso",
  adrs: ["ADR-0003", "ADR-0013", "ADR-0024"],
  restStepIndex: 2,
  waapiTracks: [PULSE_TRACK],
  steps: [
    makeStep(
      1,
      0,
      "Person merges PR #101",
      "Human authority merges PR #101 into main; followup starts post-merge settlement.",
      ["MG-1", "PR-101"],
      [
        MERGE_GATE,
        atom(
          "PR-101",
          "pr",
          "PR #101 · Token parser",
          "Merged by person",
          "human",
          "merged",
          "sym-pr",
          "merged",
        ),
        atom(
          "I-3",
          "issue",
          "I-3 · Session guard",
          "Blocked by I-1",
          "script",
          "coming",
          "sym-issue",
          "blocked",
        ),
      ],
      [
        host(
          "host-a",
          "Host A",
          [],
          { coming: 1, merged: 1 },
          "Merged PR #101",
        ),
      ],
      {
        links: [{ from: "PR-101", to: "I-3", relation: "blocks" }],
        prs: [
          pr("PR #101", "Token parser", "I-1", "wt-101", "merged", {
            driveRound: 3,
            labels: ["jig:ready"],
          }),
        ],
        followupOpenedPr: false,
      },
    ),
    makeStep(
      2,
      1400,
      "followup settles arms and files related I-5",
      "followup marks jig:followed-up, closes I-1 (unblocking I-3), and files I-5 — never opening a PR directly (ADR-0013).",
      ["FU-1", "I-5", "I-3"],
      [
        atom(
          "I-1",
          "issue",
          "I-1 · Token parser",
          "Closed",
          "followup",
          "merged",
          "sym-issue",
          undefined,
          undefined,
          "closed",
        ),
        atom(
          "I-3",
          "issue",
          "I-3 · Session guard",
          "Unblocked in Coming",
          "script",
          "coming",
          "sym-issue",
          "unblocked",
        ),
        atom(
          "I-5",
          "issue",
          "I-5 · Docs follow-up",
          "Filed by followup (related)",
          "followup",
          "coming",
          "sym-issue",
          "related",
          "ADR-0013",
        ),
        atom(
          "FU-1",
          "followup",
          "followup · jig:followed-up",
          "Indirect re-entry only",
          "followup",
          "merged",
          "sym-followup",
          "jig:followed-up",
          "ADR-0013",
        ),
      ],
      [
        host(
          "host-a",
          "Host A",
          [],
          { coming: 2, merged: 1 },
          "followup settled",
        ),
      ],
      {
        links: [
          { from: "I-1", to: "I-3", relation: "blocks" },
          {
            from: "FU-1",
            to: "I-5",
            relation: "related",
            createdBy: "followup",
          },
        ],
        prs: [
          pr("PR #101", "Token parser", "I-1", "wt-101", "followed-up", {
            driveRound: 3,
            labels: ["jig:followed-up"],
          }),
        ],
        followupOpenedPr: false,
      },
    ),
    makeStep(
      3,
      2800,
      "Dispatcher picks up I-3 & I-5 via do-item",
      "Unblocked I-3 opens PR #102 through do-item; follow-up work enters cleanly at Coming.",
      ["PR-102", "I-5", "FU-1"],
      [
        atom(
          "I-1",
          "issue",
          "I-1 · Token parser",
          "Closed",
          "followup",
          "merged",
          "sym-issue",
          undefined,
          undefined,
          "closed",
        ),
        atom(
          "I-5",
          "issue",
          "I-5 · Docs follow-up",
          "Claimed via do-item",
          "script",
          "picking-up",
          "sym-repo-item",
          "wt-103",
        ),
        atom(
          "PR-102",
          "pr",
          "PR #102 · Session guard",
          "Opened from I-3 via do-item",
          "model",
          "driven",
          "sym-pr",
          "wt-102",
        ),
        atom(
          "FU-1",
          "followup",
          "PR #101 · jig:followed-up",
          "Arms settled",
          "followup",
          "merged",
          "sym-followup",
          "settled",
          "ADR-0013",
        ),
      ],
      [
        host(
          "host-a",
          "Host A",
          ["wt-102", "wt-103"],
          { "picking-up": 1, driven: 1, merged: 1 },
          "Indirect re-entry live",
        ),
      ],
      {
        links: [
          { from: "I-1", to: "PR-102", relation: "blocks" },
          {
            from: "FU-1",
            to: "I-5",
            relation: "related",
            createdBy: "followup",
          },
        ],
        prs: [pr("PR #102", "Session guard", "I-3", "wt-102", "driving")],
        followupOpenedPr: false,
      },
    ),
  ],
};
