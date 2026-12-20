/** The rendered Execution Plan section: its steps, graph, gates and recovery of the judgment it records. */

import { describe, expect, it } from "bun:test";
import { parseMs } from "../../../../plugin/shared/time.ts";
import { readExecutionPlan } from "../../../../packages/harness/src/shared/pickup/execution-plan.ts";
import type { Child } from "../../../../packages/harness/src/skills/plan-epic/lib/model.ts";
import { checkPlan } from "../../../../packages/harness/src/skills/plan-epic/lib/plan.ts";
import {
  readStamp,
  recoverPlan,
  renderPlan,
  spliceSection,
} from "../../../../packages/harness/src/skills/plan-epic/lib/render.ts";
import { initPlan } from "../../../../packages/harness/src/skills/plan-epic/plan-epic.ts";
import { block, child, plan, snapshot, stateBy } from "./fixtures.ts";

const at = (iso: string) => parseMs(iso);

describe("render", () => {
  const snap = () => {
    const s = snapshot([
      child("ENG-2", { size: "large" }),
      child("ENG-3"),
      child("ENG-4"),
      child("ENG-5", { state: stateBy("Done") }),
    ]);
    return s;
  };
  const p = plan({
    edges: [
      {
        from: "ENG-2",
        to: "ENG-3",
        kind: "dependency",
        reason: "needs the API",
      },
      {
        from: "ENG-77",
        to: "ENG-4",
        kind: "dependency",
        reason: "upstream contract",
      },
    ],
    lanes: [
      { name: "backend", issues: ["ENG-2", "ENG-3"] },
      { name: "docs", issues: ["ENG-4"] },
    ],
    batches: [{ issues: ["ENG-3", "ENG-4"], reason: "same area" }],
  });

  it("renders linked-ID steps, human gates, and only open children plus outside predecessors in Mermaid", () => {
    const s = snap();
    (s.children.find((c) => c.identifier === "ENG-3") as Child).title =
      "Resolve `ambiguous > deadline` handling before rollout across the organization";
    const withGate = plan({
      ...p,
      gates: [
        { issue: "ENG-3", gate: "human", reason: "approval before release" },
      ],
      edges: [
        ...p.edges,
        {
          from: "ENG-5",
          to: "ENG-2",
          kind: "dependency",
          reason: "prior work shipped",
        },
      ],
    });
    const md = renderPlan(s, withGate, at("2026-09-28T10:40:00Z"));
    const graph = md.split("```mermaid\n")[1]?.split("\n```")[0] ?? "";
    expect(graph).toContain('n_ENG_3{{"ENG-3');
    expect(graph).toContain("ambiguous deadline handling before…");
    expect(graph).not.toContain("`");
    expect(graph).toContain("n_ENG_2 ==> n_ENG_3");
    expect(graph).toContain('subgraph outside["Outside the epic"]');
    expect(graph).not.toContain("n_ENG_5");
    expect(md).toContain("⬡ human gate |");
    expect(md).toContain("ENG-5 (dependency)");
    expect(md).toContain("Planned 2026-09-28 by /plan-epic");
    expect(readStamp(md)?.planned).toBe("2026-09-28T10:40Z");
    const machine = readExecutionPlan(md);
    expect(machine?.steps).toHaveLength(3);
    expect(machine?.steps.find((step) => step.issue === "ENG-3")?.gate).toBe(
      "human",
    );
    expect(
      machine?.edges.find((edge) => edge.from === "ENG-77")?.completion,
    ).toBe("done");
    expect(machine?.gates).toEqual(withGate.gates);
  });

  it("shows an open child blocking an issue outside the epic in the graph", () => {
    const s = snapshot([child("ENG-2")]);
    const decision = plan({
      edges: [
        {
          from: "ENG-2",
          to: "ENG-88",
          kind: "dependency",
          reason: "external rollout waits for this contract",
        },
      ],
      lanes: [{ name: "contract", issues: ["ENG-2"] }],
    });
    const rendered = renderPlan(s, decision);
    expect(rendered).toContain("n_ENG_2 --> n_ENG_88");
    expect(rendered).toContain('n_ENG_88["ENG-88 · outside"]');
    expect(recoverPlan(rendered)?.edgeReasons.get("ENG-2>ENG-88")?.reason).toBe(
      "external rollout waits for this contract",
    );
  });

  it("keeps step labels and recovery valid when a band exceeds 26 issues", () => {
    const ids = Array.from({ length: 27 }, (_, i) => `ENG-${i + 2}`);
    const s = snapshot(ids.map((id) => child(id)));
    const rendered = renderPlan(
      s,
      plan({ lanes: [{ name: "parallel", issues: ids }] }),
    );
    expect(rendered).toMatch(/\| 1aa \| \[ENG-/);
    expect(recoverPlan(rendered)?.lanes[0]?.issues).toHaveLength(27);
  });

  it("recovers v2 rationale and reasoned gates, and refuses damaged edge metadata", () => {
    const s = snapshot([
      child("ENG-2", { labels: ["hitl", "manual-ops"] }),
      child("ENG-3"),
    ]);
    block(s, "ENG-2", "ENG-3");
    const decision = plan({
      intent: "Release after approval",
      criticalPathRationale: "Approval controls release.",
      edges: [
        {
          from: "ENG-2",
          to: "ENG-3",
          kind: "conflict",
          reason: "signed decision needed",
          conflictSurfaceKinds: ["repository-files"],
          conflictFiles: ["src/a.ts"],
        },
      ],
      lanes: [
        { name: "review", issues: ["ENG-2"] },
        { name: "release", issues: ["ENG-3"] },
      ],
      gates: [
        {
          issue: "ENG-3",
          gate: "human",
          reason: "release approval is required",
        },
      ],
    });
    const rendered = renderPlan(s, decision, at("2026-09-28T10:40:00Z"));
    s.epic.description = spliceSection(
      s.epic.description,
      rendered,
    ).description;
    expect(initPlan(s)).toEqual(decision);
    expect(
      recoverPlan(
        rendered.replace(/`plan-epic-edge:[^`]+`/, "`plan-epic-edge:broken`"),
      ),
    ).toBeNull();
  });

  it("requires a new rationale when the live critical path changes", () => {
    const s = snapshot([
      child("ENG-2"),
      child("ENG-3"),
      child("ENG-4", { size: "medium" }),
    ]);
    block(s, "ENG-2", "ENG-3");
    const decision = plan({
      criticalPathRationale: "ENG-2 controls delivery.",
      edges: [
        { from: "ENG-2", to: "ENG-3", kind: "dependency", reason: "API first" },
      ],
      lanes: [{ name: "work", issues: ["ENG-2", "ENG-3", "ENG-4"] }],
    });
    s.epic.description = spliceSection(
      s.epic.description,
      renderPlan(s, decision),
    ).description;
    expect(initPlan(s).criticalPathRationale).toBe("ENG-2 controls delivery.");

    block(s, "ENG-4", "ENG-3");
    const recovered = initPlan(s);
    expect(recovered.criticalPathRationale).toMatch(/^TODO/);
    expect(
      checkPlan(s, recovered).some((problem) =>
        problem.includes("criticalPathRationale"),
      ),
    ).toBe(true);
  });

  it("requires a new rationale when the path keeps its issues but changes weight", () => {
    const s = snapshot([child("ENG-2"), child("ENG-3")]);
    block(s, "ENG-2", "ENG-3");
    const decision = plan({
      criticalPathRationale: "The four-point chain controls delivery.",
      edges: [
        { from: "ENG-2", to: "ENG-3", kind: "dependency", reason: "API first" },
      ],
      lanes: [{ name: "work", issues: ["ENG-2", "ENG-3"] }],
    });
    s.epic.description = spliceSection(
      s.epic.description,
      renderPlan(s, decision),
    ).description;
    (s.children[0] as Child).size = "medium";
    expect(initPlan(s).criticalPathRationale).toMatch(/^TODO/);
  });

  it("omits the rationale placeholder when the critical path has one issue", () => {
    for (const ids of [["ENG-2"], ["ENG-2", "ENG-3"]]) {
      const s = snapshot(ids.map((id) => child(id)));
      expect(initPlan(s).criticalPathRationale).toBeUndefined();
    }
  });

  it("drops a recovered human override after its child gains hitl", () => {
    const s = snapshot([child("ENG-2")]);
    const decision = plan({
      lanes: [{ name: "work", issues: ["ENG-2"] }],
      gates: [
        { issue: "ENG-2", gate: "human", reason: "approval before release" },
      ],
    });
    s.epic.description = spliceSection(
      s.epic.description,
      renderPlan(s, decision),
    ).description;
    (s.children[0] as Child).labels.push("hitl");
    const recovered = initPlan(s);
    expect(recovered.gates).toEqual([]);
    expect(checkPlan(s, recovered)).toEqual([]);
  });

  it("names the state a closure lands in as the tracker names it", () => {
    const s = snapshot(
      [
        child("ENG-2"),
        child("ENG-3"),
        child("ENG-4", { state: stateBy("Done") }),
      ],
      {},
      {
        settings: {
          closeStates: {
            done: "Shipped",
            canceled: "Dropped",
            duplicate: "Merged away",
          },
        },
      },
    );
    const md = renderPlan(
      s,
      plan({
        lanes: [{ name: "l", issues: ["ENG-2"] }],
        closures: [{ issue: "ENG-3", as: "canceled", reason: "obsolete" }],
      }),
    );
    expect(md).toContain("**Closed:** ENG-3 (Dropped), ENG-4 (Done)");
  });

  it("waits on an operator's step as the repository names its state", () => {
    const s = snapshot(
      [child("ENG-2", { labels: ["manual-ops"] }), child("ENG-3")],
      {},
      {
        settings: {
          opsPendingState: "Awaiting rollout",
          manualOpsLabel: "manual-ops",
        },
      },
    );
    const merged = plan({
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
    expect(renderPlan(s, merged)).toContain("**Start now:** ENG-2\n");
    (s.children[0] as Child).state = {
      name: "Awaiting rollout",
      type: "started",
    };
    expect(renderPlan(s, merged)).toContain("**Start now:** ENG-2, ENG-3");
    (s.children[0] as Child).state = stateBy("Ops Pending");
    expect(renderPlan(s, merged)).toContain("**Start now:** ENG-2\n");
  });
});
