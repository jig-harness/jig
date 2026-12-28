import { expect, test } from "bun:test";
import {
  type BaseCheck,
  judgePull,
  type PullCheck,
  type PullReadinessFacts,
} from "../core/pull-readiness.ts";
import {
  nextRound,
  REPAIR_READ_BOUND_MS,
  repairedItself,
  repairPlace,
  type RoundFacts,
} from "./round.ts";

const head = "a".repeat(40);
const other = "b".repeat(40);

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
const baseGates = [{ provider: "github-actions", name: "gates" }];
const gatesRun = [
  { id: "12", name: "gates", app: "github-actions", startedAtMs: 1 },
] as const;
const baseRun = (
  status: BaseCheck["status"],
  more: Partial<BaseCheck> = {},
): BaseCheck => ({
  kind: "CheckRun",
  name: "gates",
  app: "github-actions",
  status,
  startedAtMs: 1,
  ...more,
});
const reviewer = (status: PullCheck["status"]) =>
  check(status, {
    id: "13",
    name: "AI review",
    app: "reviewer",
    required: false,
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
  mergeable: "MERGEABLE",
  mergeState: "CLEAN",
  threadsComplete: true,
  reviewedHead: true,
  ...more,
});
const reviewed = (
  checks: readonly PullCheck[],
  more: Partial<PullReadinessFacts> = {},
) => {
  const facts = readiness(checks, more);
  return {
    ...facts,
    policy: facts.policy && {
      ...facts.policy,
      reviewerApp: "reviewer",
      reviewerPattern: "^AI review$",
    },
  };
};

const witness = {
  mode: "sticky" as const,
  logins: ["reviewer"],
  requireBot: true,
  stickyMarker: "<!-- ai-code-review -->",
  shaMarker: "ai-reviewed-sha",
};
/** A reviewer whose own summary has to name the head. */
const summarized = (...args: Parameters<typeof reviewed>) => {
  const facts = reviewed(...args);
  return {
    ...facts,
    policy: facts.policy && { ...facts.policy, reviewWitness: witness },
  };
};

const open: RoundFacts = {
  pull: {
    repo: "sample/widgets",
    prNumber: 7,
    branch: "jig/issue-12-1",
    headSha: head,
    baseSha: other,
  },
  isOpen: true,
  isDraft: true,
  held: false,
  elsewhere: false,
  working: false,
  unsettled: false,
  readiness: readiness([check("failed")]),
  answered: new Map(),
  rounds: [],
};
const points = [{ id: "thread-1", revision: 2 }];
/** Earlier rounds, each at its head and base. */
const rounds = (
  ...bound: readonly (readonly [headSha: string, baseSha?: string])[]
) =>
  bound.map(([headSha, baseSha]) => ({
    task: baseSha ? ("conflict.resolve" as const) : ("ci.repair" as const),
    headSha,
    baseSha: baseSha ?? other,
  }));
const conflicting = readiness([], { mergeable: "CONFLICTING", points });

test("a review response can carry failed checks without reading base history", () => {
  let baseReads = 0;
  const facts: RoundFacts = {
    ...open,
    readiness: readiness([check("failed")], { points }),
    get baseFailedChecks() {
      baseReads += 1;
      return baseGates;
    },
  };
  expect(nextRound(facts)).toMatchObject({
    kind: "round",
    round: { task: "review.respond", checks: gatesRun },
  });
  expect(baseReads).toBe(0);
});

test("a repair at its limit still waits when all its checks fail on the base", () => {
  expect(
    nextRound({
      ...open,
      baseFailedChecks: baseGates,
      rounds: rounds([head], [head], [head], [head], [head]),
    }),
  ).toEqual({ kind: "wait", reason: "base-red" });
});

const cases: [string, Partial<RoundFacts>, object][] = [
  [
    "a red required check asks for a repair",
    {},
    { kind: "round", round: { task: "ci.repair", points: [], headSha: head } },
  ],
  [
    "a check red on the base branch waits instead",
    { baseFailedChecks: baseGates },
    { kind: "wait", reason: "base-red" },
  ],
  [
    "a check of the same name from another provider on the base does not",
    { baseFailedChecks: [{ provider: "custom", name: "gates" }] },
    {
      kind: "round",
      round: { task: "ci.repair", checks: [{ name: "gates" }] },
    },
  ],
  [
    "a green base run afterwards asks for a round",
    { baseFailedChecks: [] },
    { kind: "round", round: { task: "ci.repair", headSha: head } },
  ],
  [
    "a green run read on the base outweighs an earlier observation",
    {
      readiness: readiness([check("failed")], {
        baseChecks: [baseRun("failed"), baseRun("passed", { startedAtMs: 2 })],
      }),
      baseFailedChecks: baseGates,
    },
    { kind: "round", round: { task: "ci.repair", headSha: head } },
  ],
  [
    "an incomplete base read cannot revive an earlier base failure",
    {
      readiness: readiness([check("failed")], { baseChecks: null }),
      baseFailedChecks: baseGates,
    },
    { kind: "round", round: { task: "ci.repair", headSha: head } },
  ],
  [
    "a base run still going leaves the newest completed one to decide",
    {
      readiness: readiness([check("failed")], {
        baseChecks: [baseRun("pending", { startedAtMs: 2 })],
      }),
      baseFailedChecks: baseGates,
    },
    { kind: "wait", reason: "base-red" },
  ],
  [
    "an observation that names no app does not stand for a custom app's check",
    {
      readiness: readiness([check("failed", { app: "sample-app" })], {
        baseChecks: [
          baseRun("failed", { app: "other-app" }),
          baseRun("pending", { app: "sample-app" }),
        ],
      }),
      baseFailedChecks: [{ provider: "custom", name: "gates" }],
    },
    { kind: "round", round: { task: "ci.repair", headSha: head } },
  ],
  [
    "a failed check the pull request can have caused still asks for a round",
    {
      readiness: readiness([
        check("failed"),
        check("failed", { id: "14", name: "other" }),
      ]),
      baseFailedChecks: baseGates,
    },
    {
      kind: "round",
      round: { task: "ci.repair", checks: [{ name: "other" }] },
    },
  ],
  [
    "a check an earlier round declared outside the change waits for a new head",
    {
      rounds: [
        {
          task: "ci.repair",
          headSha: head,
          baseSha: other,
          checks: gatesRun,
          unrelatedChecks: ["gates"],
        },
      ],
    },
    { kind: "wait", reason: "unrelated-check" },
  ],
  [
    "a retry of a check declared outside the change that fails again asks for a round",
    {
      readiness: readiness([check("failed", { id: "15" })]),
      rounds: [
        {
          task: "ci.repair",
          headSha: head,
          baseSha: other,
          checks: gatesRun,
          unrelatedChecks: ["gates"],
        },
      ],
    },
    {
      kind: "round",
      round: { task: "ci.repair", checks: [{ id: "15", name: "gates" }] },
    },
  ],
  [
    "a declaration on another head does not answer this head",
    {
      pull: { ...open.pull, headSha: other },
      rounds: [
        {
          task: "ci.repair",
          headSha: head,
          baseSha: other,
          checks: gatesRun,
          unrelatedChecks: ["gates"],
        },
      ],
    },
    { kind: "round", round: { task: "ci.repair", headSha: other } },
  ],
  [
    "one declaration cannot answer two same-named checks from different apps",
    {
      readiness: readiness([
        check("failed"),
        check("failed", { id: "14", app: "sample-app" }),
      ]),
      rounds: [
        {
          task: "ci.repair",
          headSha: head,
          baseSha: other,
          checks: [
            ...gatesRun,
            { ...gatesRun[0], id: "14", app: "sample-app" },
          ],
          unrelatedChecks: ["gates"],
        },
      ],
    },
    {
      kind: "round",
      round: { task: "ci.repair", checks: [{ id: "12" }, { id: "14" }] },
    },
  ],
  [
    "one round answers the review and the red check",
    {
      readiness: readiness([check("failed")], { points }),
      baseFailedChecks: baseGates,
    },
    {
      kind: "round",
      round: { task: "review.respond", points, checks: [{ name: "gates" }] },
    },
  ],
  [
    "a green head without a question asks for nothing",
    { readiness: readiness([check("passed")]) },
    { kind: "none" },
  ],
  [
    "a thread that Jig answered last asks for nothing",
    {
      readiness: readiness([check("passed")], { points }),
      answered: new Map([["thread-1", 2]]),
    },
    { kind: "none" },
  ],
  [
    "a comment after Jig's answer asks again",
    {
      readiness: readiness([check("passed")], { points }),
      answered: new Map([["thread-1", 1]]),
    },
    { kind: "round" },
  ],
  [
    "a question waits for the checks",
    { readiness: readiness([check("pending")], { points }) },
    { kind: "wait", reason: "checks" },
  ],
  [
    "a required check that has not started counts as unfinished",
    { readiness: readiness([], { points }) },
    { kind: "wait", reason: "checks" },
  ],
  [
    "findings of a finished reviewer do not wait for the checks",
    {
      readiness: reviewed([check("pending"), reviewer("passed")], { points }),
    },
    {
      kind: "round",
      round: { task: "review.respond", headSha: head, points, checks: [] },
    },
  ],
  [
    "nor for a required check that has not started",
    { readiness: reviewed([reviewer("passed")], { points }) },
    { kind: "round", round: { task: "review.respond", checks: [] } },
  ],
  [
    "and take along the check that failed already",
    {
      readiness: reviewed(
        [
          check("failed"),
          check("pending", { id: "14", name: "types" }),
          reviewer("passed"),
        ],
        { points },
      ),
    },
    {
      kind: "round",
      round: { task: "review.respond", points, checks: gatesRun },
    },
  ],
  [
    "findings wait while the reviewer is still at work",
    {
      readiness: reviewed([check("pending"), reviewer("pending")], { points }),
    },
    { kind: "wait", reason: "reviewer" },
  ],
  [
    "a reviewer's red check may have been cancelled, so nothing starts early",
    {
      readiness: reviewed([check("pending"), reviewer("failed")], { points }),
    },
    { kind: "wait", reason: "checks" },
  ],
  [
    "unless its own summary names this head",
    {
      readiness: summarized([check("pending"), reviewer("failed")], { points }),
    },
    { kind: "round", round: { task: "review.respond", points, checks: [] } },
  ],
  [
    "a red check alone waits for the other checks",
    {
      readiness: reviewed([
        check("failed"),
        check("pending", { id: "14", name: "types" }),
        reviewer("passed"),
      ]),
    },
    { kind: "wait", reason: "checks" },
  ],
  [
    "answered findings leave a wait for the checks",
    {
      readiness: reviewed([check("pending"), reviewer("passed")], { points }),
      answered: new Map([["thread-1", 2]]),
    },
    { kind: "wait", reason: "checks" },
  ],
  [
    "a reviewer that skipped the head starts nothing early",
    {
      readiness: reviewed(
        [check("pending"), { ...reviewer("passed"), reviewSkipped: true }],
        { points },
      ),
    },
    { kind: "wait", reason: "checks" },
  ],
  [
    "nor does one whose summary is not of this head, on a draft too",
    {
      isDraft: true,
      readiness: reviewed([check("pending"), reviewer("passed")], {
        points,
        reviewedHead: false,
      }),
    },
    { kind: "wait", reason: "checks" },
  ],
  [
    "nor does one that has not looked at the draft",
    { readiness: reviewed([check("pending")], { points }) },
    { kind: "wait", reason: "checks" },
  ],
  [
    "a red check waits for the reviewer",
    { readiness: reviewed([check("failed"), reviewer("pending")]) },
    { kind: "wait", reason: "reviewer" },
  ],
  [
    "a reviewer who leaves drafts alone is not waited for",
    { readiness: reviewed([check("failed")]) },
    { kind: "round" },
  ],
  [
    "a reviewer who has not started on a ready one is waited for",
    { readiness: reviewed([check("failed")]), isDraft: false },
    { kind: "wait", reason: "reviewer" },
  ],
  [
    "the reviewer's own red check is no job to repair",
    { readiness: reviewed([check("passed"), reviewer("failed")]) },
    { kind: "none" },
  ],
  [
    "a check that is not required is left alone",
    {
      readiness: readiness([
        check("passed"),
        check("failed", { id: "14", name: "extra", required: false }),
      ]),
    },
    { kind: "none" },
  ],
  ["a held pull request gets no round", { held: true }, { kind: "none" }],
  ["a closed one gets none", { isOpen: false }, { kind: "none" }],
  [
    "a running attempt goes first",
    { working: true },
    { kind: "wait", reason: "working" },
  ],
  [
    "so does an effect whose end nobody knows",
    { unsettled: true },
    { kind: "wait", reason: "unsettled" },
  ],
  [
    "threads that were not read whole start nothing",
    { readiness: readiness([check("failed")], { points: null }) },
    { kind: "wait", reason: "evidence" },
  ],
  [
    "the fifth round may start",
    { rounds: rounds(["1"], ["2"], ["3"], ["4"]) },
    { kind: "round" },
  ],
  [
    "the sixth may not",
    { rounds: rounds(["1"], ["2"], ["3"], ["4"], ["5"]) },
    { kind: "person", reason: "round-limit" },
  ],
  [
    "two rounds in a row at this head were enough",
    { rounds: rounds([other], [head], [head]) },
    { kind: "person", reason: "no-progress" },
  ],
  [
    "one was not",
    { rounds: rounds([head], [other], [head]) },
    { kind: "round" },
  ],
  [
    "a conflict comes before the review and waits for no check",
    { readiness: conflicting },
    {
      kind: "round",
      round: {
        task: "conflict.resolve",
        headSha: head,
        baseSha: other,
        points: [],
        checks: [],
      },
    },
  ],
  [
    "a comparison the forge has not confirmed waits for evidence",
    { readiness: readiness([check("passed")], { mergeable: "UNKNOWN" }) },
    { kind: "wait", reason: "evidence" },
  ],
  [
    "a conflict waits for the policy that names the labels of a hold",
    { readiness: { ...conflicting, policy: null } },
    { kind: "wait", reason: "evidence" },
  ],
  [
    "a conflict waits for the work that runs",
    { readiness: conflicting, working: true },
    { kind: "wait", reason: "working" },
  ],
  [
    "and for an effect whose end nobody knows",
    { readiness: conflicting, unsettled: true },
    { kind: "wait", reason: "unsettled" },
  ],
  [
    "a held pull request keeps its conflict",
    { readiness: conflicting, held: true },
    { kind: "none" },
  ],
  [
    "two conflict rounds in a row at these two commits were enough",
    { readiness: conflicting, rounds: rounds([head, other], [head, other]) },
    { kind: "person", reason: "no-progress" },
  ],
  [
    "one that the base overtook does not count as idle",
    { readiness: conflicting, rounds: rounds([head, "1"], [head, other]) },
    { kind: "round" },
  ],
  [
    "but a base that keeps moving ends at the same limit",
    {
      readiness: conflicting,
      rounds: rounds(
        [head, "1"],
        [head, "2"],
        [head, "3"],
        [head, "4"],
        [head, "5"],
      ),
    },
    { kind: "person", reason: "round-limit" },
  ],
  [
    "and leaves the review and the checks their own rounds",
    {
      rounds: rounds(
        ["1", "1"],
        ["2", "2"],
        ["3", "3"],
        ["4", "4"],
        ["5", "5"],
      ),
    },
    { kind: "round", round: { task: "ci.repair" } },
  ],
  [
    "as those leave a conflict its own",
    {
      readiness: conflicting,
      rounds: rounds(["1"], ["2"], ["3"], ["4"], ["5"]),
    },
    { kind: "round", round: { task: "conflict.resolve" } },
  ],
];

for (const [name, facts, expected] of cases)
  test(name, () => {
    expect(nextRound({ ...open, ...facts })).toMatchObject(expected);
  });

test("a repair is over once each of its checks passed by itself", () => {
  const decision = nextRound(open);
  if (decision.kind !== "round") throw new TypeError("no round");
  const { round } = decision;
  expect(repairedItself(round, readiness([check("failed")]))).toBe(false);
  expect(repairedItself(round, readiness([check("pending")]))).toBe(false);
  expect(repairedItself(round, readiness([check("passed")]))).toBe(true);
  expect(
    repairedItself(round, readiness([check("passed", { app: "another" })])),
  ).toBe(false);
  expect(
    repairedItself(
      { ...round, task: "review.respond" },
      readiness([check("passed")]),
    ),
  ).toBe(false);
});

test("a conflict is over once the forge can merge the same commits", () => {
  const decision = nextRound({ ...open, readiness: conflicting });
  if (decision.kind !== "round") throw new TypeError("no round");
  const { round } = decision;
  expect(repairedItself(round, conflicting)).toBe(false);
  expect(repairedItself(round, readiness([], { mergeable: "UNKNOWN" }))).toBe(
    false,
  );
  expect(repairedItself(round, readiness([]))).toBe(true);
});

test("a required check that never started holds a repair place only as a bounded wait", () => {
  const facts = { ...open, readiness: readiness([], { points }) };
  const decision = nextRound(facts);
  expect(decision).toEqual({ kind: "wait", reason: "checks" });
  const now = 10 * REPAIR_READ_BOUND_MS;
  expect(repairPlace(facts, decision, 0, now, true)).toBeUndefined();
  expect(repairPlace(facts, decision, now - 1, now, false)).toBeUndefined();
  expect(repairPlace(facts, decision, now - 1, now, true)).toBe("read");
  const running = {
    ...open,
    readiness: readiness([check("pending")], { points }),
  };
  expect(repairPlace(running, nextRound(running), 0, now, false)).toBe(
    "checks",
  );
});

const earlierBase = "c".repeat(40);
const olderMergeable = (
  checks: readonly PullCheck[],
  more: Partial<PullReadinessFacts> = {},
): PullReadinessFacts =>
  readiness(checks, {
    mergeable: "UNKNOWN",
    mergeState: "UNKNOWN",
    earlierComparison: { mergeable: "MERGEABLE", baseRefOid: earlierBase },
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

const olderReviewed = (
  checks: readonly PullCheck[],
  more: Partial<PullReadinessFacts> = {},
) => {
  const base = olderMergeable(checks, more);
  return {
    ...base,
    policy: base.policy && {
      ...base.policy,
      reviewerApp: "reviewer",
      reviewerPattern: "^AI review$",
      reviewWitness: witness,
    },
  };
};

const olderBaseCases: [string, Partial<RoundFacts>, object][] = [
  // MERGEABLE / older base — threads open
  [
    "older-base MERGEABLE with open threads (normal) starts review.respond",
    {
      isDraft: false,
      readiness: olderMergeable([check("passed")], { points }),
    },
    { kind: "round", round: { task: "review.respond", points } },
  ],
  [
    "older-base MERGEABLE with open threads (hold) starts none",
    {
      isDraft: false,
      held: true,
      readiness: olderMergeable([check("passed")], { points }),
    },
    { kind: "none" },
  ],
  [
    "older-base MERGEABLE with open threads (draft) starts review.respond",
    {
      isDraft: true,
      readiness: olderReviewed([check("passed")], {
        points,
        reviewedHead: false,
      }),
    },
    { kind: "round", round: { task: "review.respond", points } },
  ],
  [
    "older-base MERGEABLE with open threads (reviewer check missing) waits for reviewer",
    {
      isDraft: false,
      readiness: olderReviewed([check("passed")], {
        points,
        reviewedHead: false,
      }),
    },
    { kind: "wait", reason: "reviewer" },
  ],
  [
    "older-base MERGEABLE with open threads (reviewer check pending) waits for reviewer",
    {
      isDraft: false,
      readiness: olderReviewed([check("passed"), reviewer("pending")], {
        points,
        reviewedHead: false,
      }),
    },
    { kind: "wait", reason: "reviewer" },
  ],
  [
    "older-base MERGEABLE with open threads (witness only missing) starts review.respond",
    {
      isDraft: false,
      readiness: olderReviewed([check("passed"), reviewer("passed")], {
        points,
        reviewedHead: false,
      }),
    },
    { kind: "round", round: { task: "review.respond", points } },
  ],
  // MERGEABLE / older base — checks failed
  [
    "older-base MERGEABLE with failed checks (normal) starts ci.repair",
    {
      isDraft: false,
      readiness: olderMergeable([check("failed")]),
    },
    { kind: "round", round: { task: "ci.repair", checks: gatesRun } },
  ],
  [
    "older-base MERGEABLE with failed check red on base waits for base-red",
    {
      isDraft: false,
      readiness: olderMergeable([check("failed")], {
        baseChecks: [baseRun("failed")],
      }),
    },
    { kind: "wait", reason: "base-red" },
  ],
  [
    "older-base MERGEABLE with failed checks (hold) starts none",
    {
      isDraft: false,
      held: true,
      readiness: olderMergeable([check("failed")]),
    },
    { kind: "none" },
  ],
  [
    "older-base MERGEABLE with failed checks (draft) starts ci.repair",
    {
      isDraft: true,
      readiness: olderReviewed([check("failed")], { reviewedHead: false }),
    },
    { kind: "round", round: { task: "ci.repair", checks: gatesRun } },
  ],
  [
    "older-base MERGEABLE with failed checks (reviewer check missing) waits for reviewer",
    {
      isDraft: false,
      readiness: olderReviewed([check("failed")], { reviewedHead: false }),
    },
    { kind: "wait", reason: "reviewer" },
  ],
  [
    "older-base MERGEABLE with failed checks (witness only missing) starts ci.repair",
    {
      isDraft: false,
      readiness: olderReviewed([check("failed"), reviewer("passed")], {
        reviewedHead: false,
      }),
    },
    { kind: "round", round: { task: "ci.repair", checks: gatesRun } },
  ],
  // MERGEABLE / older base — checks still running
  [
    "older-base MERGEABLE with checks still running (normal) waits for checks",
    {
      isDraft: false,
      readiness: olderMergeable([check("pending")], { points }),
    },
    { kind: "wait", reason: "checks" },
  ],
  [
    "older-base MERGEABLE with checks still running (draft) waits for checks",
    {
      isDraft: true,
      readiness: olderReviewed([check("pending")], {
        points,
        reviewedHead: false,
      }),
    },
    { kind: "wait", reason: "checks" },
  ],
  [
    "older-base MERGEABLE with checks still running (hold) starts none",
    {
      isDraft: false,
      held: true,
      readiness: olderMergeable([check("pending")], { points }),
    },
    { kind: "none" },
  ],
  [
    "older-base MERGEABLE with checks still running (reviewer pending) waits for reviewer",
    {
      isDraft: false,
      readiness: olderReviewed([check("pending"), reviewer("pending")], {
        points,
        reviewedHead: false,
      }),
    },
    { kind: "wait", reason: "reviewer" },
  ],
  [
    "older-base MERGEABLE with checks still running (reviewer absent) waits for checks",
    {
      isDraft: false,
      readiness: olderReviewed([check("pending")], {
        points,
        reviewedHead: false,
      }),
    },
    { kind: "wait", reason: "checks" },
  ],
  // MERGEABLE / older base — nothing to do
  [
    "older-base MERGEABLE with nothing to do (normal) returns none",
    {
      isDraft: false,
      readiness: olderMergeable([check("passed")]),
    },
    { kind: "none" },
  ],
  [
    "older-base MERGEABLE with nothing to do (hold) returns none",
    {
      isDraft: false,
      held: true,
      readiness: olderMergeable([check("passed")]),
    },
    { kind: "none" },
  ],
  [
    "older-base MERGEABLE with nothing to do (draft) returns none",
    {
      isDraft: true,
      readiness: olderReviewed([check("passed")], { reviewedHead: false }),
    },
    { kind: "none" },
  ],
  [
    "older-base MERGEABLE with nothing to do (reviewer check missing) waits for reviewer",
    {
      isDraft: false,
      readiness: olderReviewed([check("passed")], { reviewedHead: false }),
    },
    { kind: "wait", reason: "reviewer" },
  ],
  [
    "older-base MERGEABLE with nothing to do (witness only missing) waits for reviewer",
    {
      isDraft: false,
      readiness: olderReviewed([check("passed"), reviewer("passed")], {
        reviewedHead: false,
      }),
    },
    { kind: "wait", reason: "reviewer" },
  ],
  // CONFLICTING / older base — part 1b
  [
    "older-base CONFLICTING with open threads (normal) starts conflict.resolve with comparedBaseSha",
    {
      isDraft: false,
      readiness: olderConflicting([check("passed")], { points }),
    },
    {
      kind: "round",
      round: { task: "conflict.resolve", comparedBaseSha: earlierBase },
    },
  ],
  [
    "older-base CONFLICTING with failed checks (draft) starts conflict.resolve with comparedBaseSha",
    {
      isDraft: true,
      readiness: olderConflicting([check("failed")]),
    },
    {
      kind: "round",
      round: { task: "conflict.resolve", comparedBaseSha: earlierBase },
    },
  ],
  [
    "older-base CONFLICTING (hold) starts none",
    {
      isDraft: false,
      held: true,
      readiness: olderConflicting([check("passed")], { points }),
    },
    { kind: "none" },
  ],
  // UNKNOWN itself, missing answer, and stored reading without earlierComparison
  [
    "UNKNOWN without earlierComparison stays wait: evidence",
    {
      isDraft: false,
      readiness: readiness([check("passed")], {
        mergeable: "UNKNOWN",
        mergeState: "UNKNOWN",
        points,
      }),
    },
    { kind: "wait", reason: "evidence" },
  ],
  [
    "missing mergeable (null) stays wait: evidence",
    {
      isDraft: false,
      readiness: readiness([check("passed")], {
        mergeable: null,
        mergeState: null,
        points,
      }),
    },
    { kind: "wait", reason: "evidence" },
  ],
];

for (const [name, facts, expected] of olderBaseCases)
  test(name, () => {
    expect(nextRound({ ...open, ...facts })).toMatchObject(expected);
  });

test("older-base MERGEABLE never cancels a running conflict round or passes merge judgment", () => {
  const decision = nextRound({ ...open, readiness: conflicting });
  if (decision.kind !== "round") throw new TypeError("no round");
  expect(
    repairedItself(decision.round, olderMergeable([check("passed")])),
  ).toBe(false);

  const judged = judgePull(
    {
      sourceInstanceId: "forge",
      repo: "sample/widgets",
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
            eventId: "e1",
            revision: 1,
            action: "approved",
            reviewerId: "r1",
            reviewerKind: "human",
            actorId: "r1",
            actorKind: "human",
            reviewId: "rev1",
            reviewedHeadSha: head,
            occurredAtMs: 1,
          },
        ],
      },
    },
    olderMergeable([check("passed")]),
    true,
  );
  expect(judged.reasons).toEqual(["evidence"]);
  expect(judged.unread).toEqual(["mergeability"]);
});
