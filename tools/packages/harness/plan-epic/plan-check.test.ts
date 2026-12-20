/** checkPlan: a plan against the snapshot it was written for. */

import { describe, expect, it } from "bun:test";
import {
  readExecutionPlan,
  renderExecutionPlan,
} from "../../../../packages/harness/src/shared/pickup/execution-plan.ts";
import { executionPlan } from "../../../../packages/harness/src/skills/plan-epic/lib/execution-plan.ts";
import type {
  Child,
  OpsCheck,
  Plan,
  Snapshot,
} from "../../../../packages/harness/src/skills/plan-epic/lib/model.ts";
import {
  checkPlan,
  parsePlan,
} from "../../../../packages/harness/src/skills/plan-epic/lib/plan.ts";
import { block, child, plan, snapshot, stateBy } from "./fixtures.ts";

/** The snapshot's first child, which a test that names it has built. */
function firstChild(snap: Snapshot): Child {
  const first = snap.children[0];
  if (first === undefined)
    throw new Error("fixture: the snapshot has no child");
  return first;
}

describe("checkPlan", () => {
  it("requires conflict evidence for a manual-ops predecessor", () => {
    const snap = snapshot([
      child("ENG-2", { labels: ["manual-ops"] }),
      child("ENG-3"),
    ]);
    const p = plan({
      edges: [
        { from: "ENG-2", to: "ENG-3", kind: "conflict", reason: "same file" },
      ],
      lanes: [{ name: "l", issues: ["ENG-2", "ENG-3"] }],
    });
    expect(checkPlan(snap, p)).toEqual(
      expect.arrayContaining([expect.stringContaining("conflictSurfaceKinds")]),
    );
    p.edges[0] = parsePlan({
      ...p,
      edges: [
        {
          ...p.edges[0],
          conflictSurfaceKinds: ["repository-files"],
          conflictFiles: ["src/a.ts"],
        },
      ],
    }).edges[0] as Plan["edges"][number];
    expect(checkPlan(snap, p)).toEqual([]);
  });

  it("serializes manual-ops provenance for an in-epic merge-only predecessor", () => {
    const snap = snapshot([
      child("ENG-2", { labels: ["manual-ops"] }),
      child("ENG-3"),
    ]);
    const p = parsePlan({
      ...plan(),
      edges: [
        {
          from: "ENG-2",
          to: "ENG-3",
          kind: "conflict",
          reason: "same file",
          conflictSurfaceKinds: ["repository-files"],
          conflictFiles: ["src/a.ts"],
        },
      ],
      lanes: [{ name: "l", issues: ["ENG-2", "ENG-3"] }],
    });
    const out = executionPlan(snap, p);
    expect(out.edges[0]).toMatchObject({
      completion: "merged",
      manualOpsPredecessor: true,
    });
    // The reader's downgrade guard now covers this producer-emitted edge.
    const doc = (e: unknown) =>
      `## Execution Plan\n\n${renderExecutionPlan({ ...out, edges: [e] } as never)}`;
    expect(() => readExecutionPlan(doc(out.edges[0]))).not.toThrow();
    expect(() =>
      readExecutionPlan(doc({ ...out.edges[0], completion: "done" })),
    ).toThrow("completion merged");
  });

  it("requires a critical-path explanation and reasoned gate overrides", () => {
    const s = snapshot([child("ENG-2"), child("ENG-3")]);
    const base = plan({
      edges: [
        { from: "ENG-2", to: "ENG-3", kind: "dependency", reason: "API first" },
      ],
      lanes: [{ name: "l", issues: ["ENG-2", "ENG-3"] }],
    });
    delete base.criticalPathRationale;
    expect(checkPlan(s, base)).toContain(
      "criticalPathRationale is required for a path with at least two issues",
    );
    expect(() =>
      parsePlan({ ...base, gates: [{ issue: "ENG-2", gate: "human" }] }),
    ).toThrow(/reason/);
    expect(() =>
      parsePlan({
        ...base,
        gates: [{ issue: "ENG-2", gate: "agent", reason: "bypass hitl" }],
      }),
    ).toThrow(/expected human/);
    expect(
      checkPlan(s, {
        ...base,
        criticalPathRationale: "API controls UI.",
        gates: [{ issue: "ENG-2", gate: "human", reason: "new gate" }],
      }),
    ).toEqual([]);
  });

  it("reports every inconsistency with the snapshot in one pass", () => {
    const snap = snapshot([child("ENG-2"), child("ENG-3"), child("ENG-4")]);
    const problems = checkPlan(
      snap,
      plan({
        edges: [
          { from: "ENG-2", to: "ENG-3", kind: "dependency", reason: "r" },
          { from: "ENG-3", to: "ENG-2", kind: "dependency", reason: "r" },
          { from: "ENG-90", to: "ENG-91", kind: "dependency", reason: "r" },
          { from: "ENG-4", to: "ENG-2", kind: "dependency", reason: "r" },
        ],
        closures: [{ issue: "ENG-4", as: "canceled", reason: "obsolete" }],
        lanes: [{ name: "a", issues: ["ENG-2"] }],
      }),
    );
    expect(problems.some((p) => p.includes("cycle"))).toBe(true);
    expect(problems.some((p) => p.includes("ENG-90→ENG-91"))).toBe(true);
    expect(problems.some((p) => p.includes("ENG-4 is being closed"))).toBe(
      true,
    );
    expect(problems).toContain("ENG-3 is open but in no lane");
  });

  it("rejects a repeated closure, override or edge — each would silently collapse or double-write", () => {
    const snap = snapshot([child("ENG-2"), child("ENG-3")]);
    const problems = checkPlan(
      snap,
      plan({
        edges: [
          { from: "ENG-2", to: "ENG-3", kind: "dependency", reason: "r" },
          { from: "ENG-2", to: "ENG-3", kind: "conflict", reason: "r2" },
        ],
        lanes: [{ name: "l", issues: ["ENG-2", "ENG-3"] }],
        closures: [
          { issue: "ENG-3", as: "done", reason: "r" },
          { issue: "ENG-3", as: "canceled", reason: "r2" },
        ],
        priorityOverrides: [
          { issue: "ENG-2", priority: 1, reason: "r" },
          { issue: "ENG-2", priority: 4, reason: "r2" },
        ],
      }),
    );
    expect(
      problems.some((p) => p.includes("ENG-2→ENG-3 already appears")),
    ).toBe(true);
    expect(
      problems.some((p) => p.includes("closures[1]: ENG-3 already appears")),
    ).toBe(true);
    expect(
      problems.some((p) =>
        p.includes("priorityOverrides[1]: ENG-2 already appears"),
      ),
    ).toBe(true);
  });

  it("rejects a priorityOverride for a child this same plan closes — it would silently vanish from the render", () => {
    const snap = snapshot([child("ENG-2"), child("ENG-3")]);
    const problems = checkPlan(
      snap,
      plan({
        lanes: [{ name: "l", issues: ["ENG-3"] }],
        closures: [{ issue: "ENG-2", as: "done", reason: "r" }],
        priorityOverrides: [{ issue: "ENG-2", priority: 1, reason: "r" }],
      }),
    );
    expect(
      problems.some((p) =>
        p.includes(
          "priorityOverrides[0]: ENG-2 is not an open child after closures",
        ),
      ),
    ).toBe(true);
  });

  it("rejects an edge still carrying initPlan’s unreviewed placeholder reason", () => {
    const snap = snapshot([child("ENG-2"), child("ENG-3")]);
    const problems = checkPlan(
      snap,
      plan({
        edges: [
          {
            from: "ENG-2",
            to: "ENG-3",
            kind: "dependency",
            reason: "existing tracker relation: confirm, re-kind or drop",
          },
        ],
        lanes: [{ name: "l", issues: ["ENG-2", "ENG-3"] }],
      }),
    );
    expect(
      problems.some((p) => p.includes("unreviewed placeholder reason")),
    ).toBe(true);
  });

  it("rejects an edge onto a child already terminal in the snapshot, outside this plan", () => {
    const snap = snapshot([
      child("ENG-2"),
      child("ENG-3", { state: stateBy("Done") }),
    ]);
    const problems = checkPlan(
      snap,
      plan({
        edges: [
          { from: "ENG-2", to: "ENG-3", kind: "dependency", reason: "r" },
        ],
        lanes: [{ name: "l", issues: ["ENG-2"] }],
      }),
    );
    expect(
      problems.some((p) => p.includes("ENG-3 is already Done — drop the edge")),
    ).toBe(true);
  });

  it("does not reject an edge onto a terminal child when it is already a live blocker", () => {
    const snap = snapshot([
      child("ENG-2", { state: stateBy("Done") }),
      child("ENG-3"),
    ]);
    block(snap, "ENG-2", "ENG-3");
    const problems = checkPlan(
      snap,
      plan({
        edges: [
          { from: "ENG-2", to: "ENG-3", kind: "dependency", reason: "r" },
        ],
        lanes: [{ name: "l", issues: ["ENG-3"] }],
      }),
    );
    expect(problems).toEqual([]);
  });

  it("still rejects a live blocker from a CANCELED predecessor, even though it is wired", () => {
    const snap = snapshot([
      child("ENG-2", { state: stateBy("Canceled") }),
      child("ENG-3"),
    ]);
    block(snap, "ENG-2", "ENG-3");
    const problems = checkPlan(
      snap,
      plan({
        edges: [
          { from: "ENG-2", to: "ENG-3", kind: "dependency", reason: "r" },
        ],
        lanes: [{ name: "l", issues: ["ENG-3"] }],
      }),
    );
    expect(
      problems.some((p) =>
        p.includes("ENG-2 is already Canceled — drop the edge"),
      ),
    ).toBe(true);
  });

  it("still rejects a live blocker between two terminal children (nothing left to render it for)", () => {
    const snap = snapshot([
      child("ENG-2", { state: stateBy("Done") }),
      child("ENG-3", { state: stateBy("Done") }),
    ]);
    block(snap, "ENG-2", "ENG-3");
    const problems = checkPlan(
      snap,
      plan({
        edges: [
          { from: "ENG-2", to: "ENG-3", kind: "dependency", reason: "r" },
        ],
        lanes: [],
      }),
    );
    expect(problems.some((p) => p.includes("drop the edge"))).toBe(true);
  });

  it("still rejects a live blocker from a CANCELED predecessor OUTSIDE the epic — not just snap.children", () => {
    const snap = snapshot([child("ENG-3")]);
    // ENG-90 is not a child of this epic — block() can't wire it (it only
    // looks up snap.children on both ends), so its relation is constructed
    // by hand, the way a real outside-epic "blocks" relation is fetched.
    firstChild(snap).inverseRelations.push({
      type: "blocks",
      other: {
        identifier: "ENG-90",
        title: "Title ENG-90",
        priority: 3,
        state: { name: "Canceled", type: "canceled" },
        labels: [],
      },
    });
    const problems = checkPlan(
      snap,
      plan({
        edges: [
          { from: "ENG-90", to: "ENG-3", kind: "dependency", reason: "r" },
        ],
        lanes: [{ name: "l", issues: ["ENG-3"] }],
      }),
    );
    expect(
      problems.some((p) =>
        p.includes("ENG-90 is already Canceled — drop the edge"),
      ),
    ).toBe(true);
  });

  it("rejects a manualOpsPredecessor assertion for an OUTSIDE-epic issue not actually labelled manual-ops", () => {
    const snap = snapshot([child("ENG-2")]);
    // ENG-90 is not a child, so its labels are only known via a relation on
    // a real child — the same shape a live fetch carries, minus manual-ops.
    firstChild(snap).inverseRelations.push({
      type: "related",
      other: {
        identifier: "ENG-90",
        title: "Title ENG-90",
        priority: 3,
        state: { name: "Todo", type: "unstarted" },
        labels: ["feature"],
      },
    });
    const problems = checkPlan(
      snap,
      plan({
        edges: [
          {
            from: "ENG-90",
            to: "ENG-2",
            kind: "conflict",
            reason: "same file",
            conflictSurfaceKinds: ["repository-files"],
            conflictFiles: ["src/a.ts"],
            manualOpsPredecessor: true,
          },
        ],
        lanes: [{ name: "l", issues: ["ENG-2"] }],
      }),
    );
    expect(
      problems.some((p) => p.includes("ENG-90 is not labelled manual-ops")),
    ).toBe(true);
  });

  it("requires conflictSurfaceKinds for a RESOLVED outside-epic manual-ops predecessor too", () => {
    const snap = snapshot([child("ENG-2")]);
    firstChild(snap).inverseRelations.push({
      type: "related",
      other: {
        identifier: "ENG-90",
        title: "Title ENG-90",
        priority: 3,
        state: { name: "Todo", type: "unstarted" },
        labels: ["manual-ops"],
      },
    });
    const problems = checkPlan(
      snap,
      plan({
        edges: [
          {
            from: "ENG-90",
            to: "ENG-2",
            kind: "conflict",
            reason: "same file",
            manualOpsPredecessor: true,
          },
        ],
        lanes: [{ name: "l", issues: ["ENG-2"] }],
      }),
    );
    expect(
      problems.some((p) =>
        p.includes("requires complete conflictSurfaceKinds"),
      ),
    ).toBe(true);
  });

  it("rejects a missing epic priority as a plan problem, not a crash", () => {
    const snap = snapshot([child("ENG-2")], { priority: 0 });
    const problems = checkPlan(snap, plan());
    expect(problems.some((p) => p.includes("epic has no priority"))).toBe(true);
  });

  it("rejects a cycle that routes through an identifier outside the epic", () => {
    // ENG-90 is not a child of this epic at all — only one end of an edge
    // must be a child (checked elsewhere), so a plan can legally wire
    // ENG-2→ENG-90 and ENG-90→ENG-3 alongside the in-epic ENG-3→ENG-2,
    // closing a real 3-cycle that never shows up if the cycle search is
    // restricted to this epic's own open children.
    const snap = snapshot([child("ENG-2"), child("ENG-3")]);
    const problems = checkPlan(
      snap,
      plan({
        edges: [
          { from: "ENG-2", to: "ENG-90", kind: "dependency", reason: "r" },
          { from: "ENG-90", to: "ENG-3", kind: "dependency", reason: "r" },
          { from: "ENG-3", to: "ENG-2", kind: "dependency", reason: "r" },
        ],
        lanes: [{ name: "l", issues: ["ENG-2", "ENG-3"] }],
      }),
    );
    expect(problems.some((p) => p.includes("cycle"))).toBe(true);
  });

  it("rejects a TODO intent and a still-placeholder lane name", () => {
    const snap = snapshot([child("ENG-2")]);
    const problems = checkPlan(
      snap,
      plan({
        intent: "TODO — one line",
        lanes: [
          { name: "TODO — assign by conflict surface", issues: ["ENG-2"] },
        ],
      }),
    );
    expect(problems).toContain("intent is still the TODO placeholder");
    expect(problems.some((p) => p.includes("is still a placeholder"))).toBe(
      true,
    );
  });

  describe("a child waiting on an operator step", () => {
    const waiting = (checks: Record<string, OpsCheck>) =>
      snapshot(
        [
          child("ENG-2", { state: stateBy("Ops Pending") }),
          child("ENG-3", { state: stateBy("Ops Pending") }),
          child("ENG-4"),
        ],
        {},
        { opsChecks: checks },
      );
    const closing = (issue: string, as: "done" | "canceled" | "duplicate") =>
      plan({
        closures: [
          {
            issue,
            as,
            ...(as === "duplicate" ? { duplicateOf: "ENG-4" } : {}),
            reason: "the step is finished",
          },
        ],
        lanes: [
          {
            name: "l",
            issues: ["ENG-2", "ENG-3", "ENG-4"].filter((x) => x !== issue),
          },
        ],
      });
    const closureProblems = (snap: ReturnType<typeof waiting>, p: Plan) =>
      checkPlan(snap, p).filter((x) => x.startsWith("closures["));

    it("closes only when its ops check answered complete with evidence", () => {
      const snap = waiting({
        "ENG-2": { status: "complete", evidence: "rollout verified" },
      });
      for (const as of ["done", "canceled", "duplicate"] as const)
        expect(closureProblems(snap, closing("ENG-2", as))).toEqual([]);
    });

    it("refuses the closure when the check said incomplete, whatever the outcome asked for", () => {
      const snap = waiting({
        "ENG-2": { status: "incomplete", evidence: "staging only" },
      });
      for (const as of ["done", "canceled", "duplicate"] as const)
        expect(closureProblems(snap, closing("ENG-2", as))).toEqual([
          expect.stringContaining("ENG-2 is waiting on an operator step"),
        ]);
      expect(closureProblems(snap, closing("ENG-2", "done"))[0]).toContain(
        "the check answered incomplete",
      );
    });

    it("refuses the closure when no check could answer, and says why", () => {
      const snap = waiting({
        "ENG-2": { status: "unchecked", reason: "the ops check exited 2" },
      });
      expect(closureProblems(snap, closing("ENG-2", "done"))[0]).toContain(
        "the ops check exited 2",
      );
    });

    it("never closes it when no command is configured, so no check ran", () => {
      const snap = waiting({});
      expect(closureProblems(snap, closing("ENG-3", "done"))[0]).toContain(
        "no check ran",
      );
    });

    it("leaves the closure of every other child alone", () => {
      const snap = waiting({});
      expect(closureProblems(snap, closing("ENG-4", "done"))).toEqual([]);
    });

    it("does not ask a finished child for a check", () => {
      const snap = snapshot([child("ENG-2", { state: stateBy("Done") })]);
      firstChild(snap).state = { name: "Ops Pending", type: "completed" };
      expect(closureProblems(snap, closing("ENG-2", "done"))).toEqual([]);
    });

    it("reads the repository's own name for the state", () => {
      const snap = snapshot(
        [
          child("ENG-2", {
            state: { name: "Awaiting rollout", type: "started" },
          }),
        ],
        {},
        { settings: { opsPendingState: "Awaiting rollout" } },
      );
      expect(closureProblems(snap, closing("ENG-2", "done"))[0]).toContain(
        "waiting on an operator step",
      );
    });
  });

  describe("issue keys of every tracker", () => {
    it("accepts a plan over #12-style keys end to end", () => {
      const snap = snapshot([child("#12"), child("#13"), child("#14")], {
        identifier: "#11",
      });
      const p = plan({
        epic: "#11",
        edges: [
          { from: "#12", to: "#13", kind: "dependency", reason: "API first" },
        ],
        lanes: [{ name: "l", issues: ["#12", "#13", "#14"] }],
      });
      expect(checkPlan(snap, parsePlan(JSON.parse(JSON.stringify(p))))).toEqual(
        [],
      );
    });

    it("accepts an edge to a team-keyed issue outside a number-keyed epic", () => {
      const snap = snapshot([child("#12")], { identifier: "#11" });
      expect(
        checkPlan(
          snap,
          plan({
            epic: "#11",
            edges: [
              { from: "ENG-90", to: "#12", kind: "dependency", reason: "r" },
            ],
            lanes: [{ name: "l", issues: ["#12"] }],
          }),
        ),
      ).toEqual([]);
    });

    it("refuses a plan for another epic", () => {
      const snap = snapshot([child("#12")], { identifier: "#11" });
      expect(
        checkPlan(
          snap,
          plan({ epic: "#99", lanes: [{ name: "l", issues: ["#12"] }] }),
        ),
      ).toContain("plan is for #99, snapshot is #11");
    });
  });

  it("reads the manual-operations label from the repository's settings", () => {
    const snap = snapshot(
      [child("ENG-2", { labels: ["needs-ops"] }), child("ENG-3")],
      {},
      { settings: { manualOpsLabel: "needs-ops" } },
    );
    const p = plan({
      edges: [
        { from: "ENG-2", to: "ENG-3", kind: "conflict", reason: "same file" },
      ],
      lanes: [{ name: "l", issues: ["ENG-2", "ENG-3"] }],
    });
    expect(checkPlan(snap, p)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("needs-ops predecessor requires"),
      ]),
    );
  });

  it("refuses a gate override on a child whose label already makes it a human gate, by the repository's label", () => {
    const snap = snapshot([
      child("ENG-2", { labels: ["hitl:legal"] }),
      child("ENG-3"),
    ]);
    const p = plan({
      lanes: [{ name: "l", issues: ["ENG-2", "ENG-3"] }],
      gates: [{ issue: "ENG-2", gate: "human", reason: "extra" }],
    });
    expect(checkPlan(snap, p)).toEqual([
      expect.stringContaining("ENG-2 already derives human from its labels"),
    ]);
  });

  it("weighs the critical path by the size facet", () => {
    const snap = snapshot([
      child("ENG-2", { size: "xl" }),
      child("ENG-3", { size: null }),
    ]);
    const base = plan({
      edges: [{ from: "ENG-2", to: "ENG-3", kind: "dependency", reason: "r" }],
      lanes: [{ name: "l", issues: ["ENG-2", "ENG-3"] }],
    });
    delete base.criticalPathRationale;
    expect(checkPlan(snap, base)).toEqual([
      "criticalPathRationale is required for a path with at least two issues",
    ]);
  });
});
