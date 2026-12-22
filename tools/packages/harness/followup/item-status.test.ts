/**
 * Where a merged item ends and where its owed steps are tracked: one open
 * item per step a person owes, a closed item never reopened to park beside
 * a separately filed one, and every item left open named in the report.
 */
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { planArms } from "../../../../packages/harness/src/shared/followup/arms.ts";
import type { Facts } from "../../../../packages/harness/src/skills/followup/lib/facts.ts";
import {
  type ItemInput,
  issueOf,
  planItem,
  planItems,
  withItemPlans,
} from "../../../../packages/harness/src/skills/followup/lib/item-status.ts";
import {
  readRun,
  recordVerdict,
  type RunFile,
  startRun,
} from "../../../../packages/harness/src/skills/followup/lib/run.ts";
import {
  renderSettled,
  settle,
} from "../../../../packages/harness/src/skills/followup/lib/settle.ts";
import { factsOf, repository, runScript } from "./helpers.ts";
import { itemOf } from "../../../../packages/harness/src/skills/followup/lib/facts.ts";
import {
  boardAnswer,
  conn,
  gitHub,
  issueNode,
  oneIssue,
  writes,
} from "../../../../plugin/shared/__tests__/tracker/github-fixtures.ts";

const LIVE_CHECK = "Run the live check on a dispatch host after the release";

const ONE_STEP: Facts["outOfTree"] = {
  declared: true,
  steps: [{ text: LIVE_CHECK, done: false }],
};

function input(over: Partial<ItemInput> = {}): ItemInput {
  return {
    key: "ENG-12",
    labels: [],
    manualOpsLabel: "manual-ops",
    outOfTree: ONE_STEP,
    policy: { state: "done", closer: null },
    ...over,
  };
}

/**
 * The open items a merge leaves for its one unchecked step: the merged item
 * when its plan keeps it open, and one filed item per step when the plan
 * files them.
 */
function openItemsFor(plans: ReturnType<typeof planItems>): string[] {
  const kept = plans.filter((p) => p.open).map((p) => p.key);
  const filed = plans.some((p) => p.fileSteps)
    ? ONE_STEP.steps.filter((s) => !s.done).map((s) => `filed: ${s.text}`)
    : [];
  return [...kept, ...filed];
}

describe("a merged item's plan", () => {
  test("only a writable manual-operations item can host the steps", () => {
    const plans = planItems([
      input({ labels: ["manual-ops"], archived: true }),
      input({ key: "ENG-13", labels: ["manual-ops"] }),
    ]);
    expect(plans).toMatchObject([
      {
        key: "ENG-12",
        stepsHome: "none",
        fileSteps: false,
        archivedChecklist: true,
      },
      {
        key: "ENG-13",
        stepsHome: "item",
        fileSteps: false,
        waitsOn: [LIVE_CHECK],
      },
    ]);
  });

  test("an unchecked out-of-tree step is filed on its own and the closed item stays done, never reopened", () => {
    const plan = planItem(input());
    expect(plan).toMatchObject({
      state: "done",
      open: false,
      stepsHome: "own-items",
      fileSteps: true,
      closing: null,
    });
    expect(openItemsFor([plan])).toEqual([`filed: ${LIVE_CHECK}`]);
  });

  test("a manual-ops item is the steps' home: it parks in ops_pending and nothing else is filed", () => {
    const plan = planItem(
      input({
        labels: ["area:dispatch", "Manual-Ops"],
        policy: { state: "done", closer: "the release lead" },
      }),
    );
    expect(plan).toMatchObject({
      state: "ops_pending",
      open: true,
      stepsHome: "item",
      fileSteps: false,
      waitsOn: [LIVE_CHECK],
    });
    expect(plan.closing).toContain("the release lead closes this item");
    expect(openItemsFor([plan])).toEqual(["ENG-12"]);
  });

  test("a manual-ops item with no out-of-tree step waits on its operator checklist, closed by a person when no closer is set", () => {
    const plan = planItem(
      input({
        labels: ["manual-ops"],
        outOfTree: { declared: true, steps: [] },
      }),
    );
    expect(plan.waitsOn).toEqual(["its operator checklist"]);
    expect(plan.closing).toStartWith("A person closes this item");
  });

  test("a checked step is owed by nobody", () => {
    const plan = planItem(
      input({
        outOfTree: {
          declared: true,
          steps: [{ text: LIVE_CHECK, done: true }],
        },
      }),
    );
    expect(plan).toMatchObject({
      state: "done",
      stepsHome: "none",
      fileSteps: false,
    });
  });

  test("a repository that stops short of done leaves the item open with its closer", () => {
    const plan = planItem(
      input({
        outOfTree: { declared: true, steps: [] },
        policy: { state: "in_review", closer: "QA" },
      }),
    );
    expect(plan).toMatchObject({ state: "in_review", open: true });
    expect(plan.closing).toBe(
      "QA closes this item once its completion is verified.",
    );
  });

  test("in a batch, a manual-ops item holds the steps and the others file none", () => {
    const plans = planItems([
      input({ key: "ENG-12" }),
      input({ key: "ENG-13", labels: ["manual-ops"] }),
    ]);
    expect(plans.map((p) => [p.key, p.state, p.fileSteps])).toEqual([
      ["ENG-12", "done", false],
      ["ENG-13", "ops_pending", false],
    ]);
    expect(openItemsFor(plans)).toEqual(["ENG-13"]);
  });

  test("in a batch with two manual-ops items, the steps live in the first only", () => {
    const plans = planItems([
      input({ key: "ENG-12", labels: ["manual-ops"] }),
      input({ key: "ENG-13", labels: ["manual-ops"] }),
    ]);
    expect(plans.map((p) => [p.key, p.state, p.stepsHome, p.waitsOn])).toEqual([
      ["ENG-12", "ops_pending", "item", [LIVE_CHECK]],
      ["ENG-13", "ops_pending", "none", ["its operator checklist"]],
    ]);
    expect(plans.some((p) => p.fileSteps)).toBe(false);
  });
});

test("a refs-policy batch plans every referenced item", () => {
  const read = itemOf(
    {
      issue_tracker: { adapter: "linear", team: "ENG" },
      pull_requests: { issue_link: "refs" },
    },
    "Refs: ENG-12, ENG-13",
    "eng-12-batch",
  );
  expect(read.items).toEqual([
    { key: "ENG-12", source: "description" },
    { key: "ENG-13", source: "description" },
  ]);
});

function runOf(facts: Facts = factsOf({ outOfTree: ONE_STEP })): RunFile {
  return {
    schema: 1,
    pr: facts.pr,
    startedAt: "2026-11-16T00:00:00.000Z",
    facts,
    arms: planArms({
      mode: facts.mode,
      changelog: false,
      orca: false,
      off: [],
    }),
    verdicts: {},
    marker: 42,
  };
}

function allSettled(run: RunFile): RunFile {
  let current = run;
  for (const arm of run.arms.apply) {
    const recorded = recordVerdict(current, arm, "owed", `${arm}: done`, []);
    if (!recorded.ok) throw new Error(recorded.failure.reason);
    current = recorded.value;
  }
  return current;
}

describe("the run's item plans", () => {
  const policy = { state: "done" as const, closer: null };

  test("every item the merge closes is planned in one call, each once", () => {
    const run = runOf(
      factsOf({
        items: [
          { key: "ENG-12", source: "description" },
          { key: "ENG-13", source: "description" },
        ],
      }),
    );
    const missing = withItemPlans(
      run,
      [{ key: "ENG-12", labels: [] }],
      "manual-ops",
      policy,
    );
    expect(missing.ok).toBe(false);
    if (!missing.ok)
      expect(missing.failure.reason).toContain("missing: ENG-13");
    const foreign = withItemPlans(
      run,
      [
        { key: "ENG-12", labels: [] },
        { key: "ENG-13", labels: [] },
        { key: "ENG-99", labels: [] },
      ],
      "manual-ops",
      policy,
    );
    expect(foreign.ok).toBe(false);
    if (!foreign.ok)
      expect(foreign.failure.reason).toContain(
        "not closed by this merge: ENG-99",
      );
  });

  test("settle refuses a merge whose items have no plan", () => {
    const refused = settle(allSettled(runOf()));
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.failure.code).toBe("unsettled");
      expect(refused.failure.reason).toContain("no item plan for ENG-12");
    }
  });

  test("a preview, and a run that could not read its items, need no plan", () => {
    expect(settle(allSettled(runOf(factsOf({ mode: "preview" })))).ok).toBe(
      true,
    );
    expect(settle(allSettled(runOf(factsOf({ itemRead: false })))).ok).toBe(
      true,
    );
  });

  test("the report lists a merged item left open, with its state, what it waits on and who closes it", () => {
    const planned = withItemPlans(
      allSettled(runOf()),
      [{ key: "ENG-12", labels: ["manual-ops"] }],
      "manual-ops",
      { state: "done", closer: "the release lead" },
    );
    if (!planned.ok) throw new Error(planned.failure.reason);
    const answer = settle(planned.value.run);
    if (!answer.ok) throw new Error(answer.failure.reason);
    expect(answer.value.leftOpen).toEqual([
      {
        key: "ENG-12",
        state: "ops_pending",
        waitsOn: [LIVE_CHECK],
        closing:
          "the release lead closes this item once every step it waits on is recorded done.",
      },
    ]);
    const text = renderSettled(answer.value);
    expect(text).toContain("Merged items left open");
    expect(text).toContain(
      `- ENG-12: left open in ops_pending, waiting on ${LIVE_CHECK}.`,
    );
  });

  test("an item that ends done is not listed as left open", () => {
    const planned = withItemPlans(
      allSettled(runOf()),
      [{ key: "ENG-12", labels: [] }],
      "manual-ops",
      { state: "done", closer: null },
    );
    if (!planned.ok) throw new Error(planned.failure.reason);
    const answer = settle(planned.value.run);
    if (!answer.ok) throw new Error(answer.failure.reason);
    expect(answer.value.leftOpen).toEqual([]);
    expect(renderSettled(answer.value)).not.toContain("left open");
  });
});

describe("followup.ts item", () => {
  /** A scratch repository with a started run of PR 7 closing ENG-12. */
  function started(config: string) {
    const root = repository({ ".config/jig.yaml": config });
    startRun(
      root,
      factsOf({ outOfTree: ONE_STEP }),
      planArms({ mode: "post-merge", changelog: false, orca: false, off: [] }),
    );
    return root;
  }

  function issueFile(root: string, labels: string[]): string {
    const path = join(root, "issue.json");
    writeFileSync(
      path,
      JSON.stringify({
        found: true,
        identifier: "ENG-12",
        labels,
        archivedAt: null,
      }),
    );
    return path;
  }

  test("plans the item from its labels and the repository's manual-ops label, and keeps the plan in the run", () => {
    const root = started(
      "issue_tracker:\n  labels:\n    manual_ops: ops-step\n",
    );
    const run = runScript(root, ["item", issueFile(root, ["ops-step"])]);
    expectSpawnExit(run, 0);
    const plans = JSON.parse(run.stdout);
    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({
      key: "ENG-12",
      state: "ops_pending",
      fileSteps: false,
    });
    const kept = readRun(root, 7);
    expect(kept.ok && kept.value.items?.["ENG-12"]?.state).toBe("ops_pending");
  });

  test("an item without the label ends done and its step is filed apart", () => {
    const root = started("");
    const run = runScript(root, ["item", issueFile(root, ["manual-ops-x"])]);
    expectSpawnExit(run, 0);
    expect(JSON.parse(run.stdout)[0]).toMatchObject({
      state: "done",
      open: false,
      fileSteps: true,
    });
  });

  test("replans a refused close before the merge's steps are filed", () => {
    const root = started("");
    const issue = issueFile(root, []);
    const initial = runScript(root, ["item", issue]);
    expectSpawnExit(initial, 0);
    expect(JSON.parse(initial.stdout)[0]).toMatchObject({
      state: "done",
      fileSteps: true,
    });

    const refusal = join(root, "refusal.json");
    writeFileSync(
      refusal,
      JSON.stringify({
        issue: "ENG-12",
        state: "done",
        refused: "The issue still owes an operator step",
        moveTo: "ops_pending",
        steps: ["Rotate the key"],
      }),
    );
    const revised = runScript(root, [
      "item",
      issue,
      "--operator-refusal",
      refusal,
    ]);
    expectSpawnExit(revised, 0);
    const plan = JSON.parse(revised.stdout)[0];
    expect(plan).toMatchObject({
      state: "ops_pending",
      open: true,
      stepsHome: "item",
      fileSteps: false,
      waitsOn: [LIVE_CHECK, "Rotate the key"],
      closing: expect.stringContaining("every step"),
    });
    const kept = readRun(root, 7);
    expect(kept.ok && kept.value.items?.["ENG-12"]).toEqual(plan);
  });

  test("an issue file with no label list is refused", () => {
    const root = started("");
    const path = join(root, "issue.json");
    writeFileSync(path, JSON.stringify({ found: true, identifier: "ENG-12" }));
    const run = runScript(root, ["item", path]);
    expectSpawnExit(run, 2);
    expect(run.stderr).toContain("no readable label list");
  });

  test("only GitHub Issues in label mode schedules clearStateLabels on a closed issue; Projects, Linear and Jira stay untouched", async () => {
    const boardUrl = "https://github.com/orgs/acme/projects/7";
    const { t, calls } = gitHub(
      (c) => {
        if (c.op === "TrackerIssue")
          return oneIssue(
            issueNode({
              number: 2080,
              labels: ["area:tracker"],
              state: "CLOSED",
              stateReason: "COMPLETED",
              status: "In Progress",
              extra: { subIssues: conn([]) },
            }),
          );
        if (c.op === "TrackerBoard")
          return boardAnswer("Todo", "In Progress", "Done");
        return {};
      },
      {
        issue_tracker: {
          github: { states_from: "project", project: boardUrl },
        },
      },
    );
    const read = await t.getIssue("#2080");
    expect(read).not.toBeNull();

    const makeRepo = (config: string, key: string) => {
      const root = repository({ ".config/jig.yaml": config });
      startRun(
        root,
        factsOf({
          items: [{ key, source: "description" }],
          outOfTree: { declared: true, steps: [] },
        }),
        planArms({
          mode: "post-merge",
          changelog: false,
          orca: false,
          off: [],
        }),
      );
      return root;
    };

    const projectsRoot = makeRepo(
      `issue_tracker:\n  github:\n    states_from: project\n    project: ${boardUrl}\n`,
      "#2080",
    );
    const projectsIssue = join(projectsRoot, "issue.json");
    writeFileSync(projectsIssue, JSON.stringify({ found: true, ...read }));
    const projectsRun = runScript(projectsRoot, ["item", projectsIssue]);
    expectSpawnExit(projectsRun, 0);
    const [projectsPlan] = JSON.parse(projectsRun.stdout);
    expect(projectsPlan.clearStateLabels).toBeUndefined();
    // Following SKILL.md: only transition an already-closed item when clearStateLabels is set.
    if (projectsPlan.clearStateLabels) await t.transition("#2080", "done");
    expect(writes(calls)).toEqual([]);

    for (const [config, key] of [
      ["issue_tracker:\n  adapter: linear\n  team: ENG\n", input().key],
      [
        "issue_tracker:\n  adapter: jira\n  team: ENG\n  jira:\n    site: https://example.atlassian.net\n",
        input().key,
      ],
    ] as const) {
      const otherRoot = makeRepo(config, key);
      const otherIssue = join(otherRoot, "issue.json");
      writeFileSync(
        otherIssue,
        JSON.stringify({
          found: true,
          identifier: key,
          state: { name: "Done", type: "completed" },
          labels: [],
          archivedAt: null,
        }),
      );
      const otherRun = runScript(otherRoot, ["item", otherIssue]);
      expectSpawnExit(otherRun, 0);
      expect(JSON.parse(otherRun.stdout)[0].clearStateLabels).toBeUndefined();
    }

    const labelsRoot = makeRepo(
      "issue_tracker:\n  states:\n    in_progress: state:in-progress\n",
      "#2080",
    );
    const labelsIssue = join(labelsRoot, "issue.json");
    writeFileSync(labelsIssue, JSON.stringify({ found: true, ...read }));
    const labelsRun = runScript(labelsRoot, ["item", labelsIssue]);
    expectSpawnExit(labelsRun, 0);
    expect(JSON.parse(labelsRun.stdout)[0].clearStateLabels).toBe(true);
  });
});

test("accepts adapters without archive status and rejects malformed archive times", () => {
  expect(issueOf({ identifier: "ENG-12", labels: [] }, "item.json")).toEqual({
    ok: true,
    value: { key: "ENG-12", labels: [] },
  });
  for (const archivedAt of [true, "unknown", ""]) {
    const read = issueOf(
      { identifier: "ENG-12", labels: [], archivedAt },
      "item.json",
    );
    expect(read.ok).toBe(false);
    if (!read.ok) expect(read.failure.reason).toContain("ENG-12.archivedAt");
  }
});

test("an already-closed item ending done plans to clear leftover workflow state labels without reopening", () => {
  const read = issueOf(
    {
      found: true,
      identifier: "#2080",
      state: { name: "Done", type: "completed" },
      labels: ["area:tracker"],
      archivedAt: null,
    },
    "issue.json",
  );
  expect(read).toEqual({
    ok: true,
    value: { key: "#2080", labels: ["area:tracker"], closed: true },
  });
  const plan = planItem(
    input({
      key: "#2080",
      closed: true,
      stateLabels: true,
      outOfTree: { declared: true, steps: [] },
    }),
  );
  expect(plan).toMatchObject({
    key: "#2080",
    state: "done",
    open: false,
    clearStateLabels: true,
  });
  expect(plan.reason).toContain("already closed");
  expect(plan.reason).toContain("leftover workflow state labels");
  expect(plan.reason).toContain("without reopening");
  expect(
    planItem(
      input({
        key: "#2080",
        closed: true,
        stateLabels: false,
        outOfTree: { declared: true, steps: [] },
      }),
    ).clearStateLabels,
  ).toBeUndefined();
});

test("an item closed as canceled or duplicate is not planned for the label-clearing done transition", () => {
  for (const type of ["canceled", "duplicate"]) {
    const read = issueOf(
      {
        found: true,
        identifier: "#2081",
        state: { name: "Closed", type },
        labels: ["state:in-progress"],
        archivedAt: null,
      },
      "issue.json",
    );
    expect(read).toEqual({
      ok: true,
      value: { key: "#2081", labels: ["state:in-progress"] },
    });
  }
});
