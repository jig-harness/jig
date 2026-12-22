/**
 * What the planner writes, the pickup's reader accepts: the format module
 * (`shared/pickup/execution-plan.ts`) holds the reader and the writer,
 * and the writer refuses a plan the reader would refuse before anything
 * reaches a tracker.
 */
import { describe, expect, it } from "bun:test";
import {
  type ExecutionPlan,
  hasPlannerStamp,
  readExecutionPlan,
  renderExecutionPlan,
  writeExecutionPlan,
} from "../../../../packages/harness/src/shared/pickup/execution-plan.ts";
import {
  executionPlan,
  renderPlanBlock,
} from "../../../../packages/harness/src/skills/plan-epic/lib/execution-plan.ts";
import type {
  Plan,
  Snapshot,
} from "../../../../packages/harness/src/skills/plan-epic/lib/model.ts";
import { renderPlan } from "../../../../packages/harness/src/skills/plan-epic/lib/render.ts";
import { child, plan, snapshot } from "./fixtures.ts";

const section = (text: string) => `## Execution Plan\n\n${text}\n`;

interface Case {
  name: string;
  snap: Snapshot;
  decision: Plan;
  block: string;
}

const lanes = [
  { name: "backend", issues: ["ENG-2", "ENG-3", "ENG-4"] },
  { name: "docs", issues: ["ENG-5"] },
];

const cases: Case[] = [
  {
    name: "bands and lanes: a chain beside a parallel step",
    snap: snapshot([
      child("ENG-2"),
      child("ENG-3"),
      child("ENG-4"),
      child("ENG-5"),
    ]),
    decision: plan({
      edges: [
        { from: "ENG-2", to: "ENG-3", kind: "dependency", reason: "API first" },
        {
          from: "ENG-3",
          to: "ENG-4",
          kind: "conflict",
          reason: "same table; smaller change first",
        },
      ],
      lanes,
    }),
    block: "execution-plan-v1",
  },
  {
    name: "a human gate from the label and one from the plan",
    snap: snapshot([
      child("ENG-2", { labels: ["hitl:legal"] }),
      child("ENG-3"),
      child("ENG-4"),
      child("ENG-5", { labels: ["hitl"] }),
    ]),
    decision: plan({
      lanes,
      gates: [
        { issue: "ENG-3", gate: "human", reason: "approval before release" },
      ],
    }),
    block: "execution-plan-v1",
  },
  {
    name: "a merge-only conflict after an operator's step",
    snap: snapshot([
      child("ENG-2", { labels: ["manual-ops"] }),
      child("ENG-3"),
      child("ENG-4"),
      child("ENG-5"),
    ]),
    decision: plan({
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
      lanes,
    }),
    block: "execution-plan-v1",
  },
  {
    name: "edges to and from issues outside the epic",
    snap: snapshot([
      child("ENG-2"),
      child("ENG-3"),
      child("ENG-4"),
      child("ENG-5"),
    ]),
    decision: plan({
      edges: [
        {
          from: "ENG-90",
          to: "ENG-2",
          kind: "dependency",
          reason: "upstream contract",
        },
        {
          from: "ENG-5",
          to: "ENG-91",
          kind: "dependency",
          reason: "unblocks another epic",
        },
      ],
      lanes,
    }),
    block: "execution-plan-v1",
  },
  {
    name: "keys that are numbers",
    snap: snapshot([child("#12"), child("#13"), child("#14"), child("#15")], {
      identifier: "#1",
    }),
    decision: plan({
      epic: "#1",
      edges: [
        { from: "#12", to: "#13", kind: "dependency", reason: "API first" },
        {
          from: "#40",
          to: "#14",
          kind: "dependency",
          reason: "upstream contract",
        },
      ],
      lanes: [
        { name: "backend", issues: ["#12", "#13", "#14"] },
        { name: "docs", issues: ["#15"] },
      ],
    }),
    block: "execution-plan-v1",
  },
  {
    name: "a block name the repository chose",
    snap: snapshot(
      [child("ENG-2"), child("ENG-3"), child("ENG-4"), child("ENG-5")],
      {},
      { settings: { executionPlanBlock: "plan-block-v9" } },
    ),
    decision: plan({
      edges: [
        { from: "ENG-2", to: "ENG-3", kind: "dependency", reason: "API first" },
      ],
      lanes,
    }),
    block: "plan-block-v9",
  },
];

describe("what the planner writes, the reader accepts", () => {
  for (const c of cases) {
    it(`reads back equal: ${c.name}`, () => {
      const written = executionPlan(c.snap, c.decision);
      const text = renderPlanBlock(written, c.block);
      expect(text.startsWith(`\`\`\`${c.block}\n`)).toBe(true);
      expect(readExecutionPlan(section(text), c.block)).toEqual(written);
      // The whole rendered section carries the same block.
      const md = renderPlan(c.snap, c.decision);
      expect(readExecutionPlan(md, c.block)).toEqual(written);
    });
  }

  it("is invisible to a reader that looks for another block name", () => {
    const [, , , , , named] = cases as [Case, Case, Case, Case, Case, Case];
    const md = renderPlan(named.snap, named.decision);
    expect(readExecutionPlan(md)).toBeNull();
    expect(readExecutionPlan(md, "plan-block-v9")?.epic).toBe("ENG-1");
  });

  it("marks a human gate from either source, and a merge-only edge merged", () => {
    const [, gated, merged] = cases as [Case, Case, Case];
    const gates = executionPlan(gated.snap, gated.decision);
    expect(
      Object.fromEntries(gates.steps.map((s) => [s.issue, s.gate])),
    ).toEqual({
      "ENG-2": "human",
      "ENG-3": "human",
      "ENG-4": "agent",
      "ENG-5": "human",
    });
    const edge = executionPlan(merged.snap, merged.decision).edges[0];
    expect(edge?.completion).toBe("merged");
    expect(edge?.manualOpsPredecessor).toBe(true);
  });

  it("numbers bands by depth", () => {
    const [chain] = cases as [Case];
    const steps = executionPlan(chain.snap, chain.decision).steps;
    expect(Object.fromEntries(steps.map((s) => [s.issue, s.band]))).toEqual({
      "ENG-2": 1,
      "ENG-5": 1,
      "ENG-3": 2,
      "ENG-4": 3,
    });
  });
});

describe("the writer refuses what the reader would refuse", () => {
  const good = (): ExecutionPlan => {
    const [chain] = cases as [Case];
    return executionPlan(chain.snap, chain.decision);
  };
  const refuse = (mutate: (p: ExecutionPlan) => void, message: RegExp) => {
    const p = good();
    mutate(p);
    expect(() => writeExecutionPlan(p)).toThrow(message);
    expect(() => renderPlanBlock(p, "execution-plan-v1")).toThrow(message);
  };

  it("accepts the plan it was handed untouched", () => {
    expect(writeExecutionPlan(good())).toBe(renderExecutionPlan(good()));
  });

  it("refuses a band that contradicts an edge", () => {
    refuse((p) => {
      const step = p.steps.find((s) => s.issue === "ENG-2");
      if (step) step.band = 5;
    }, /bands contradict edges/);
  });

  it("refuses a reason with a line break", () => {
    refuse((p) => {
      const edge = p.edges[0];
      if (edge) edge.reason = "first line\n## Injected heading";
    }, /Malformed execution plan edge reason/);
  });

  it("refuses a field the format does not know", () => {
    refuse((p) => {
      (p as unknown as Record<string, unknown>).footprint = ["src/"];
    }, /Unknown execution-plan-v1 field/);
    refuse((p) => {
      const step = p.steps[0];
      if (step) (step as unknown as Record<string, unknown>).owner = "x";
    }, /Unknown execution-plan-v1 field/);
  });

  it("refuses a step with no lane", () => {
    refuse((p) => {
      const step = p.steps[0];
      if (step) step.lane = "";
    }, /Malformed execution-plan-v1 step/);
  });

  it("refuses an edge listed twice, and an edge to itself", () => {
    refuse((p) => {
      const edge = p.edges[0];
      if (edge) p.edges.push({ ...edge });
    }, /Duplicate execution-plan-v1 edge/);
    refuse((p) => {
      const edge = p.edges[0];
      if (edge) edge.to = edge.from;
    }, /Malformed execution-plan-v1 edge/);
  });

  it("refuses a human gate its step does not carry", () => {
    refuse((p) => {
      p.gates.push({ issue: "ENG-4", gate: "human", reason: "approval" });
    }, /Human gate contradicts execution step/);
  });

  it("refuses a merged edge that is not a repository-file conflict", () => {
    refuse((p) => {
      const edge = p.edges[0];
      if (edge) edge.completion = "merged";
    }, /Malformed merge-only conflict/);
  });

  it("refuses an issue that is not a key", () => {
    refuse((p) => {
      const step = p.steps[0];
      if (step) step.issue = "not a key";
    }, /Malformed execution-plan-v1 step/);
  });

  it("leaves the unchecked form to callers that check for themselves", () => {
    const p = good();
    const step = p.steps[0];
    if (step) step.lane = "";
    expect(renderExecutionPlan(p)).toContain('"lane": ""');
  });
});

describe("the planner's stamp", () => {
  const md = () => {
    const [chain] = cases as [Case];
    return renderPlan(chain.snap, chain.decision);
  };

  it("is found at the end of a section the planner rendered", () => {
    expect(hasPlannerStamp(md())).toBe(true);
    expect(hasPlannerStamp(`## Outcome\n\nShip it.\n\n${md()}\n`)).toBe(true);
  });

  it("is found in the older form without a date", () => {
    expect(
      hasPlannerStamp(
        "## Execution Plan\n\n`plan-epic:v1 structure=0123456789ab render=0123456789ab`\n",
      ),
    ).toBe(true);
  });

  it("is not found outside the Execution Plan section or inside a fence", () => {
    const stamp = "`plan-epic:v1 structure=0123456789ab render=0123456789ab`";
    expect(hasPlannerStamp(`## Notes\n\n${stamp}\n`)).toBe(false);
    expect(
      hasPlannerStamp(`## Execution Plan\n\n\`\`\`\n${stamp}\n\`\`\`\n`),
    ).toBe(false);
    expect(
      hasPlannerStamp(`## Execution Plan\n\n1. a\n\n## Notes\n\n${stamp}\n`),
    ).toBe(false);
  });

  it("is not found in a hand-written plan, or in prose that merely mentions one", () => {
    expect(hasPlannerStamp("")).toBe(false);
    expect(hasPlannerStamp("## Execution Plan\n\n1. do A\n2. do B\n")).toBe(
      false,
    );
    expect(
      hasPlannerStamp(
        "The stamp `plan-epic:v2 planned=2026-09-01T10:40Z structure=0123456789ab render=0123456789ab` is explained here.",
      ),
    ).toBe(false);
    expect(
      hasPlannerStamp(
        "`plan-epic:v2 planned=2026-09-01T10:40Z structure=nothex render=0123456789ab`",
      ),
    ).toBe(false);
  });
});
