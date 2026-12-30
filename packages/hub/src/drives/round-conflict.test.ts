// Unit tests for cleared-conflict decisions and merge judgment on older-base conflicts.
import { expect, test } from "bun:test";
import {
  judgePull,
  type PullCheck,
  type PullReadinessFacts,
} from "../core/pull-readiness.ts";
import { conflictBase, nextRound, type RoundFacts } from "./round.ts";

const head = "a".repeat(40);
const other = "b".repeat(40);
const earlierBase = "e".repeat(40);
const points = [{ id: "T1", revision: 1 }] as const;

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

const readiness = (
  checks: readonly PullCheck[],
  more: Partial<PullReadinessFacts> = {},
): PullReadinessFacts => ({
  points: [],
  policy: {
    revision: null,
    requiredChecks: ["gates"],
    reviewerApp: null,
    reviewerPattern: null,
    reviewWitness: null,
    holdLabels: [],
  },
  checks,
  mergeable: "CONFLICTING",
  mergeState: "DIRTY",
  threadsComplete: true,
  reviewedHead: true,
  ...more,
});

const olderConflicting = (
  checks: readonly PullCheck[],
  more: Partial<PullReadinessFacts> = {},
): PullReadinessFacts =>
  readiness(checks, {
    mergeable: "UNKNOWN",
    mergeState: "UNKNOWN",
    earlierComparison: { mergeable: "CONFLICTING", baseRefOid: earlierBase },
    ...more,
  });

const open: RoundFacts = {
  pull: {
    repo: "sample/widgets",
    prNumber: 7,
    branch: "jig/issue-12-1",
    headSha: head,
    baseSha: other,
  },
  isOpen: true,
  isDraft: false,
  held: false,
  elsewhere: false,
  working: false,
  unsettled: false,
  readiness: readiness([check("passed")]),
  answered: new Map(),
  rounds: [],
};

const cases: [string, Partial<RoundFacts>, object][] = [
  [
    "older-base CONFLICTING cleared with open threads starts review.respond",
    {
      conflictCleared: true,
      readiness: olderConflicting([check("passed")], { points }),
    },
    { kind: "round", round: { task: "review.respond", points } },
  ],
  [
    "older-base CONFLICTING cleared with failed checks starts ci.repair",
    {
      conflictCleared: true,
      readiness: olderConflicting([check("failed")]),
    },
    { kind: "round", round: { task: "ci.repair" } },
  ],
  [
    "older-base CONFLICTING cleared with pending checks waits for checks",
    {
      conflictCleared: true,
      readiness: olderConflicting([check("pending")]),
    },
    { kind: "wait", reason: "checks" },
  ],
  [
    "older-base CONFLICTING cleared with nothing to do starts none",
    {
      conflictCleared: true,
      readiness: olderConflicting([check("passed")]),
    },
    { kind: "none" },
  ],
  [
    "tip CONFLICTING cleared with open threads starts review.respond",
    {
      conflictCleared: true,
      readiness: readiness([check("passed")], { points }),
    },
    { kind: "round", round: { task: "review.respond", points } },
  ],
  [
    "tip CONFLICTING cleared with nothing to do waits with conflict-gone",
    {
      conflictCleared: true,
      readiness: readiness([check("passed")]),
    },
    { kind: "wait", reason: "conflict-gone" },
  ],
];

for (const [name, facts, expected] of cases) {
  test(name, () => {
    expect(nextRound({ ...open, ...facts })).toMatchObject(expected);
  });
}

test("conflictBase returns tip for tip CONFLICTING and earlier base for older-base CONFLICTING", () => {
  expect(conflictBase(readiness([check("passed")]), other)).toBe(other);
  expect(conflictBase(olderConflicting([check("passed")]), other)).toBe(
    earlierBase,
  );
  expect(
    conflictBase(
      readiness([check("passed")], { mergeable: "MERGEABLE" }),
      other,
    ),
  ).toBeUndefined();
});

test("older-base CONFLICTING never passes merge judgment", () => {
  const judged = judgePull(
    {
      sourceInstanceId: "github.com",
      repo: "acme/app",
      prNumber: 7,
      observedAtMs: 1,
      headSha: head,
      baseSha: other,
      state: "open",
      mergeableState: "unknown",
      isDraft: false,
      pullLabels: [],
      unresolvedThreadCount: 0,
      approvalEvidence: {
        baseRef: "main",
        coverage: "complete",
        forgeDecision: "approved",
        events: [
          {
            eventId: "e2",
            revision: 1,
            action: "approved",
            reviewerId: "r1",
            reviewerKind: "human",
            actorId: "r1",
            actorKind: "human",
            reviewId: "rev2",
            reviewedHeadSha: head,
            occurredAtMs: 1,
          },
        ],
      },
    },
    olderConflicting([check("passed")]),
    true,
  );
  expect(judged.reasons).toEqual(["evidence"]);
  expect(judged.unread).toEqual(["mergeability"]);
});
