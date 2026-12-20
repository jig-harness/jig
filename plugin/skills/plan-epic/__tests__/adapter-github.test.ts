/**
 * The planner against the real GitHub Issues adapter: every read and write
 * of a snapshot and an apply goes through the adapter's own GraphQL
 * operations, answered by a small in-memory repository in GitHub's response
 * shape (`adapter-github-fixtures.ts`).
 */
import { describe, expect, it } from "bun:test";
import { writes } from "../../../shared/__tests__/tracker/github-fixtures.ts";
import {
  applyPlan,
  DriftError,
  PartialApplyError,
} from "../scripts/lib/apply.ts";
import { lint } from "../scripts/lib/lint.ts";
import { fetchSnapshot, listOpenEpics } from "../scripts/lib/tracker-read.ts";
import { plan } from "./fixtures.ts";
import {
  GitHubRepo,
  githubOverRepo,
  repoIssue,
} from "./adapter-github-fixtures.ts";

const now = () => Date.parse("2026-09-26T00:00:00Z");

/** Epic #1 with children #2 (large), #3, #4; #5 canceled and #9 open outside it. */
function repository(): GitHubRepo {
  const repo = new GitHubRepo([
    repoIssue(1, {
      title: "Epic",
      labels: ["epic", "priority: high"],
      body: "## Outcome\n\n- ship it",
    }),
    repoIssue(2, { parent: 1, labels: ["large", "priority: medium"] }),
    repoIssue(3, { parent: 1, labels: ["small", "priority: medium"] }),
    repoIssue(4, { parent: 1, labels: ["small", "priority: medium"] }),
    repoIssue(5, {
      parent: 1,
      labels: ["small"],
      open: false,
      reason: "NOT_PLANNED",
    }),
    repoIssue(9, { labels: ["medium", "priority: low"] }),
  ]);
  // #3 waits on #5 (canceled, stale), on #9 (outside the epic), and #2 waits on #3.
  repo.get(3).blockedBy.push(5, 9);
  repo.get(2).blockedBy.push(3);
  repo.rewriteMarkdown = (text) => text.replace(/^- /gm, "* ");
  return repo;
}

/** #2 before #3 (reversing the live blocker), #9 kept as an outside blocker, #4 a duplicate of #2. */
const thePlan = plan({
  epic: "#1",
  edges: [
    { from: "#2", to: "#3", kind: "dependency", reason: "needs the API" },
    { from: "#9", to: "#3", kind: "dependency", reason: "shared contract" },
  ],
  lanes: [{ name: "backend", issues: ["#2", "#3"] }],
  closures: [
    { issue: "#4", as: "duplicate", duplicateOf: "#2", reason: "same scope" },
  ],
});

describe("snapshot over the GitHub adapter", () => {
  it("reads the epic, its children, sizes, priorities and relations in both directions", async () => {
    const { tracker, ctx } = githubOverRepo(repository());
    const snap = await fetchSnapshot(tracker, "#1", { ...ctx, nowMs: now() });
    expect(snap.tracker).toEqual({ adapter: "github", team: "acme/app" });
    expect(snap.settings.mermaid).toBe(true);
    expect(snap.epic).toMatchObject({
      identifier: "#1",
      priority: 2,
      labels: ["epic"],
    });
    expect(snap.children.map((c) => c.identifier)).toEqual([
      "#2",
      "#3",
      "#4",
      "#5",
    ]);
    const byKey = new Map(snap.children.map((c) => [c.identifier, c]));
    expect(byKey.get("#2")).toMatchObject({
      size: "large",
      priority: 3,
      url: "https://github.com/acme/app/issues/2",
      state: { name: "Todo", type: "unstarted" },
    });
    expect(byKey.get("#5")?.state).toEqual({
      name: "Canceled",
      type: "canceled",
    });
    // #3 is blocked by #5 and #9 and blocks #2: both directions are read.
    expect(
      byKey.get("#3")?.inverseRelations.map((r) => r.other.identifier),
    ).toEqual(["#5", "#9"]);
    expect(byKey.get("#3")?.relations.map((r) => r.other.identifier)).toEqual([
      "#2",
    ]);
    // The outside blocker is read as an issue of its own.
    const outside = byKey
      .get("#3")
      ?.inverseRelations.find((r) => r.other.identifier === "#9")?.other;
    expect(outside).toMatchObject({
      priority: 4,
      state: { type: "unstarted" },
    });
    expect(lint(snap, { nowMs: now() }).map((f) => f.code)).toContain(
      "blocked-by-canceled",
    );
  });

  it("reads every relation of a child once and its children from the epic's sub-issues", async () => {
    const { tracker, calls, ctx } = githubOverRepo(repository());
    await fetchSnapshot(tracker, "#1", { ...ctx, nowMs: now() });
    expect(writes(calls)).toEqual([]);
    expect(calls.filter((c) => c.op === "TrackerChildren")).toHaveLength(1);
    expect(
      calls.filter(
        (c) => c.op === "TrackerComments" && c.variables.number === 3,
      ),
    ).toHaveLength(1);
  });
});

describe("apply over the GitHub adapter", () => {
  it("writes relations, priorities, the closure and the plan section, then a second apply writes nothing", async () => {
    const repo = repository();
    const { tracker, calls, ctx } = githubOverRepo(repo);
    const first = await applyPlan(tracker, "#1", thePlan, null, ctx, now);
    // Without approval only the stale blocker of a canceled child goes.
    expect(first.applied.map((r) => r.key)).toEqual(["edge-:#5>#3"]);
    expect(writes(calls)).toEqual(["TrackerRemoveBlockedBy", "TrackerComment"]);
    expect(repo.get(3).blockedBy).toEqual([9]);
    expect(first.pendingApproval.length).toBeGreaterThan(0);

    const approved = await applyPlan(
      tracker,
      "#1",
      thePlan,
      first.digest,
      ctx,
      now,
    );
    expect(approved.residue).toEqual([]);
    expect(approved.auditCommentError).toBeNull();

    // Relations: the reversed blocker is gone and the planned one is written.
    expect(repo.get(2).blockedBy).toEqual([]);
    expect(repo.get(3).blockedBy.sort()).toEqual([2, 9]);
    // Priorities through the priority facet's labels: #2 takes the epic's.
    expect(repo.get(2).labels).toContain("priority: high");
    expect(repo.get(2).labels).not.toContain("priority: medium");
    // The closure: a reason comment, the duplicate link, the close.
    expect(repo.get(4)).toMatchObject({
      open: false,
      reason: "DUPLICATE",
      duplicateOf: 2,
    });
    expect(repo.get(4).comments[0]).toContain("same scope");
    // The plan section, in the description after the repository's Markdown rewrite.
    expect(repo.get(1).body).toContain("## Execution Plan");
    expect(repo.get(1).body).toContain("* ship it");
    expect(repo.get(1).comments.at(-1)).toContain("applied");

    const ops = writes(calls);
    for (const op of [
      "TrackerAddBlockedBy",
      "TrackerRemoveBlockedBy",
      "TrackerAddLabels",
      "TrackerRemoveLabels",
      "TrackerClose",
      "TrackerUpdate",
      "TrackerComment",
    ])
      expect(ops).toContain(op);
    const block = calls.find((c) => c.op === "TrackerAddBlockedBy");
    expect(block?.variables).toEqual({
      issueId: "I_3",
      blockingIssueId: "I_2",
    });
    const close = calls.find((c) => c.op === "TrackerClose");
    expect(close?.variables).toEqual({
      issueId: "I_4",
      stateReason: "DUPLICATE",
      duplicateIssueId: "I_2",
    });
    // The description is the last write of the run before its audit comment.
    expect(ops.lastIndexOf("TrackerUpdate")).toBeGreaterThan(
      ops.lastIndexOf("TrackerClose"),
    );

    const before = writes(calls).length;
    const again = await applyPlan(tracker, "#1", thePlan, null, ctx, now);
    expect(again.applied).toEqual([]);
    expect(again.pendingApproval).toEqual([]);
    expect(again.residue).toEqual([]);
    expect(writes(calls).length).toBe(before);
    const snap = await fetchSnapshot(tracker, "#1", { ...ctx, nowMs: now() });
    expect(lint(snap, { nowMs: now() }).map((f) => f.code)).not.toContain(
      "plan-stale",
    );
  });

  it("stops on a change made between the read and a write", async () => {
    const repo = repository();
    const { tracker, ctx } = githubOverRepo(repo);
    const first = await applyPlan(tracker, "#1", thePlan, null, ctx, now);
    const answer = repo.answer;
    // A person moves #3 to Ops Pending after the run read the epic.
    let moved = false;
    repo.answer = (call) => {
      if (call.op === "TrackerAddBlockedBy" && !moved) {
        moved = true;
        repo.get(3).labels.push("Ops Pending");
      }
      return answer(call);
    };
    const stopped = await applyPlan(
      tracker,
      "#1",
      thePlan,
      first.digest,
      ctx,
      now,
    ).catch((error: unknown) => error);
    expect(stopped).toBeInstanceOf(PartialApplyError);
    expect((stopped as PartialApplyError).cause).toBeInstanceOf(DriftError);
    expect((stopped as Error).message).toMatch(/#3 differs/);
    expect(repo.get(1).body).not.toContain("## Execution Plan");
  });
});

describe("sweep over the GitHub adapter", () => {
  it("lists the open epics by the epic label and fails closed on a missing label", async () => {
    const repo = repository();
    const { tracker, ctx } = githubOverRepo(repo);
    expect(await listOpenEpics(tracker, ctx.settings)).toEqual(["#1"]);
    repo.get(1).labels = repo.get(1).labels.filter((l) => l !== "epic");
    repo.labels.delete("epic");
    await expect(listOpenEpics(tracker, ctx.settings)).rejects.toThrow(
      /does not exist|not a label/,
    );
  });
});
