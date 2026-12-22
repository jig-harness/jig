/** lint: the mechanical findings over a live snapshot. */

import { describe, expect, it } from "bun:test";
import { computeChangeset } from "../../../../packages/harness/src/skills/plan-epic/lib/changeset.ts";
import { lint } from "../../../../packages/harness/src/skills/plan-epic/lib/lint.ts";
import type {
  Child,
  IssueRef,
  OpsCheck,
} from "../../../../packages/harness/src/skills/plan-epic/lib/model.ts";
import {
  renderPlan,
  spliceSection,
} from "../../../../packages/harness/src/skills/plan-epic/lib/render.ts";
import { block, child, plan, snapshot, stateBy } from "./fixtures.ts";

const refOf = (c: Child): IssueRef => ({
  identifier: c.identifier,
  title: c.title,
  priority: c.priority,
  state: c.state,
  labels: c.labels,
});

describe("lint", () => {
  it("warns when an otherwise current v2 plan exceeds the configured age", () => {
    const s = snapshot([child("ENG-2"), child("ENG-3")]);
    const p = plan({
      lanes: [
        { name: "one", issues: ["ENG-2"] },
        { name: "two", issues: ["ENG-3"] },
      ],
    });
    s.epic.description = spliceSection(
      s.epic.description,
      renderPlan(s, p, Date.parse("2026-09-01T00:00:00Z")),
    ).description;
    const nowMs = Date.parse("2026-10-02T00:01:00Z");
    expect(lint(s, { nowMs, maxAgeDays: 30 }).map((f) => f.code)).toContain(
      "plan-aged",
    );
    expect(lint(s, { nowMs, maxAgeDays: 40 }).map((f) => f.code)).not.toContain(
      "plan-aged",
    );
    expect(lint(s, { nowMs, maxAgeDays: 30 }).map((f) => f.code)).not.toContain(
      "plan-stale",
    );
  });
  it("finds a cycle through an outside issue", () => {
    const a = child("ENG-2");
    const b = child("ENG-3");
    const outside = {
      identifier: "ENG-90",
      title: "x",
      priority: 2,
      state: { name: "Todo", type: "unstarted" },
      labels: [],
    };
    a.relations.push({ type: "blocks", other: outside });
    a.inverseRelations.push({ type: "blocks", other: refOf(b) });
    b.inverseRelations.push({ type: "blocks", other: outside });
    const snap = snapshot([a, b]);
    expect(lint(snap).map((f) => f.code)).toContain("cycle");
  });

  it("reports a child with no size, and never an error for it", () => {
    const findings = lint(
      snapshot([child("ENG-2", { size: null }), child("ENG-3")]),
    );
    expect(findings.filter((f) => f.code === "no-size")).toEqual([
      expect.objectContaining({ issue: "ENG-2", severity: "warn" }),
    ]);
  });

  it("flags stale, external and inverted blockers, sizes and plan presence", () => {
    const a = child("ENG-2", { priority: 2 });
    const b = child("ENG-3", { priority: 2, size: null });
    b.inverseRelations.push(
      {
        type: "blocks",
        other: {
          identifier: "ENG-9",
          title: "t",
          priority: 4,
          state: { name: "In Progress", type: "started" },
          labels: [],
        },
      },
      {
        type: "blocks",
        other: {
          identifier: "ENG-8",
          title: "t",
          priority: 2,
          state: { name: "Canceled", type: "canceled" },
          labels: [],
        },
      },
      {
        type: "blocks",
        other: {
          identifier: "ENG-7",
          title: "t",
          priority: 2,
          state: { name: "Duplicate", type: "duplicate" },
          labels: [],
        },
      },
    );
    const codes = lint(snapshot([a, b], { priority: 0, labels: [] })).map(
      (f) => `${f.code}${f.issue ? `:${f.issue}` : ""}`,
    );
    expect(codes).toEqual(
      expect.arrayContaining([
        "not-labelled-epic",
        "epic-no-priority",
        "no-size:ENG-3",
        "external-priority-inversion:ENG-3",
        "blocked-by-canceled:ENG-3",
        "plan-missing",
      ]),
    );
    // A blocker closed as a duplicate is as stale as a canceled one.
    expect(
      lint(snapshot([a, b])).filter((f) => f.code === "blocked-by-canceled"),
    ).toHaveLength(2);
  });

  it("does not call a #12-style epic unlabelled when it carries the configured epic label", () => {
    const snap = snapshot([child("#12"), child("#13")], {
      identifier: "#11",
      labels: ["initiative"],
    });
    snap.settings.epicLabel = "initiative";
    expect(lint(snap).map((f) => f.code)).not.toContain("not-labelled-epic");
    snap.settings.epicLabel = "epic";
    expect(lint(snap).map((f) => f.code)).toContain("not-labelled-epic");
  });

  it("reports a child waiting on an operator step by what its ops check answered", () => {
    const waiting = (check?: OpsCheck) =>
      lint(
        snapshot(
          [child("ENG-2", { state: stateBy("Ops Pending") }), child("ENG-3")],
          {},
          check === undefined ? {} : { opsChecks: { "ENG-2": check } },
        ),
      ).filter((f) => f.code.startsWith("ops-pending"));
    expect(
      waiting({ status: "complete", evidence: "rollout verified" }),
    ).toEqual([
      expect.objectContaining({
        code: "ops-pending-closable",
        severity: "warn",
        issue: "ENG-2",
        message: expect.stringContaining("rollout verified"),
      }),
    ]);
    expect(waiting({ status: "incomplete", evidence: "staging only" })).toEqual(
      [
        expect.objectContaining({
          code: "ops-pending-open",
          severity: "info",
          message: expect.stringContaining("staging only"),
        }),
      ],
    );
    expect(waiting({ status: "incomplete", evidence: null })).toEqual([
      expect.objectContaining({ code: "ops-pending-open" }),
    ]);
    expect(
      waiting({ status: "unchecked", reason: "the ops check exited 2" }),
    ).toEqual([
      expect.objectContaining({
        code: "ops-pending-unchecked",
        severity: "info",
        message: expect.stringContaining("the ops check exited 2"),
      }),
    ]);
    expect(waiting()).toEqual([
      expect.objectContaining({
        code: "ops-pending-unchecked",
        message: expect.stringContaining("none ran"),
      }),
    ]);
  });

  it("ignores an operator-step state on a finished child", () => {
    const done = child("ENG-2", {
      state: { name: "Ops Pending", type: "completed" },
    });
    expect(
      lint(snapshot([done, child("ENG-3")])).filter((f) =>
        f.code.startsWith("ops-pending"),
      ),
    ).toEqual([]);
  });

  it("flags a canceled child that still blocks an issue", () => {
    const snap = snapshot([
      child("ENG-2", { state: stateBy("Canceled") }),
      child("ENG-3"),
    ]);
    block(snap, "ENG-2", "ENG-3");
    const codes = lint(snap).map((f) => `${f.code}:${f.issue}`);
    expect(codes).toContain("blocked-by-canceled:ENG-3");
  });

  it("notes a child with sub-issues of its own, and a lone child", () => {
    const codes = lint(snapshot([child("ENG-2", { childCount: 1 })])).map(
      (f) => f.code,
    );
    expect(codes).toContain("nested-parent");
    expect(codes).toContain("too-few-children");
  });

  it("refuses a negative or non-finite age threshold", () => {
    const s = snapshot([child("ENG-2"), child("ENG-3")]);
    s.epic.description = spliceSection(
      s.epic.description,
      renderPlan(
        s,
        plan({ lanes: [{ name: "l", issues: ["ENG-2", "ENG-3"] }] }),
      ),
    ).description;
    expect(() => lint(s, { maxAgeDays: -1 })).toThrow(/non-negative/);
  });

  it("distinguishes a current plan from a stale one by structure, not text", () => {
    const snap = snapshot([child("ENG-2"), child("ENG-3")]);
    block(snap, "ENG-2", "ENG-3");
    const p = plan({
      edges: [{ from: "ENG-2", to: "ENG-3", kind: "dependency", reason: "r" }],
      lanes: [{ name: "l", issues: ["ENG-2", "ENG-3"] }],
    });
    snap.epic.description = spliceSection(
      snap.epic.description,
      renderPlan(snap, p),
    ).description;
    const codes = () => lint(snap).map((f) => f.code);
    expect(codes()).not.toContain("plan-stale");
    snap.children.push(child("ENG-4"));
    expect(codes()).toContain("plan-stale");
  });

  it("flags plan-stale for a hand-edited body even when the graph did not move", () => {
    const snap = snapshot([child("ENG-2"), child("ENG-3")]);
    block(snap, "ENG-2", "ENG-3");
    const p = plan({
      edges: [{ from: "ENG-2", to: "ENG-3", kind: "dependency", reason: "r" }],
      lanes: [{ name: "l", issues: ["ENG-2", "ENG-3"] }],
    });
    snap.epic.description = spliceSection(
      snap.epic.description,
      renderPlan(snap, p),
    ).description;
    expect(lint(snap).map((f) => f.code)).not.toContain("plan-stale");
    // A human edits the body — e.g. tweaks the intent line — without
    // touching the stamp or anything the structure hash sees (no open
    // sub-issue, size or blocker changed). `stamp.structure` still matches
    // `liveStructureHash`, so the pre-fix check found nothing.
    snap.epic.description = snap.epic.description.replace(
      "**Intent:** A before B",
      "**Intent:** hand-edited without re-running /jig:plan-epic",
    );
    expect(lint(snap).map((f) => f.code)).toContain("plan-stale");
  });

  it("flags text appended after the stamp inside the Execution Plan section", () => {
    const snap = snapshot([child("ENG-2"), child("ENG-3")]);
    const p = plan({ lanes: [{ name: "l", issues: ["ENG-2", "ENG-3"] }] });
    snap.epic.description = spliceSection(
      snap.epic.description,
      renderPlan(snap, p),
    ).description.replace(/(`plan-epic:v2[^`]*`)/, "$1\n\nManual instruction");
    expect(lint(snap).map((f) => f.code)).toContain("plan-stale");
    const row = computeChangeset(snap, p).rows.find(
      (r) => r.op.op === "renderPlan",
    );
    expect(row?.needsApproval).toBe(true);
    expect(row?.op.op === "renderPlan" ? row.op.replaced : "").toContain(
      "Manual instruction",
    );
    expect(
      spliceSection(snap.epic.description, renderPlan(snap, p)).description,
    ).not.toContain("Manual instruction");
  });
});
