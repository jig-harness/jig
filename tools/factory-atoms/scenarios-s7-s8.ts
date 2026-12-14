/**
 * Scenarios S7 (Single-Host 6-Column Board) and
 * S8 (Multi-Host Fleet & Non-Authoritative Hub).
 */
import type { AtomNode, HubEdge, ScenarioSpec } from "./model.ts";
import {
  atom,
  host,
  MERGE_GATE,
  makeStep,
  PULSE_TRACK,
  pr,
} from "./scenario-builders.ts";

const S7_HOST = host(
  "host-a",
  "Host A",
  ["wt-101", "wt-102", "wt-103", "wt-104"],
  {
    coming: 1,
    "picking-up": 1,
    driven: 1,
    "needs-you": 1,
    "ready-to-merge": 1,
    merged: 1,
  },
  "6 columns live",
);

const S7_PR103 = pr("PR #103", "Cache policy", "I-5", "wt-103", "needs-human", {
  labels: ["jig:needs-human"],
  parkedReason: "Confirm cache TTL cap",
});

const S7_PR101 = pr("PR #101", "Token parser", "I-1", "wt-101", "ready", {
  driveRound: 3,
  labels: ["jig:converged", "jig:ready"],
  threads: [{ id: "T3", summary: "Guard empty salt", outcome: "accepted" }],
});

function s7Atoms(
  pr102Detail: string,
  pr102Badge: string,
  pr102Owner: "model" | "script",
): readonly AtomNode[] {
  return [
    atom(
      "I-3",
      "issue",
      "I-3 · Session guard",
      "Ready in Coming",
      "script",
      "coming",
      "sym-issue",
    ),
    atom(
      "I-4",
      "issue",
      "I-4 · Metrics hook",
      "do-item · wt-104",
      "model",
      "picking-up",
      "sym-repo-item",
      "wt-104",
    ),
    atom(
      "PR-102",
      "pr",
      "PR #102 · Audit writer",
      pr102Detail,
      pr102Owner,
      "driven",
      "sym-pr",
      pr102Badge,
    ),
    atom(
      "PR-103",
      "pr",
      "PR #103 · Cache policy",
      "Needs TTL decision",
      "model",
      "needs-you",
      "sym-pr",
      "parked",
    ),
    atom(
      "PR-101",
      "pr",
      "PR #101 · Token parser",
      "Fact-verified jig:ready",
      "script",
      "ready-to-merge",
      "sym-pr",
      "jig:ready",
    ),
    MERGE_GATE,
    atom(
      "FU-1",
      "followup",
      "PR #100 · Followed up",
      "jig:followed-up · indirect",
      "followup",
      "merged",
      "sym-followup",
      "settled",
    ),
  ];
}

export const SCENARIO_S7: ScenarioSpec = {
  id: "S7",
  title: "Single-Host 6-Column Board",
  summary:
    "Host A runs all 6 columns concurrently with PR #101..#103, the Human Merge stop-wall, and a Micro inset.",
  primaryScale: "meso",
  adrs: ["ADR-0003", "ADR-0010", "ADR-0013", "ADR-0029"],
  restStepIndex: 1,
  waapiTracks: [PULSE_TRACK],
  steps: [
    makeStep(
      1,
      0,
      "Six columns active on Host A",
      "PR #102 drives in wt-102, PR #103 parks in Needs you, PR #101 waits at Human Merge.",
      ["PR-102", "PR-101", "MG-1"],
      s7Atoms("Round 2/5 · fixing CI", "round 2/5", "model"),
      [S7_HOST],
      {
        links: [
          {
            from: "FU-1",
            to: "I-3",
            relation: "related",
            createdBy: "followup",
          },
        ],
        prs: [
          pr("PR #102", "Audit writer", "I-2", "wt-102", "driving", {
            driveRound: 2,
            ciStatus: "fixing",
            threads: [
              {
                id: "T1",
                summary: "Add retry jitter test",
                outcome: "accepted",
              },
              { id: "T2", summary: "Emit structured error", outcome: "open" },
            ],
          }),
          S7_PR103,
          S7_PR101,
        ],
        followupOpenedPr: false,
      },
    ),
    makeStep(
      2,
      1800,
      "Steady-state 6-column board with Micro inset",
      "PR #102 converges with green checks while PR #101 halts at Human Merge and followup feeds Coming indirectly.",
      ["PR-101", "PR-102", "MG-1", "FU-1"],
      s7Atoms("Round 3/5 · converged", "jig:converged", "script"),
      [S7_HOST],
      {
        links: [
          {
            from: "FU-1",
            to: "I-3",
            relation: "related",
            createdBy: "followup",
          },
        ],
        prs: [
          pr("PR #102", "Audit writer", "I-2", "wt-102", "converged", {
            driveRound: 3,
            labels: ["jig:converged"],
            threads: [
              {
                id: "T1",
                summary: "Add retry jitter test",
                outcome: "accepted",
              },
              {
                id: "T2",
                summary: "Emit structured error",
                outcome: "accepted",
              },
            ],
          }),
          S7_PR103,
          S7_PR101,
        ],
        followupOpenedPr: false,
      },
    ),
  ],
};

const S8_PRS = [
  pr("PR #101", "Token parser", "I-1", "wt-101", "ready", {
    host: "Host A",
    driveRound: 3,
    labels: ["jig:ready"],
  }),
  pr("PR #102", "Audit writer", "I-2", "wt-102", "driving", {
    host: "Host B",
    driveRound: 2,
  }),
];

const S8_EDGES_FULL: readonly HubEdge[] = [
  {
    from: "Webhooks",
    to: "HUB",
    direction: "webhook-to-hub",
    label: "Webhooks -> Hub",
    authoritativeCommand: false,
  },
  {
    from: "Host A",
    to: "HUB",
    direction: "host-to-hub",
    label: "report / read / changes",
    authoritativeCommand: false,
  },
  {
    from: "Host B",
    to: "HUB",
    direction: "host-to-hub",
    label: "report / read / changes",
    authoritativeCommand: false,
  },
  {
    from: "HUB",
    to: "Hosts",
    direction: "hub-to-host",
    label: "Planned: advisory leases / offers",
    authoritativeCommand: false,
    plannedOnly: true,
  },
];

function s8Hosts(status: string) {
  return [
    host(
      "host-a",
      "Host A",
      ["wt-101", "wt-103"],
      { coming: 1, driven: 1, "ready-to-merge": 1, merged: 1 },
      status,
    ),
    host(
      "host-b",
      "Host B",
      ["wt-102", "wt-104"],
      { coming: 1, "picking-up": 1, driven: 1, "needs-you": 1 },
      status,
    ),
  ];
}

export const SCENARIO_S8: ScenarioSpec = {
  id: "S8",
  title: "Multi-Host Fleet & Non-Authoritative Hub",
  summary:
    "Host A + Host B run independently; Webhooks -> Hub and Hosts -> Hub (report/read/changes, ADR-0016); Hub never commands hosts.",
  primaryScale: "macro",
  adrs: ["ADR-0016"],
  restStepIndex: 1,
  waapiTracks: [PULSE_TRACK],
  steps: [
    makeStep(
      1,
      0,
      "Independent local dispatchers on Host A and Host B",
      "Each host runs its own tick and worktrees with zero central command dependency.",
      ["H-A", "H-B"],
      [
        atom(
          "H-A",
          "dispatcher",
          "Host A · repo-alpha",
          "wt-101, wt-103 · local tick",
          "script",
          undefined,
          "sym-server-rack",
        ),
        atom(
          "H-B",
          "dispatcher",
          "Host B · repo-alpha",
          "wt-102, wt-104 · local tick",
          "script",
          undefined,
          "sym-server-rack",
        ),
        atom(
          "HUB",
          "hub",
          "Jig Hub",
          "Non-authoritative view (ADR-0016)",
          "script",
          undefined,
          "sym-hub",
          undefined,
          "ADR-0016",
        ),
      ],
      s8Hosts("Autonomous tick"),
      { prs: S8_PRS, hubEdges: S8_EDGES_FULL.slice(0, 1) },
    ),
    makeStep(
      2,
      1800,
      "Inward reporting to non-authoritative Hub",
      "Webhooks -> Hub and Hosts -> Hub (report/read/changes, ADR-0016); Hub aggregates fleet state and never commands hosts.",
      ["H-A", "H-B", "HUB"],
      [
        atom(
          "H-A",
          "dispatcher",
          "Host A · repo-alpha",
          "report / read / changes -> Hub",
          "script",
          undefined,
          "sym-server-rack",
        ),
        atom(
          "H-B",
          "dispatcher",
          "Host B · repo-alpha",
          "report / read / changes -> Hub",
          "script",
          undefined,
          "sym-server-rack",
        ),
        atom(
          "HUB",
          "hub",
          "Jig Hub · Fleet view",
          "Never commands hosts (ADR-0016)",
          "script",
          undefined,
          "sym-hub",
          "ADR-0016",
          "ADR-0016",
        ),
      ],
      s8Hosts("report/read/changes"),
      { prs: S8_PRS, hubEdges: S8_EDGES_FULL },
    ),
  ],
};
