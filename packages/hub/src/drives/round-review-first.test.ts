// Unit tests for a finished review that asks for its round while checks still run.
import { expect, test } from "bun:test";
import type { PullCheck, PullReadinessFacts } from "../core/pull-readiness.ts";
import { nextRound, type RoundFacts } from "./round.ts";

const head = "a".repeat(40);
const points = [{ id: "thread-1", revision: 2 }];
const witness = {
  mode: "sticky" as const,
  logins: ["reviewer"],
  requireBot: true,
  stickyMarker: "<!-- ai-code-review -->",
  shaMarker: "ai-reviewed-sha",
};

const check = (
  status: PullCheck["status"],
  more: Partial<PullCheck> = {},
): PullCheck => ({
  id: "12",
  kind: "CheckRun",
  name: "gates",
  app: "github-actions",
  required: true,
  status,
  startedAtMs: 1,
  reviewSkipped: false,
  ...more,
});
const types = check("pending", { id: "14", name: "types" });
const reviewer = (
  status: PullCheck["status"],
  more: Partial<PullCheck> = {},
): PullCheck =>
  check(status, {
    id: "13",
    name: "AI review",
    app: "reviewer",
    required: false,
    ...more,
  });

/** A managed draft with an open comment whose reviewer the settings name. */
const pull = (
  checks: readonly PullCheck[],
  more: Partial<PullReadinessFacts> = {},
  reviewWitness: typeof witness | null = null,
): RoundFacts => ({
  pull: {
    repo: "sample/widgets",
    prNumber: 7,
    branch: "jig/issue-12-1",
    headSha: head,
    baseSha: "b".repeat(40),
  },
  isOpen: true,
  isDraft: true,
  held: false,
  elsewhere: false,
  working: false,
  unsettled: false,
  readiness: {
    points,
    policy: {
      revision: null,
      requiredChecks: ["gates"],
      reviewerApp: "reviewer",
      reviewerPattern: "^AI review$",
      reviewWitness,
      holdLabels: [],
    },
    checks,
    mergeable: "MERGEABLE",
    mergeState: "CLEAN",
    threadsComplete: true,
    reviewedHead: true,
    ...more,
  },
  answered: new Map(),
  rounds: [],
});

const round = (checks: readonly object[] = []) => ({
  kind: "round",
  round: { task: "review.respond", headSha: head, points, checks },
});
const wait = (reason: string) => ({ kind: "wait", reason });

const cases: [string, RoundFacts, object][] = [
  [
    "a finished review does not wait for the checks",
    pull([check("pending"), reviewer("passed")]),
    round(),
  ],
  [
    "nor for a required check that has not started",
    pull([reviewer("passed")]),
    round(),
  ],
  [
    "it takes along the check that failed already",
    pull([check("failed"), types, reviewer("passed")]),
    round([{ id: "12", name: "gates", app: "github-actions", startedAtMs: 1 }]),
  ],
  [
    "a reviewer still at work holds the round",
    pull([check("pending"), reviewer("pending")]),
    wait("reviewer"),
  ],
  [
    "a reviewer that has not looked at the draft starts nothing early",
    pull([check("pending")]),
    wait("checks"),
  ],
  [
    "nor does one that skipped the head",
    pull([check("pending"), reviewer("passed", { reviewSkipped: true })]),
    wait("checks"),
  ],
  [
    "nor does a red check of the reviewer, which may have been cancelled",
    pull([check("pending"), reviewer("failed")]),
    wait("checks"),
  ],
  [
    "a red check does start it when the reviewer's summary names this head",
    pull([check("pending"), reviewer("failed")], {}, witness),
    round(),
  ],
  [
    "a summary of an earlier head starts nothing early, on a draft too",
    pull(
      [check("pending"), reviewer("passed")],
      { reviewedHead: false },
      witness,
    ),
    wait("checks"),
  ],
  [
    "without open comments a red check waits for the other checks",
    pull([check("failed"), types, reviewer("passed")], { points: [] }),
    wait("checks"),
  ],
  [
    "answered comments leave a wait for the checks",
    {
      ...pull([check("pending"), reviewer("passed")]),
      answered: new Map([["thread-1", 2]]),
    },
    wait("checks"),
  ],
];
for (const [name, facts, expected] of cases)
  test(name, () => {
    expect(nextRound(facts)).toMatchObject(expected);
  });
