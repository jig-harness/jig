/**
 * The planner against the real Jira adapter, over a fake transport that
 * answers in Jira Cloud's REST shapes from a stateful in-memory project
 * (`adapter-jira-fixtures.ts`): reading an epic into a snapshot, applying a
 * changeset (link writes and removals, priorities, a closure with its reason,
 * the epic's description as ADF), the second run that changes nothing, the
 * drift stop and the partial apply.
 */
import { describe, expect, it } from "bun:test";
import { adfToMarkdown } from "../../../../packages/harness/src/shared/tracker/jira/adf.ts";
import { readExecutionPlan } from "../../../../packages/harness/src/shared/pickup/execution-plan.ts";
import {
  DriftError,
  PartialApplyError,
  applyPlan,
} from "../../../../packages/harness/src/skills/plan-epic/lib/apply.ts";
import { failure } from "../../../../packages/harness/src/skills/plan-epic/lib/failure.ts";
import { lint } from "../../../../packages/harness/src/skills/plan-epic/lib/lint.ts";
import type { Plan } from "../../../../packages/harness/src/skills/plan-epic/lib/model.ts";
import {
  liveRenderHash,
  readStamp,
} from "../../../../packages/harness/src/skills/plan-epic/lib/render.ts";
import { DEFAULT_SCOPE } from "../../../../packages/harness/src/skills/plan-epic/lib/settings.ts";
import {
  fetchSnapshot,
  listOpenEpics,
  type ReadContext,
  snapshotSettings,
} from "../../../../packages/harness/src/skills/plan-epic/lib/tracker-read.ts";
import { main as sweepMain } from "../../../../packages/harness/src/skills/plan-epic/sweep.ts";
import { JiraSite, jiraOver } from "./adapter-jira-fixtures.ts";
import { plan } from "./fixtures.ts";

const NOW = () => Date.parse("2026-09-26T00:00:00Z");
const LABELS = { epic: "epic", hitl: "hitl", manualOps: "manual-ops" };
const BROWSE = "https://example.atlassian.net/browse";

/** The link types a repository configures: Jira's own `Blocks`, or a type read the other way round. */
const LINK_TYPES = {
  blocks: {
    type: "Blocks",
    inverted: false,
    overlay: undefined,
  },
  inverted: {
    type: "Precedes",
    inverted: true,
    overlay: {
      issue_tracker: {
        jira: {
          link_types: { blocks: [{ name: "Precedes", inverted: true }] },
        },
      },
    },
  },
} as const;

/**
 * ENG-1 with children ENG-2 (large), ENG-3, ENG-4 and ENG-5 (medium); ENG-8
 * open and ENG-9 canceled outside it; a stale blocker (ENG-9 blocks ENG-3)
 * and a live one the plan reverses (ENG-3 blocks ENG-2).
 */
function project(linkType: (typeof LINK_TYPES)[keyof typeof LINK_TYPES]) {
  const site: JiraSite = new JiraSite()
    .add("ENG-1", {
      type: "Epic",
      labels: ["epic"],
      priority: "High",
      description: "## Outcome\n\n- ship it",
    })
    .add("ENG-2", { parent: "ENG-1", size: "large" })
    .add("ENG-3", { parent: "ENG-1" })
    .add("ENG-4", { parent: "ENG-1" })
    .add("ENG-5", { parent: "ENG-1", size: "medium" })
    .add("ENG-8", { priority: "Low" })
    .add("ENG-9", { status: "Canceled" });
  site.issue("ENG-9").resolution = "Won't Do";
  site.block("ENG-9", "ENG-3", linkType.type, linkType.inverted);
  site.block("ENG-3", "ENG-2", linkType.type, linkType.inverted);
  const { tracker } = jiraOver(site, linkType.overlay ?? {});
  const ctx: ReadContext = {
    settings: snapshotSettings(tracker, LABELS, "execution-plan-v1"),
  };
  return { site, tracker, ctx };
}

/** ENG-2 before ENG-3 (reversing the live blocker), ENG-8 before ENG-5, ENG-4 a duplicate of ENG-2. */
const thePlan: Plan = plan({
  edges: [
    { from: "ENG-2", to: "ENG-3", kind: "dependency", reason: "needs the API" },
    {
      from: "ENG-8",
      to: "ENG-5",
      kind: "dependency",
      reason: "needs the contract",
    },
    {
      from: "ENG-2",
      to: "ENG-5",
      kind: "conflict",
      reason: "same module | smaller first",
    },
  ],
  lanes: [{ name: "backend", issues: ["ENG-2", "ENG-3", "ENG-5"] }],
  closures: [
    {
      issue: "ENG-4",
      as: "duplicate",
      duplicateOf: "ENG-2",
      reason: "same scope",
    },
  ],
});

const blocksOf = (site: JiraSite) =>
  site.links
    .map((l) => ({ ...l }))
    .filter((l) => l.type === "Blocks" || l.type === "Precedes");

describe("reading an epic through the Jira adapter", () => {
  it("reads children, facets, relations both ways and the outside blockers", async () => {
    const { site, tracker, ctx } = project(LINK_TYPES.blocks);
    site.block("ENG-8", "ENG-5");
    const snap = await fetchSnapshot(tracker, "ENG-1", ctx);
    expect(snap.tracker).toEqual({ adapter: "jira", team: "ENG" });
    // Jira renders no Mermaid diagram.
    expect(snap.settings.mermaid).toBe(false);
    expect(snap.epic).toMatchObject({
      identifier: "ENG-1",
      priority: 2,
      url: `${BROWSE}/ENG-1`,
      labels: ["epic"],
    });
    expect(snap.children.map((c) => c.identifier)).toEqual([
      "ENG-2",
      "ENG-3",
      "ENG-4",
      "ENG-5",
    ]);
    const byKey = new Map(snap.children.map((c) => [c.identifier, c]));
    // Priority names are numbered by the adapter, size comes from the Size field.
    expect(byKey.get("ENG-2")).toMatchObject({ priority: 3, size: "large" });
    expect(byKey.get("ENG-5")).toMatchObject({ priority: 3, size: "medium" });
    expect(byKey.get("ENG-3")?.size).toBe("small");
    // ENG-3 blocks ENG-2: seen from both children.
    expect(
      byKey.get("ENG-3")?.relations.map((r) => [r.type, r.other.identifier]),
    ).toEqual([["blocks", "ENG-2"]]);
    expect(
      byKey
        .get("ENG-2")
        ?.inverseRelations.map((r) => [r.type, r.other.identifier]),
    ).toEqual([["blocks", "ENG-3"]]);
    // A blocker outside the epic carries its own state and priority.
    expect(byKey.get("ENG-5")?.inverseRelations[0]?.other).toMatchObject({
      identifier: "ENG-8",
      priority: 4,
      state: { name: "To Do", type: "unstarted" },
    });
    expect(byKey.get("ENG-3")?.inverseRelations[0]?.other).toMatchObject({
      identifier: "ENG-9",
      state: { name: "Canceled", type: "canceled" },
    });
    // The planner added no request of its own: reads only, and none after the walk.
    expect(site.writes).toEqual([]);
    expect(
      site.calls.every((c) => c.method === "GET" || c.path === "search/jql"),
    ).toBe(true);
  });

  it("reads a link type configured the other way round as the same relations", async () => {
    const { tracker, ctx } = project(LINK_TYPES.inverted);
    const snap = await fetchSnapshot(tracker, "ENG-1", ctx);
    const three = snap.children.find((c) => c.identifier === "ENG-3");
    expect(three?.relations.map((r) => [r.type, r.other.identifier])).toEqual([
      ["blocks", "ENG-2"],
    ]);
    expect(
      three?.inverseRelations.map((r) => [r.type, r.other.identifier]),
    ).toEqual([["blocks", "ENG-9"]]);
  });
});

describe.each(Object.entries(LINK_TYPES))(
  "applying a plan through the Jira adapter (%s link type)",
  (_name, linkType) => {
    it("writes links, priorities, the closure and the plan section, in that order, and a second run changes nothing", async () => {
      const { site, tracker, ctx } = project(linkType);
      const first = await applyPlan(tracker, "ENG-1", thePlan, null, ctx, NOW);
      // Without approval only the mechanical rows apply: the canceled
      // issue's stale blocker goes, the outside blocker is wired. The
      // conflict edge ENG-2>ENG-5 is no link: it stays in the plan.
      expect(first.applied.map((r) => r.key)).toEqual([
        "edge-:ENG-9>ENG-3",
        "edge+:ENG-8>ENG-5",
      ]);
      expect(first.pendingApproval.length).toBeGreaterThan(0);
      expect(first.residue).toEqual([]);
      expect(site.writes).toEqual([
        expect.stringMatching(/^DELETE issueLink\/l\d+$/),
        "POST issueLink",
        "POST issue/ENG-1/comment",
      ]);

      const second = await applyPlan(
        tracker,
        "ENG-1",
        thePlan,
        first.digest,
        ctx,
        NOW,
      );
      expect(second.residue).toEqual([]);
      expect(second.auditCommentError).toBeNull();
      expect(second.applied.map((r) => r.key)).toEqual([
        "edge-:ENG-3>ENG-2",
        "edge+:ENG-2>ENG-3",
        "prio:ENG-2:3>2",
        "prio:ENG-5:3>2",
        "close:ENG-4:duplicate:ENG-2",
        expect.stringMatching(/^render:/),
      ]);

      // The links the plan wants, and no other.
      const held = blocksOf(site)
        .map((l) =>
          linkType.inverted ? `${l.to}>${l.from}` : `${l.from}>${l.to}`,
        )
        .sort();
      expect(held).toEqual(["ENG-2>ENG-3", "ENG-8>ENG-5"]);
      // Priorities written as the site's names.
      expect(site.issue("ENG-2").priority).toBe("High");
      // ENG-5 joins the critical path through the conflict edge; ENG-3 stays off it.
      expect(site.issue("ENG-5").priority).toBe("High");
      expect(site.issue("ENG-3").priority).toBe("Medium");
      // The closure: reason comment, duplicate link, transition with a resolution.
      expect(site.issue("ENG-4")).toMatchObject({
        status: "Duplicate",
      });
      expect(site.links).toContainEqual(
        expect.objectContaining({
          type: "Duplicate",
          from: "ENG-4",
          to: "ENG-2",
        }),
      );
      const reason = (site.comments.get("ENG-4") ?? [])
        .map(adfToMarkdown)
        .join("\n");
      expect(reason).toContain("Closed as **Duplicate**");
      expect(reason).toContain("same scope");

      // Write order of the second run: relations, priorities, closure, description last.
      const writes = site.writes.slice(3);
      const at = (re: RegExp) => writes.findIndex((w) => re.test(w));
      expect(at(/^DELETE issueLink/)).toBe(0);
      expect(at(/^POST issueLink/)).toBe(1);
      expect(at(/^PUT issue\/ENG-2$/)).toBeLessThan(at(/comment$/));
      expect(at(/^POST issue\/ENG-4\/comment$/)).toBeLessThan(
        at(/^POST issue\/ENG-4\/transitions$/),
      );
      expect(at(/^PUT issue\/ENG-1$/)).toBeGreaterThan(
        at(/^POST issue\/ENG-4\/transitions$/),
      );
      expect(writes.at(-1)).toBe("POST issue/ENG-1/comment");

      // The plan section the adapter wrote as ADF and reads back as Markdown.
      const description = adfToMarkdown(site.issue("ENG-1").description);
      expect(description).toContain("## Outcome");
      expect(description).toContain("## Execution Plan");
      expect(description).not.toContain("Execution graph");
      expect(description).not.toContain("```mermaid");
      expect(description).toContain("### Steps");
      expect(description).toContain(`[ENG-2](${BROWSE}/ENG-2)`);
      // The ADF round trip rewrites the table's delimiter row; the stamp's
      // hash of the body still verifies against what the site returns.
      expect(readStamp(description)).not.toBeNull();
      expect(liveRenderHash(description)).toBe(
        readStamp(description)?.render ?? "none",
      );
      const block = readExecutionPlan(description);
      expect(block?.epic).toBe("ENG-1");
      expect(block?.edges.map((e) => `${e.from}>${e.to}`).sort()).toEqual([
        "ENG-2>ENG-3",
        "ENG-2>ENG-5",
        "ENG-8>ENG-5",
      ]);

      // A third run reads the site as it now is and writes nothing.
      const before = site.writes.length;
      const third = await applyPlan(tracker, "ENG-1", thePlan, null, ctx, NOW);
      expect(third.applied).toEqual([]);
      expect(third.pendingApproval).toEqual([]);
      expect(third.residue).toEqual([]);
      expect(site.writes.length).toBe(before);
      const snap = await fetchSnapshot(tracker, "ENG-1", ctx);
      expect(lint(snap, { nowMs: NOW() }).map((f) => f.code)).not.toContain(
        "plan-stale",
      );
    });
  },
);

describe("stopping on the Jira adapter", () => {
  it("stops when a person changes a priority between the read and a write, writing nothing further", async () => {
    const { site, tracker, ctx } = project(LINK_TYPES.blocks);
    const proposal = await applyPlan(tracker, "ENG-1", thePlan, null, ctx, NOW);
    // After ENG-2's priority is written, someone lowers ENG-5's.
    site.onRequest = (call, s) => {
      if (call.route === "PUT issue/ENG-2") s.issue("ENG-5").priority = "Low";
    };
    const error = await applyPlan(
      tracker,
      "ENG-1",
      thePlan,
      proposal.digest,
      ctx,
      NOW,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PartialApplyError);
    const stopped = error as PartialApplyError;
    expect(stopped.cause).toBeInstanceOf(DriftError);
    expect(stopped.applied.map((r) => r.key)).toEqual([
      "edge-:ENG-3>ENG-2",
      "edge+:ENG-2>ENG-3",
      "prio:ENG-2:3>2",
    ]);
    expect(failure(error).code).toBe(3);
    // The closure and the description were never written.
    expect(site.issue("ENG-4").status).toBe("To Do");
    expect(site.writes.some((w) => w === "PUT issue/ENG-1")).toBe(false);
    // The audit comment still reports what landed.
    expect(site.comments.get("ENG-1")?.length).toBe(2);
  });

  it("stops on a failed transition with the rows that landed, and the comment still posts", async () => {
    const { site, tracker, ctx } = project(LINK_TYPES.blocks);
    const proposal = await applyPlan(tracker, "ENG-1", thePlan, null, ctx, NOW);
    site.onRequest = (call) => {
      if (call.route === "POST issue/ENG-4/transitions")
        throw new Error("Jira is unavailable");
    };
    const error = await applyPlan(
      tracker,
      "ENG-1",
      thePlan,
      proposal.digest,
      ctx,
      NOW,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PartialApplyError);
    expect((error as PartialApplyError).applied.map((r) => r.key)).toEqual([
      "edge-:ENG-3>ENG-2",
      "edge+:ENG-2>ENG-3",
      "prio:ENG-2:3>2",
      "prio:ENG-5:3>2",
    ]);
    expect(failure(error).code).toBe(4);
    expect(site.issue("ENG-4").status).toBe("To Do");
    expect(site.comments.get("ENG-1")?.length).toBe(2);
  });
});

describe("sweeping through the Jira adapter", () => {
  it("lists the open epics of the project and ranks their plans", async () => {
    const { site, tracker, ctx } = project(LINK_TYPES.blocks);
    site
      .add("ENG-20", { type: "Epic", labels: ["epic"] })
      .add("ENG-21", { parent: "ENG-20" })
      .add("ENG-22", { parent: "ENG-20" })
      .add("ENG-30", { type: "Epic", labels: ["epic"], status: "Done" });
    const epics = await listOpenEpics(tracker, ctx.settings);
    expect(epics.map((epic) => epic.identifier)).toEqual(["ENG-1", "ENG-20"]);
    const lines: string[] = [];
    const code = await sweepMain(
      ["--format", "json"],
      (line) => lines.push(line),
      {
        tracker: () => tracker,
        settings: () => ({
          opsCheckCommand: null,
          maxPlanAgeDays: 30,
          scope: DEFAULT_SCOPE,
        }),
        normalizeKey: (k) => k,
        readContext: () => ctx,
        nowMs: NOW,
      },
    );
    expect(code).toBe(0);
    const ranked = JSON.parse(lines.join("\n")) as Array<{
      identifier: string;
      planStatus: string;
    }>;
    expect(ranked.map((e) => [e.identifier, e.planStatus])).toEqual([
      ["ENG-1", "missing"],
      ["ENG-20", "missing"],
    ]);
  });

  it("refuses an epic label the project does not have", async () => {
    const site = new JiraSite().add("ENG-1", {});
    const { tracker } = jiraOver(site);
    const settings = snapshotSettings(tracker, LABELS, "execution-plan-v1");
    await expect(listOpenEpics(tracker, settings)).rejects.toThrow();
  });
});
