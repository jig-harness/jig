/**
 * What the rendered section looks like for each tracker (keys of every shape,
 * a Mermaid diagram only where the tracker draws one, linked step rows), and
 * that a section an earlier copy of the planner wrote, with plain keys in its
 * step table, is still the planner's own and is recovered.
 */
import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { parseMs } from "../../../../plugin/shared/time.ts";
import { readExecutionPlan } from "../../../../packages/harness/src/shared/pickup/execution-plan.ts";
import { computeChangeset } from "../../../../packages/harness/src/skills/plan-epic/lib/changeset.ts";
import { lint } from "../../../../packages/harness/src/skills/plan-epic/lib/lint.ts";
import type {
  Child,
  Plan,
  Snapshot,
} from "../../../../packages/harness/src/skills/plan-epic/lib/model.ts";
import {
  liveRenderHash,
  liveStructureHash,
  readStamp,
  recoverPlan,
  renderPlan,
  spliceSection,
} from "../../../../packages/harness/src/skills/plan-epic/lib/render.ts";
import { initPlan } from "../../../../packages/harness/src/skills/plan-epic/plan-epic.ts";
import { block, child, plan, snapshot } from "./fixtures.ts";

const at = (iso: string) => parseMs(iso);

/** A snapshot and a plan over `#12`-style keys: two lanes, a dependency, an outside blocker, an override. */
function numbered(): { snap: Snapshot; decision: Plan } {
  const snap = snapshot(
    [
      child("#12", {
        size: "large",
        priority: 2,
        url: "https://tracker.example/acme/app/issues/12",
      }),
      child("#13", {
        priority: 2,
        url: "https://tracker.example/acme/app/issues/13",
      }),
      child("#14", { priority: 4, url: null }),
    ],
    { identifier: "#1", url: "https://tracker.example/acme/app/issues/1" },
  );
  // #40 is outside the epic and blocks #14.
  snap.children[2]?.inverseRelations.push({
    type: "blocks",
    other: {
      identifier: "#40",
      title: "Upstream contract",
      priority: 2,
      state: { name: "Todo", type: "unstarted" },
      labels: [],
    },
  });
  const decision = plan({
    epic: "#1",
    intent: "API first, then the docs",
    criticalPathRationale: "The API gates the release.",
    edges: [
      { from: "#12", to: "#13", kind: "dependency", reason: "needs the API" },
      {
        from: "#40",
        to: "#14",
        kind: "dependency",
        reason: "upstream contract",
      },
    ],
    lanes: [
      { name: "backend", issues: ["#12", "#13"] },
      { name: "docs", issues: ["#14"] },
    ],
    priorityOverrides: [{ issue: "#14", priority: 4, reason: "not urgent" }],
    batches: [{ issues: ["#13", "#14"], reason: "same area" }],
    notes: ["#14 waits on another epic"],
  });
  return { snap, decision };
}

describe("the step table links each issue", () => {
  it("links a child by its url and shows the bare key when the tracker gave none", () => {
    const { snap, decision } = numbered();
    const md = renderPlan(snap, decision, at("2026-09-28T10:40:00Z"));
    expect(md).toContain(
      "| [#12](https://tracker.example/acme/app/issues/12) Title #12 |",
    );
    expect(md).toMatch(/\| 1[a-z]? \| #14 Title #14 \|/);
  });

  it("keeps a url that would break the link out of it", () => {
    const s = snapshot([
      child("ENG-2", { url: "https://tracker.example/a b" }),
    ]);
    const md = renderPlan(
      s,
      plan({ lanes: [{ name: "l", issues: ["ENG-2"] }] }),
    );
    expect(md).toMatch(/\| 1 \| ENG-2 Title ENG-2 \|/);
  });
});

describe("the Mermaid diagram", () => {
  const lanes = [{ name: "l", issues: ["ENG-2", "ENG-3"] }];
  const edges = [
    {
      from: "ENG-2",
      to: "ENG-3",
      kind: "dependency" as const,
      reason: "API first",
    },
  ];

  it("is drawn where the tracker renders it", () => {
    const s = snapshot([child("ENG-2"), child("ENG-3")]);
    const md = renderPlan(s, plan({ lanes, edges }));
    expect(md).toContain("### Execution graph");
    expect(md).toContain("```mermaid");
  });

  it("is left out where it does not, and the step table still carries every link", () => {
    const s = snapshot(
      [child("ENG-2"), child("ENG-3")],
      {},
      {
        settings: { mermaid: false },
      },
    );
    const md = renderPlan(s, plan({ lanes, edges }));
    expect(md).not.toContain("### Execution graph");
    expect(md).not.toContain("mermaid");
    expect(md).toContain("### Steps");
    expect(md).toContain("[ENG-2](https://tracker.example/ENG-2)");
    expect(md).toContain("[ENG-3](https://tracker.example/ENG-3)");
    expect(md).toContain("| ENG-2 (dependency) | ENG-2: API first |");
    expect(readStamp(md)).not.toBeNull();
    expect(readExecutionPlan(md)?.edges).toHaveLength(1);
  });

  it("re-plans a section drawn without a diagram", () => {
    const s = snapshot(
      [child("ENG-2", { priority: 2 }), child("ENG-3", { priority: 2 })],
      {},
      { settings: { mermaid: false } },
    );
    block(s, "ENG-2", "ENG-3");
    const decision = plan({ lanes, edges });
    s.epic.description = spliceSection(
      s.epic.description,
      renderPlan(s, decision),
    ).description;
    expect(initPlan(s)).toEqual(decision);
    expect(computeChangeset(s, decision).rows).toEqual([]);
  });

  it("escapes a key's # so a diagram reads it as text, not as an entity", () => {
    const { snap, decision } = numbered();
    const md = renderPlan(snap, decision);
    const graph = md.split("```mermaid\n")[1]?.split("\n```")[0] ?? "";
    expect(graph).toContain('n__12["#35;12 Title #35;12 · large"]');
    expect(graph).toContain("n__12 ==> n__13");
    expect(graph).toContain('n__40["#35;40 · outside"]');
    expect(graph).not.toMatch(/[^&]#1[0-9]/);
  });
});

describe("keys that are numbers", () => {
  it("renders, stamps and recovers a section whose keys are #12", () => {
    const { snap, decision } = numbered();
    block(snap, "#12", "#13");
    const md = renderPlan(snap, decision, at("2026-09-28T10:40:00Z"));
    expect(readStamp(md)?.planned).toBe("2026-09-28T10:40Z");
    expect(liveRenderHash(md)).toBe(readStamp(md)?.render ?? null);
    expect(md).toContain("**Start now:** #12");
    expect(md).toContain("**Critical path (10 pts):** #12 → #13");
    const recovered = recoverPlan(md);
    expect(recovered?.lanes).toEqual(decision.lanes);
    expect(recovered?.edgeReasons.get("#12>#13")).toEqual({
      kind: "dependency",
      reason: "needs the API",
    });
    expect(recovered?.edgeReasons.get("#40>#14")?.reason).toBe(
      "upstream contract",
    );
    expect(recovered?.priorityOverrides).toEqual(decision.priorityOverrides);
    expect(recovered?.batches).toEqual(decision.batches);
    expect(recovered?.criticalPath).toEqual(["#12", "#13"]);
  });

  it("splices, reads the stamp back and re-plans from the description", () => {
    const { snap, decision } = numbered();
    block(snap, "#12", "#13");
    snap.epic.description = spliceSection(
      "## Outcome\n\nShip it.\n\n## Later\n\nkeep",
      renderPlan(snap, decision),
    ).description.replace(/^- /gm, "* ");
    expect(snap.epic.description).toContain("## Later\n\nkeep");
    expect(readStamp(snap.epic.description)).not.toBeNull();
    expect(initPlan(snap)).toEqual(decision);
    expect(computeChangeset(snap, decision).rows).toEqual([]);
    expect(lint(snap).map((f) => f.code)).not.toContain("plan-stale");
  });

  it("hands the reader a block it accepts, with the keys as given", () => {
    const { snap, decision } = numbered();
    const machine = readExecutionPlan(renderPlan(snap, decision));
    expect(machine?.epic).toBe("#1");
    expect(machine?.steps.map((s) => s.issue)).toEqual(["#12", "#14", "#13"]);
    expect(machine?.edges.map((e) => `${e.from}>${e.to}`)).toEqual([
      "#12>#13",
      "#40>#14",
    ]);
  });

  it("keeps the number of an issue in another repository as the prose it is", () => {
    const { snap, decision } = numbered();
    const noted = { ...decision, notes: ["see acme/other#99 for context"] };
    const md = renderPlan(snap, noted);
    expect(recoverPlan(md)?.notes).toEqual(noted.notes);
  });
});

describe("a flag on the human-in-the-loop label", () => {
  it("makes a gate for the label itself and for any of its facets, and the structure hash follows it", () => {
    for (const label of ["hitl", "hitl:legal"]) {
      const s = snapshot([child("ENG-2"), child("ENG-3")]);
      const decision = plan({
        lanes: [{ name: "l", issues: ["ENG-2", "ENG-3"] }],
      });
      const before = liveStructureHash(s);
      (s.children[0] as Child).labels.push(label);
      expect(liveStructureHash(s)).not.toBe(before);
      const md = renderPlan(s, decision);
      expect(md).toContain("⬡ human gate |");
      expect(
        readExecutionPlan(md)?.steps.find((step) => step.issue === "ENG-2")
          ?.gate,
      ).toBe("human");
    }
  });

  it("follows the repository's own label name, and ignores a similar one", () => {
    const s = snapshot(
      [child("ENG-2"), child("ENG-3")],
      {},
      {
        settings: { hitlLabel: "needs-person" },
      },
    );
    (s.children[0] as Child).labels.push("needs-person:legal");
    (s.children[1] as Child).labels.push("hitl");
    const md = renderPlan(
      s,
      plan({ lanes: [{ name: "l", issues: ["ENG-2", "ENG-3"] }] }),
    );
    const steps = readExecutionPlan(md)?.steps ?? [];
    expect(steps.find((x) => x.issue === "ENG-2")?.gate).toBe("human");
    expect(steps.find((x) => x.issue === "ENG-3")?.gate).toBe("agent");
  });
});

describe("a section written by an earlier copy of the planner", () => {
  const h12 = (text: string) =>
    createHash("sha256").update(text).digest("hex").slice(0, 12);

  /**
   * The section as an earlier copy rendered it: plain keys in the step table
   * and its own wording above it, ended by the unchanged stamp.
   */
  function earlierSection(snap: Snapshot, decision: Plan): string {
    const plain = snapshot(
      snap.children.map((c) => ({ ...c, url: null })),
      snap.epic,
      { settings: snap.settings },
    );
    const body = renderPlan(plain, decision, at("2026-09-01T10:40:00Z"))
      .replace(/\n`plan-epic:v2[^`]*`$/, "")
      .replace(
        /^> Rendered by.*$/m,
        "> Rendered by `/plan-epic` from its plan and the live graph — re-run `/plan-epic ENG-1` to change it; edits inside this section are overwritten.",
      );
    const render = h12(
      body
        .replace(/\s+$/, "")
        .replace(/^Planned \d{4}-\d\d-\d\d by \/plan-epic\n\n/m, ""),
    );
    const structure = readStamp(renderPlan(snap, decision))
      ?.structure as string;
    return `${body}\n\`plan-epic:v2 planned=2026-09-01T10:40Z structure=${structure} render=${render}\``;
  }

  const decision = plan({
    edges: [
      { from: "ENG-2", to: "ENG-3", kind: "dependency", reason: "API first" },
    ],
    lanes: [
      { name: "backend", issues: ["ENG-2", "ENG-3"] },
      { name: "docs", issues: ["ENG-4"] },
    ],
  });
  const fresh = () => {
    const s = snapshot([child("ENG-2"), child("ENG-3"), child("ENG-4")]);
    block(s, "ENG-2", "ENG-3");
    return s;
  };

  it("is still the planner's own: its stamp verifies and its judgment is recovered", () => {
    const s = fresh();
    const old = earlierSection(s, decision);
    expect(old).toMatch(/\| 1a \| ENG-2 Title ENG-2 \|/);
    expect(old).not.toContain("[ENG-2](");
    s.epic.description = spliceSection(s.epic.description, old).description;
    expect(readStamp(s.epic.description)?.version).toBe(2);
    expect(liveRenderHash(s.epic.description)).toBe(
      readStamp(s.epic.description)?.render ?? null,
    );
    expect(initPlan(s)).toEqual(decision);
    expect(lint(s).map((f) => f.code)).not.toContain("plan-stale");
  });

  it("is re-rendered with links as a mechanical row, keeping the minute it was planned", () => {
    const s = fresh();
    s.epic.description = spliceSection(
      s.epic.description,
      earlierSection(s, decision),
    ).description;
    const row = computeChangeset(s, decision).rows.find(
      (r) => r.op.op === "renderPlan",
    );
    expect(row?.needsApproval).toBe(false);
    const markdown = row?.op.op === "renderPlan" ? row.op.markdown : "";
    expect(markdown).toContain("[ENG-2](https://tracker.example/ENG-2)");
    expect(markdown).toContain("`/jig:plan-epic`");
  });

  it("does not recover a table that was edited after stamping, even to link a row", () => {
    const s = fresh();
    const old = earlierSection(s, decision).replace(
      /\| (1[a-z]?) \| ENG-2 /,
      "| $1 | [ENG-2](https://tracker.example/ENG-2) ",
    );
    expect(recoverPlan(old)).toBeNull();
    const unstamped = old.replace(/\n`plan-epic:v2[^`]*`$/, "");
    expect(recoverPlan(unstamped)).toBeNull();
  });
});
