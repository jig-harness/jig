/** A re-plan starts from the judgment the rendered section recorded, whatever a tracker did to its Markdown. */

import { describe, expect, it } from "bun:test";
import { computeChangeset } from "../../../../packages/harness/src/skills/plan-epic/lib/changeset.ts";
import type { Child } from "../../../../packages/harness/src/skills/plan-epic/lib/model.ts";
import {
  liveRenderHash,
  readStamp,
  recoverPlan,
  renderPlan,
  spliceSection,
} from "../../../../packages/harness/src/skills/plan-epic/lib/render.ts";
import { initPlan } from "../../../../packages/harness/src/skills/plan-epic/plan-epic.ts";
import { block, child, plan, snapshot, stateBy } from "./fixtures.ts";

describe("initPlan recovers a rendered plan (re-plan starts from recorded judgment)", () => {
  it("round-trips intent, lanes, edge reasons, batches and notes through the Markdown rewriting a tracker does", () => {
    const snap = snapshot([child("ENG-2"), child("ENG-3"), child("ENG-4")]);
    block(snap, "ENG-2", "ENG-3");
    const d4 = snap.children.find((c) => c.identifier === "ENG-4") as Child;
    d4.inverseRelations.push({
      type: "blocks",
      other: {
        identifier: "ENG-77",
        title: "t",
        priority: 3,
        state: { name: "Todo", type: "unstarted" },
        labels: [],
      },
    });
    const p = plan({
      intent: "API first, then UI",
      edges: [
        {
          from: "ENG-2",
          to: "ENG-3",
          kind: "conflict",
          reason: "both edit routes.ts — smaller change first",
        },
        {
          from: "ENG-77",
          to: "ENG-4",
          kind: "dependency",
          reason: "upstream contract",
        },
      ],
      lanes: [
        { name: "backend routes", issues: ["ENG-2", "ENG-3"] },
        { name: "docs", issues: ["ENG-4"] },
      ],
      batches: [{ issues: ["ENG-3", "ENG-4"], reason: "same area" }],
      notes: ["ENG-4 waits on another epic"],
    });
    snap.epic.description = spliceSection(
      snap.epic.description,
      renderPlan(snap, p),
    ).description.replace(/^- /gm, "* ");
    expect(initPlan(snap)).toEqual(p);
  });

  it("accepts the table rewrites a tracker applies to a v2 plan", () => {
    const snap = snapshot([
      child("ENG-2", { title: "[AFK] First" }),
      child("ENG-3", { title: "[HITL] Last" }),
      child("ENG-4", { title: "Other first" }),
    ]);
    block(snap, "ENG-2", "ENG-3");
    block(snap, "ENG-4", "ENG-3");
    const p = plan({
      edges: [
        { from: "ENG-2", to: "ENG-3", kind: "dependency", reason: "first" },
        { from: "ENG-4", to: "ENG-3", kind: "dependency", reason: "second" },
      ],
      lanes: [{ name: "work", issues: ["ENG-2", "ENG-4", "ENG-3"] }],
    });
    snap.epic.description = spliceSection(
      snap.epic.description,
      renderPlan(snap, p),
    )
      .description.replace(/^- /gm, "* ")
      .replace("|---|---|---|---|---|---|", "| -- | -- | -- | -- | -- | -- |")
      .replace(/\| \d+[a-z]? \|[^\n]+/g, (row) =>
        row
          .replace(/\\/g, "\\\\")
          .replace(/([[\]])/g, "\\$1")
          .replace(/<br>/g, "&#10;"),
      );
    expect(liveRenderHash(snap.epic.description) ?? undefined).toBe(
      readStamp(snap.epic.description)?.render,
    );
    expect(recoverPlan(snap.epic.description)?.edgeReasons.size).toBe(2);
    expect(initPlan(snap)).toEqual(p);
    expect(
      computeChangeset(snap, p).rows.some((row) => row.op.op === "renderPlan"),
    ).toBe(false);
  });

  it("leaves placeholders — which propose refuses — where nothing was recorded", () => {
    const snap = snapshot([child("ENG-2"), child("ENG-3")]);
    const p = initPlan(snap);
    expect(p.intent.startsWith("TODO")).toBe(true);
    expect(p.lanes).toEqual([
      { name: "TODO — assign by conflict surface", issues: ["ENG-2", "ENG-3"] },
    ]);
  });

  it("excludes a canceled-source blocker — that cleanup is automatic, not a row for the plan to keep", () => {
    const snap = snapshot([
      child("ENG-2"),
      child("ENG-3"),
      child("ENG-9", { state: stateBy("Canceled") }),
    ]);
    block(snap, "ENG-9", "ENG-2"); // canceled source — stale, auto-removed by computeChangeset
    block(snap, "ENG-2", "ENG-3"); // live, kept
    const p = initPlan(snap);
    expect(p.edges.map((e) => `${e.from}>${e.to}`)).toEqual(["ENG-2>ENG-3"]);
  });

  it("round-trips the requested priority override even when the live priority changes", () => {
    const snap = snapshot([child("ENG-2", { priority: 1 }), child("ENG-3")]);
    const p = plan({
      lanes: [{ name: "work", issues: ["ENG-2", "ENG-3"] }],
      priorityOverrides: [
        { issue: "ENG-2", priority: 1, reason: "customer escalation" },
      ],
    });
    const rendered = renderPlan(snap, p);
    expect(rendered).toContain("- ENG-2 — priority 1: customer escalation");
    snap.epic.description = spliceSection(
      snap.epic.description,
      rendered,
    ).description.replace(/^- /gm, "* ");
    expect(initPlan(snap).priorityOverrides).toEqual([
      { issue: "ENG-2", priority: 1, reason: "customer escalation" },
    ]);
    // A direct edit in the tracker does not silently rewrite the approved override.
    const bumped = snap.children.find((c) => c.identifier === "ENG-2") as Child;
    bumped.priority = 2;
    expect(initPlan(snap).priorityOverrides).toEqual([
      { issue: "ENG-2", priority: 1, reason: "customer escalation" },
    ]);
  });

  it("drops a recovered override once its issue closes — nothing left open to recover it onto", () => {
    const snap = snapshot([child("ENG-2", { priority: 1 }), child("ENG-3")]);
    const p = plan({
      lanes: [{ name: "work", issues: ["ENG-2", "ENG-3"] }],
      priorityOverrides: [
        { issue: "ENG-2", priority: 1, reason: "customer escalation" },
      ],
    });
    const rendered = renderPlan(snap, p);
    const closedSnap = snapshot([
      child("ENG-2", { priority: 1, state: stateBy("Done") }),
      child("ENG-3"),
    ]);
    closedSnap.epic.description = spliceSection(
      closedSnap.epic.description,
      rendered,
    ).description.replace(/^- /gm, "* ");
    expect(initPlan(closedSnap).priorityOverrides).toEqual([]);
  });

  it("recovers a blocker override that propagation raised to its successor priority", () => {
    // ENG-2 is overridden Low but blocks ENG-3, which priority.ts's rule 4
    // (a blocker is never less urgent than what it blocks) would escalate
    // ENG-2 past — so ENG-2's LIVE priority cannot be trusted as the
    // override's own requested number, so the rendered decision is the source.
    const snap = snapshot([
      child("ENG-2", { priority: 1 }),
      child("ENG-3", { priority: 1 }),
    ]);
    block(snap, "ENG-2", "ENG-3");
    const p = plan({
      lanes: [{ name: "work", issues: ["ENG-2", "ENG-3"] }],
      edges: [
        {
          from: "ENG-2",
          to: "ENG-3",
          kind: "dependency",
          reason: "existing tracker relation: confirm, re-kind or drop",
        },
      ],
      priorityOverrides: [
        { issue: "ENG-2", priority: 4, reason: "not urgent on its own" },
      ],
    });
    const rendered = renderPlan(snap, p);
    snap.epic.description = spliceSection(
      snap.epic.description,
      rendered,
    ).description.replace(/^- /gm, "* ");
    expect(initPlan(snap).priorityOverrides).toEqual([
      { issue: "ENG-2", priority: 4, reason: "not urgent on its own" },
    ]);
    // A sibling override on a child that blocks nothing open is recovered too.
    const snap2 = snapshot([
      child("ENG-2", { priority: 1 }),
      child("ENG-4", { priority: 1 }),
      child("ENG-3", { priority: 1 }),
    ]);
    block(snap2, "ENG-2", "ENG-3");
    const p2 = plan({
      lanes: [{ name: "work", issues: ["ENG-2", "ENG-4", "ENG-3"] }],
      edges: [
        {
          from: "ENG-2",
          to: "ENG-3",
          kind: "dependency",
          reason: "existing tracker relation: confirm, re-kind or drop",
        },
      ],
      priorityOverrides: [
        { issue: "ENG-2", priority: 4, reason: "not urgent on its own" },
        { issue: "ENG-4", priority: 1, reason: "customer escalation" },
      ],
    });
    const rendered2 = renderPlan(snap2, p2);
    snap2.epic.description = spliceSection(
      snap2.epic.description,
      rendered2,
    ).description.replace(/^- /gm, "* ");
    expect(initPlan(snap2).priorityOverrides).toEqual([
      { issue: "ENG-2", priority: 4, reason: "not urgent on its own" },
      { issue: "ENG-4", priority: 1, reason: "customer escalation" },
    ]);
  });

  it("preserves an approved override equal to its successor", () => {
    const snap = snapshot([
      child("ENG-2", { priority: 2 }),
      child("ENG-3", { priority: 2 }),
    ]);
    block(snap, "ENG-2", "ENG-3");
    const p = plan({
      lanes: [{ name: "work", issues: ["ENG-2", "ENG-3"] }],
      edges: [{ from: "ENG-2", to: "ENG-3", kind: "dependency", reason: "r" }],
      priorityOverrides: [
        { issue: "ENG-2", priority: 2, reason: "customer deadline" },
      ],
    });
    snap.epic.description = spliceSection(
      snap.epic.description,
      renderPlan(snap, p),
    ).description;
    expect(initPlan(snap).priorityOverrides).toEqual([
      { issue: "ENG-2", priority: 2, reason: "customer deadline" },
    ]);
  });

  it("recovers a blocker override more urgent than every successor", () => {
    const snap = snapshot([
      child("ENG-2", { priority: 1 }),
      child("ENG-3", { priority: 2 }),
    ]);
    block(snap, "ENG-2", "ENG-3");
    const p = plan({
      lanes: [{ name: "work", issues: ["ENG-2", "ENG-3"] }],
      edges: [
        {
          from: "ENG-2",
          to: "ENG-3",
          kind: "dependency",
          reason: "ENG-2 must land first",
        },
      ],
      priorityOverrides: [
        { issue: "ENG-2", priority: 1, reason: "customer deadline" },
      ],
    });
    snap.epic.description = spliceSection(
      snap.epic.description,
      renderPlan(snap, p),
    ).description;
    expect(initPlan(snap).priorityOverrides).toEqual([
      { issue: "ENG-2", priority: 1, reason: "customer deadline" },
    ]);
  });
});
