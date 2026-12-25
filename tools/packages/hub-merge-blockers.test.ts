// Scope: the merge judgment names the checks that keep a pull request from
// merging and what the read could not see.
import { expect, test } from "bun:test";
import {
  judgePull,
  type PullCheck,
  type PullReadinessFacts,
} from "../../packages/hub/src/core/pull-readiness.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import { ISSUE, openWork, PULL } from "./hub-work-fixture.ts";
import {
  configuredPublisher,
  firstControl,
  keep,
  show,
} from "./hub-merge-fixture.ts";

type Pull = Parameters<typeof judgePull>[0];

const pull = (more: Record<string, unknown> = {}): Pull =>
  ({
    sourceInstanceId: "github",
    repo: "sample/widgets",
    prNumber: 9,
    observedAtMs: 1,
    mergeableState: "clean",
    state: "open",
    isDraft: false,
    unresolvedThreadCount: 0,
    pullLabels: [],
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    approvalEvidence: {
      baseRef: "main",
      forgeDecision: "none",
      coverage: "complete",
      events: [],
    },
    ...more,
  }) as Pull;

let id = 0;
const check = (
  name: string,
  status: PullCheck["status"],
  more: Partial<PullCheck> = {},
): PullCheck => {
  id += 1;
  return {
    id: String(id),
    kind: "CheckRun",
    name,
    app: "github-actions",
    required: false,
    status,
    startedAtMs: id,
    reviewSkipped: false,
    ...more,
  };
};

const POLICY: NonNullable<PullReadinessFacts["policy"]> = {
  revision: null,
  requiredChecks: ["gates"],
  reviewerApp: null,
  reviewerPattern: null,
  reviewWitness: null,
  holdLabels: [],
};

const facts = (more: Partial<PullReadinessFacts> = {}): PullReadinessFacts => ({
  points: [],
  policy: POLICY,
  checks: [check("gates", "passed")],
  mergeable: "MERGEABLE",
  mergeState: "CLEAN",
  threadsComplete: true,
  reviewedHead: false,
  ...more,
});

test("a ready pull request has nothing failing and nothing unread", () => {
  const judgment = judgePull(pull(), facts(), true);
  expect(judgment.reasons).toEqual([]);
  expect(judgment.failedChecks).toBeUndefined();
  expect(judgment.unread).toBeUndefined();
});

test("the judgment names each failed check a merge waits for, once", () => {
  const judgment = judgePull(
    pull(),
    facts({
      policy: {
        ...POLICY,
        requiredChecks: ["gates", "lint"],
      },
      checks: [
        check("gates", "failed"),
        check("lint", "failed"),
        check("lint", "failed", { app: "other" }),
        check("docs", "failed"),
        check("build", "passed", { required: true }),
      ],
      mergeState: "BLOCKED",
    }),
    true,
  );
  expect(judgment.reasons).toContain("check-failed");
  // A failed check that nothing requires does not hold the merge.
  expect(judgment.failedChecks).toEqual(["gates", "lint"]);
});

test("a check that failed and then passed on a rerun is not named", () => {
  const judgment = judgePull(
    pull(),
    facts({
      checks: [
        check("gates", "failed", { startedAtMs: 1 }),
        check("gates", "passed", { startedAtMs: 2 }),
      ],
    }),
    true,
  );
  expect(judgment.failedChecks).toBeUndefined();
});

test("a failed reviewer check is named", () => {
  const judgment = judgePull(
    pull(),
    facts({
      policy: {
        ...POLICY,
        reviewerApp: "reviewer",
        reviewerPattern: "^AI review",
      },
      checks: [
        check("gates", "passed"),
        check("AI review (pine)", "failed", { app: "reviewer" }),
      ],
    }),
    true,
  );
  expect(judgment.failedChecks).toEqual(["AI review (pine)"]);
});

test("no more than twenty names are kept", () => {
  const names = Array.from({ length: 25 }, (_, index) => `check-${index}`);
  const judgment = judgePull(
    pull(),
    facts({
      policy: { ...POLICY, requiredChecks: names },
      checks: names.map((name) => check(name, "failed")),
    }),
    true,
  );
  expect(judgment.failedChecks).toEqual(names.slice(0, 20));
});

test.each([
  ["checks", facts({ checks: null }), true, pull()],
  ["policy", facts({ policy: null }), true, pull()],
  ["threads", facts({ threadsComplete: false }), true, pull()],
  ["threads", facts(), true, pull({ unresolvedThreadCount: undefined })],
  ["comparison", facts(), false, pull()],
  ["pull", facts(), true, pull({ pullLabels: undefined })],
  ["mergeability", facts({ mergeable: "UNKNOWN" }), true, pull()],
  [
    "reviews",
    facts(),
    true,
    pull({
      approvalEvidence: {
        baseRef: "main",
        forgeDecision: "unavailable",
        coverage: "complete",
        events: [],
      },
    }),
  ],
  ["branch-rules", facts({ mergeState: "BLOCKED" }), true, pull()],
] as const)(
  "an unread %s is named beside the evidence it leaves out",
  (unread, given, complete, observed) => {
    const judgment = judgePull(observed, given, complete);
    expect(judgment.reasons).toContain("evidence");
    expect(judgment.unread).toEqual([unread]);
  },
);

test("every unread fact is named, in a stable order", () => {
  const judgment = judgePull(
    pull(),
    facts({ checks: null, threadsComplete: false, mergeable: null }),
    false,
  );
  expect(judgment.unread).toEqual([
    "comparison",
    "checks",
    "threads",
    "mergeability",
  ]);
});

test("a hold label holds the merge whatever its case", () => {
  const judgment = judgePull(
    pull({ pullLabels: ["JIG:HOLD"] }),
    facts({ policy: { ...POLICY, holdLabels: ["jig:hold"] } }),
    true,
  );
  expect(judgment.reasons).toEqual(["hold"]);
});

test("a closed pull request has no judgment to explain", () => {
  const judgment = judgePull(pull({ state: "merged" }), facts(), true);
  expect(judgment).toEqual({ reasons: [], checks: null });
});

test("the merge control of one pull request names its failed checks", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers } = await configuredPublisher(scratch, hub);
  await keep(hub, scratch.clock.now(), {
    paths: ["src/widget.ts"],
    failed: true,
  });
  const control = await firstControl(hub, headers);
  expect(control.waitsFor).toContain("check-failed");
  expect(control.failedChecks).toEqual(["test"]);
  expect(control.unread).toBeUndefined();
});

test("the merge control of one pull request says what was not read", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers } = await configuredPublisher(scratch, hub);
  await keep(hub, scratch.clock.now(), {
    paths: ["src/widget.ts"],
    missingChecks: true,
  });
  const control = await firstControl(hub, headers);
  expect(control.waitsFor).toContain("evidence");
  expect(control.unread).toEqual(["checks"]);
  expect(control.failedChecks).toBeUndefined();
  scratch.advance(1);
  await keep(hub, scratch.clock.now(), { paths: ["src/widget.ts"] });
  expect((await firstControl(hub, headers)).unread).toBeUndefined();
});

test("a control in a longer answer leaves the names out", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers } = await configuredPublisher(scratch, hub);
  await keep(hub, scratch.clock.now(), {
    paths: ["src/widget.ts"],
    failed: true,
  });
  const { items } = await show(hub, headers, [PULL, ISSUE]);
  expect(items.length).toBeGreaterThan(0);
  for (const control of items) {
    expect(control.waitsFor).toContain("check-failed");
    expect(control.failedChecks).toBeUndefined();
  }
});

test("a page from before the names refuses a reply that has them", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers } = await configuredPublisher(scratch, hub);
  await keep(hub, scratch.clock.now(), {
    paths: ["src/widget.ts"],
    failed: true,
  });
  const { "x-jig-merge-blockers": _, ...older } = headers;
  const [plain] = (await show(hub, older)).items;
  expect(plain?.waitsFor).toContain("check-failed");
  expect(plain).not.toHaveProperty("failedChecks");
  scratch.advance(1);
  await keep(hub, scratch.clock.now(), {
    paths: ["src/widget.ts"],
    missingChecks: true,
  });
  const [unread] = (await show(hub, older)).items;
  expect(unread?.waitsFor).toContain("evidence");
  expect(unread).not.toHaveProperty("unread");
});
