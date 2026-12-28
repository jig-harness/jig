/**
 * The planner against the real Linear adapter: reads and writes go through
 * `linearTracker` over a fake transport that answers each GraphQL operation in
 * Linear's response shape from a small stateful team (`adapter-linear-fixtures.ts`).
 * The snapshot, the changeset, the approval, the writes, the read-backs and the
 * second, no-op run all see one consistent team.
 */

import { describe, expect, it } from "bun:test";
import {
  facetInputs,
  parseTrackerConfig,
} from "../../../../plugin/shared/tracker/config.ts";
import { resolveFacets } from "../../../../plugin/shared/tracker/facets/config.ts";
import { linearTracker } from "../../../../packages/harness/src/shared/tracker/linear.ts";
import {
  applyPlan,
  DriftError,
  PartialApplyError,
} from "../../../../packages/harness/src/skills/plan-epic/lib/apply.ts";
import { computeChangeset } from "../../../../packages/harness/src/skills/plan-epic/lib/changeset.ts";
import { lint } from "../../../../packages/harness/src/skills/plan-epic/lib/lint.ts";
import { computeEpicHealth } from "../../../../packages/harness/src/skills/plan-epic/lib/sweep.ts";
import {
  fetchSnapshot,
  listOpenEpics,
  ShapeError,
  snapshotSettings,
} from "../../../../packages/harness/src/skills/plan-epic/lib/tracker-read.ts";
import { FakeLinear, fakeIssue } from "./adapter-linear-fixtures.ts";
import { normalizeLikeLinear, plan } from "./fixtures.ts";

const NOW = Date.parse("2026-09-26T00:00:00Z");
const config = parseTrackerConfig({
  issue_tracker: { adapter: "linear", team: "ENG" },
});
// The size values come from the repository's label taxonomy.
const TAXONOMY = {
  path: "label-taxonomy.yaml",
  types: ["bug", "feature", "docs", "chore", "infra"],
  sizes: ["xs", "small", "medium", "large", "xl"],
};

function team() {
  const linear = new FakeLinear([
    fakeIssue("ENG-1", {
      priority: 2,
      labels: ["epic"],
      description: "## Outcome\n\n- ship it",
    }),
    fakeIssue("ENG-2", { parent: "ENG-1", labels: ["large"] }),
    fakeIssue("ENG-3", { parent: "ENG-1" }),
    fakeIssue("ENG-4", { parent: "ENG-1" }),
    fakeIssue("ENG-8"),
    fakeIssue("ENG-9", { state: "Canceled" }),
  ]);
  // ENG-9 (canceled, outside the epic) blocks ENG-3: a stale blocker.
  // ENG-3 blocks ENG-2: live, and the plan below reverses it.
  linear.relate("blocks", "ENG-9", "ENG-3").relate("blocks", "ENG-3", "ENG-2");
  linear.rewriteMarkdown = normalizeLikeLinear;
  const tracker = linearTracker({
    team: "ENG",
    states: config.states,
    transport: linear.transport,
    facets: resolveFacets(facetInputs(config), TAXONOMY),
  });
  const ctx = {
    settings: snapshotSettings(tracker, config.labels, "execution-plan-v1"),
  };
  return { linear, tracker, ctx };
}

/** ENG-2 before ENG-3, and ENG-4 closed as a duplicate of ENG-2. */
const thePlan = plan({
  edges: [
    { from: "ENG-2", to: "ENG-3", kind: "dependency", reason: "needs the API" },
  ],
  lanes: [{ name: "backend", issues: ["ENG-2", "ENG-3"] }],
  closures: [
    {
      issue: "ENG-4",
      as: "duplicate",
      duplicateOf: "ENG-2",
      reason: "same scope",
    },
  ],
});

describe("snapshot over the Linear adapter", () => {
  it("reads the epic, every child and each child's relations in both directions", async () => {
    const { linear, tracker, ctx } = team();
    const snap = await fetchSnapshot(tracker, "ENG-1", { ...ctx, nowMs: NOW });

    expect(snap.tracker).toEqual({ adapter: "linear", team: "ENG" });
    expect(snap.settings.mermaid).toBe(true);
    expect(snap.settings.closeStates).toEqual({
      done: "Done",
      canceled: "Canceled",
      duplicate: "Duplicate",
    });
    expect(snap.epic).toMatchObject({
      identifier: "ENG-1",
      priority: 2,
      state: { name: "Todo", type: "unstarted" },
    });
    expect(snap.children.map((c) => c.identifier)).toEqual([
      "ENG-2",
      "ENG-3",
      "ENG-4",
    ]);
    // Priority is Linear's native field; size is read from the size labels.
    const two = snap.children.find((c) => c.identifier === "ENG-2");
    expect(two).toMatchObject({ priority: 3, size: "large" });
    expect(snap.children.find((c) => c.identifier === "ENG-3")?.size).toBe(
      "small",
    );

    // ENG-3 blocks ENG-2 is a relation of ENG-3 and an inverse relation of ENG-2.
    const three = snap.children.find((c) => c.identifier === "ENG-3");
    expect(three?.relations.map((r) => [r.type, r.other.identifier])).toEqual([
      ["blocks", "ENG-2"],
    ]);
    expect(
      two?.inverseRelations.map((r) => [r.type, r.other.identifier]),
    ).toEqual([["blocks", "ENG-3"]]);
    // The blocker outside the epic carries its own state.
    expect(
      three?.inverseRelations.map((r) => [
        r.other.identifier,
        r.other.state.type,
      ]),
    ).toEqual([["ENG-9", "canceled"]]);

    // One listing of the children, the children and the one issue outside
    // the epic read in two batched pool reads, and one relation read per
    // direction per child.
    const ops = linear.seen.map((s) => s.op);
    expect(ops.filter((o) => o === "TrackerChildren")).toHaveLength(1);
    expect(ops.filter((o) => o === "TrackerPoolIssues")).toHaveLength(2);
    expect(ops).not.toContain("TrackerPoolIssue");
    expect(ops.filter((o) => o === "TrackerRelations")).toHaveLength(3);
    expect(ops.filter((o) => o === "TrackerInverseRelations")).toHaveLength(3);
    expect(linear.writes()).toEqual([]);
  });

  it("lints a stale blocker from a canceled issue outside the epic", async () => {
    const { tracker, ctx } = team();
    const snap = await fetchSnapshot(tracker, "ENG-1", { ...ctx, nowMs: NOW });
    expect(
      lint(snap, { nowMs: NOW }).some(
        (f) => f.code === "blocked-by-canceled" && f.issue === "ENG-3",
      ),
    ).toBe(true);
  });

  it("fails closed on an epic that does not exist", async () => {
    const { tracker, ctx } = team();
    await expect(fetchSnapshot(tracker, "ENG-77", ctx)).rejects.toThrow(
      ShapeError,
    );
  });
});

describe("apply over the Linear adapter", () => {
  it("without approval writes only the rows that apply on their own", async () => {
    const { linear, tracker, ctx } = team();
    const result = await applyPlan(
      tracker,
      "ENG-1",
      thePlan,
      null,
      ctx,
      () => NOW,
    );

    expect(result.applied.map((r) => r.key)).toEqual(["edge-:ENG-9>ENG-3"]);
    expect(result.pendingApproval.length).toBeGreaterThan(0);
    expect(result.residue).toEqual([]);
    // The stale relation went through issueRelationDelete, by its own id.
    const removal = linear.seen.find((s) => s.op === "TrackerUnrelate");
    expect(removal?.variables).toEqual({ id: "rel-1" });
    expect(linear.relations.map((r) => `${r.from}>${r.to}`)).toEqual([
      "ENG-3>ENG-2",
    ]);
    expect(linear.issue("ENG-1").description).not.toContain("Execution Plan");
  });

  it("with the approval digest writes relations, priorities, the closure and the description, in that order", async () => {
    const { linear, tracker, ctx } = team();
    const first = await applyPlan(
      tracker,
      "ENG-1",
      thePlan,
      null,
      ctx,
      () => NOW,
    );
    linear.seen.length = 0;

    const second = await applyPlan(
      tracker,
      "ENG-1",
      thePlan,
      first.digest,
      ctx,
      () => NOW,
    );
    expect(second.residue).toEqual([]);
    expect(second.auditCommentError).toBeNull();

    // Relations first (the reversed blocker removed, the planned one written),
    // then priorities, then the closure, the epic's description last.
    const wrote = linear.seen.filter((s) =>
      [
        "TrackerRelate",
        "TrackerUnrelate",
        "TrackerUpdate",
        "TrackerComment",
      ].includes(s.op),
    );
    const sequence = wrote.map((s) => {
      if (s.op === "TrackerUpdate") {
        const input = s.variables.input as Record<string, unknown>;
        return `update ${s.variables.id} ${Object.keys(input).join(",")}`;
      }
      if (s.op === "TrackerRelate") {
        const input = s.variables.input as Record<string, unknown>;
        return `relate ${input.issueId} ${input.type} ${input.relatedIssueId}`;
      }
      if (s.op === "TrackerComment") return `comment ${s.variables.issueId}`;
      return `unrelate ${s.variables.id}`;
    });
    expect(sequence).toEqual([
      "unrelate rel-2",
      "relate uuid-ENG-2 blocks uuid-ENG-3",
      "update uuid-ENG-2 priority",
      "update uuid-ENG-3 priority",
      // The closure: its reason comment, the duplicate relation, the state.
      "comment uuid-ENG-4",
      "relate uuid-ENG-4 duplicate uuid-ENG-2",
      "update uuid-ENG-4 stateId",
      "update uuid-ENG-1 description",
      "comment uuid-ENG-1",
    ]);

    expect(linear.relations.map((r) => `${r.type} ${r.from}>${r.to}`)).toEqual([
      "blocks ENG-2>ENG-3",
      "duplicate ENG-4>ENG-2",
    ]);
    expect(linear.issue("ENG-2").priority).toBe(2);
    expect(linear.issue("ENG-3").priority).toBe(2);
    expect(linear.issue("ENG-4").state).toBe("Duplicate");
    expect(linear.comments.find((c) => c.issue === "ENG-4")?.body).toBe(
      "Closed as **Duplicate** by `/jig:plan-epic` on ENG-1: same scope",
    );
    const description = linear.issue("ENG-1").description;
    expect(description).toContain("## Execution Plan");
    expect(description).toContain("* ship it");
    // Linear's simulated normalisation reflowed the step table on save.
    expect(description).toMatch(/\| ---- \| -+/);
    expect(description).toMatch(/\| 1\s+\|/);
    expect(description).toContain("```execution-plan-v1");
    // The block's edge is the relation just written and read back.
    expect(description).toContain('"from": "ENG-2"');
    // An audit comment on the epic for each run that wrote; the second names the digest.
    const audit = linear.comments.filter((c) => c.issue === "ENG-1");
    expect(audit).toHaveLength(2);
    expect(audit[1]?.body).toContain(`Approval digest: \`${first.digest}\``);
  });

  it("a second apply is a no-op and the plan reads as current", async () => {
    const { linear, tracker, ctx } = team();
    const first = await applyPlan(
      tracker,
      "ENG-1",
      thePlan,
      null,
      ctx,
      () => NOW,
    );
    await applyPlan(tracker, "ENG-1", thePlan, first.digest, ctx, () => NOW);

    linear.seen.length = 0;
    const commentsBefore = linear.comments.filter(
      (c) => c.issue === "ENG-1",
    ).length;
    const third = await applyPlan(
      tracker,
      "ENG-1",
      thePlan,
      null,
      ctx,
      () => NOW,
    );
    expect(third.applied).toEqual([]);
    expect(third.pendingApproval).toEqual([]);
    expect(third.residue).toEqual([]);
    expect(linear.writes()).toEqual([]);
    expect(linear.comments.filter((c) => c.issue === "ENG-1")).toHaveLength(
      commentsBefore,
    );

    const snap = await fetchSnapshot(tracker, "ENG-1", { ...ctx, nowMs: NOW });
    expect(computeChangeset(snap, thePlan, NOW).rows).toEqual([]);
    expect(lint(snap, { nowMs: NOW }).map((f) => f.code)).not.toContain(
      "plan-stale",
    );
  });

  it("stops with what was written when Linear reports a mutation did not succeed", async () => {
    const { linear, tracker, ctx } = team();
    const first = await applyPlan(
      tracker,
      "ENG-1",
      thePlan,
      null,
      ctx,
      () => NOW,
    );
    linear.refuse.add("TrackerRelate");

    const error = await applyPlan(
      tracker,
      "ENG-1",
      thePlan,
      first.digest,
      ctx,
      () => NOW,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PartialApplyError);
    const partial = error as PartialApplyError;
    expect(partial.message).toContain("did not succeed");
    // The removal landed before the relation that failed; nothing after it.
    expect(partial.applied.map((r) => r.key)).toEqual(["edge-:ENG-3>ENG-2"]);
    expect(linear.issue("ENG-3").priority).toBe(3);
    expect(linear.issue("ENG-1").description).not.toContain("Execution Plan");
    // The audit comment still records the row that landed (the first run's is the other).
    const audits = linear.comments.filter((c) => c.issue === "ENG-1");
    expect(audits).toHaveLength(2);
    expect(audits[1]?.body).toContain("edge-:ENG-3>ENG-2");
  });

  it("stops on drift when a person changes a priority between the read and a write", async () => {
    const { linear, tracker, ctx } = team();
    const first = await applyPlan(
      tracker,
      "ENG-1",
      thePlan,
      null,
      ctx,
      () => NOW,
    );
    linear.beforeMutation = (op, variables) => {
      const input = variables.input as { priority?: number } | undefined;
      if (op === "TrackerUpdate" && input?.priority === 2)
        linear.issue("ENG-3").priority = 4;
    };

    const error = await applyPlan(
      tracker,
      "ENG-1",
      thePlan,
      first.digest,
      ctx,
      () => NOW,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PartialApplyError);
    expect((error as PartialApplyError).cause).toBeInstanceOf(DriftError);
    expect(linear.issue("ENG-1").description).not.toContain("Execution Plan");
  });

  it("refuses a stale approval digest without writing anything", async () => {
    const { linear, tracker, ctx } = team();
    await expect(
      applyPlan(tracker, "ENG-1", thePlan, "deadbeef00", ctx, () => NOW),
    ).rejects.toBeInstanceOf(DriftError);
    expect(linear.writes()).toEqual([]);
  });
});

describe("sweep over the Linear adapter", () => {
  it("lists the open epics of the team by the epic label and ranks their plan health", async () => {
    const { linear, tracker, ctx } = team();
    const epics = await listOpenEpics(tracker, ctx.settings);
    expect(epics.map((epic) => epic.identifier)).toEqual(["ENG-1"]);
    const reads = linear.seen.map((s) => s.op);
    expect(reads).toContain("TrackerTeam");
    expect(reads).toContain("TrackerPool");

    const snap = await fetchSnapshot(tracker, "ENG-1", { ...ctx, nowMs: NOW });
    const health = computeEpicHealth(snap, { nowMs: NOW, maxAgeDays: 30 });
    expect(health).toMatchObject({
      identifier: "ENG-1",
      planStatus: "missing",
    });
  });

  it("refuses an empty answer for an epic label the team does not have", async () => {
    const { linear, tracker, ctx } = team();
    linear.issue("ENG-1").labels = [];
    await expect(listOpenEpics(tracker, ctx.settings)).rejects.toThrow(
      /does not exist/,
    );
    expect(linear.seen.map((s) => s.op)).toContain("TrackerLabels");
  });
});
