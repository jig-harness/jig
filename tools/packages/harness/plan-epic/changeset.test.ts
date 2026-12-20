/** The changeset: which rows apply on their own, which need approval, and what the approval digest binds. */

import { describe, expect, it } from "bun:test";
import { parseMs } from "../../../../plugin/shared/time.ts";
import {
  computeChangeset,
  digest,
  formatChangeset,
} from "../../../../packages/harness/src/skills/plan-epic/lib/changeset.ts";
import type {
  Child,
  Plan,
} from "../../../../packages/harness/src/skills/plan-epic/lib/model.ts";
import { parsePlan } from "../../../../packages/harness/src/skills/plan-epic/lib/plan.ts";
import {
  liveRenderHash,
  liveStructureHash,
  readStamp,
  renderPlan,
  spliceSection,
} from "../../../../packages/harness/src/skills/plan-epic/lib/render.ts";
import { initPlan } from "../../../../packages/harness/src/skills/plan-epic/plan-epic.ts";
import { block, child, plan, snapshot, stateBy } from "./fixtures.ts";

const at = (iso: string) => parseMs(iso);

describe("computeChangeset", () => {
  it("keeps a manual-ops repository conflict in the plan without wiring a tracker blocker", () => {
    const snap = snapshot([
      child("ENG-2", { labels: ["manual-ops"] }),
      child("ENG-3"),
    ]);
    const p = plan({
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
    expect(
      computeChangeset(snap, p).rows.some((r) => r.op.op === "addBlocks"),
    ).toBe(false);
    const rendered = renderPlan(snap, p);
    // A merge-only conflict is not a tracker blocker, but the predecessor is
    // still open. The pickup flow can verify its PR merge separately.
    expect(rendered).toContain("**Start now:** ENG-2\n");
    expect(rendered).not.toContain("**Start now:** ENG-2, ENG-3");
    expect(rendered).toContain("### Steps");
    expect(rendered).toContain("ENG-2 (conflict, after merge)");
    expect(rendered).toContain("overlapping files: src/a.ts");
    (snap.children[0] as Child).state = stateBy("Ops Pending");
    expect(renderPlan(snap, p)).toContain("**Start now:** ENG-2, ENG-3");
    snap.epic.description = spliceSection(
      snap.epic.description,
      rendered,
    ).description;
    expect(liveStructureHash(snap)).toBe(
      readStamp(rendered)?.structure as string,
    );
    expect(initPlan(snap).edges).toEqual(p.edges);
    p.edges[0] = {
      ...(p.edges[0] as Plan["edges"][number]),
      conflictSurfaceKinds: ["repository-files", "shared-data"],
    };
    // Whatever its surfaces, a conflict is never a native relation.
    expect(
      computeChangeset(snap, p).rows.some((r) => r.op.op === "addBlocks"),
    ).toBe(false);
  });
  it("uses a verified manual-ops assertion for an outside-epic predecessor", () => {
    const snap = snapshot([child("ENG-2"), child("ENG-3")]);
    const edge = {
      from: "ENG-90",
      to: "ENG-2",
      kind: "conflict" as const,
      reason: "same file",
      conflictSurfaceKinds: ["repository-files"] as const,
      conflictFiles: ["src/a.ts"],
    };
    const base = plan({
      edges: [
        { ...edge, conflictSurfaceKinds: [...edge.conflictSurfaceKinds] },
      ],
      lanes: [{ name: "l", issues: ["ENG-2", "ENG-3"] }],
    });
    expect(
      computeChangeset(snap, base).rows.some((r) => r.op.op === "addBlocks"),
    ).toBe(false);
    const verified = plan({
      ...base,
      edges: [
        {
          ...(base.edges[0] as Plan["edges"][number]),
          manualOpsPredecessor: true,
        },
      ],
    });
    expect(parsePlan(verified).edges).toEqual(verified.edges);
    expect(
      computeChangeset(snap, verified).rows.some(
        (r) => r.op.op === "addBlocks",
      ),
    ).toBe(false);
    snap.epic.description = spliceSection(
      snap.epic.description,
      renderPlan(snap, verified),
    ).description;
    expect(initPlan(snap).edges).toEqual(verified.edges);
  });
  it("does not recover merge-only edges after a child endpoint becomes terminal", () => {
    const snap = snapshot([
      child("ENG-2", { labels: ["manual-ops"] }),
      child("ENG-3"),
    ]);
    const p = plan({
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
    snap.epic.description = spliceSection(
      snap.epic.description,
      renderPlan(snap, p),
    ).description;
    (snap.children[0] as Child).state = stateBy("Done");
    expect(initPlan(snap).edges).toEqual([]);
  });
  it("does not recover a merge-only edge whose OUTSIDE-epic predecessor has gone Canceled", () => {
    const snap = snapshot([child("ENG-2")]);
    const p = plan({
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
    });
    snap.epic.description = spliceSection(
      snap.epic.description,
      renderPlan(snap, p),
    ).description;
    // ENG-90 is not a child of this epic, so its Canceled state is only
    // discoverable via a relation on the one real child — the same shape a
    // live tracker read would carry even though a manual-ops conflict edge
    // itself stays unwired.
    (snap.children[0] as Child).inverseRelations.push({
      type: "related",
      other: {
        identifier: "ENG-90",
        title: "Title ENG-90",
        priority: 3,
        state: { name: "Canceled", type: "canceled" },
        labels: [],
      },
    });
    expect(initPlan(snap).edges).toEqual([]);
  });
  it("splits auto rows from approval rows as the planner decides", () => {
    const snap = snapshot([
      child("ENG-2"),
      child("ENG-3"),
      child("ENG-4"),
      child("ENG-6", { state: stateBy("Canceled") }),
    ]);
    block(snap, "ENG-3", "ENG-4"); // live, dropped by the plan → approval
    block(snap, "ENG-6", "ENG-2"); // blocker canceled → stale, auto
    const cs = computeChangeset(
      snap,
      plan({
        edges: [
          { from: "ENG-2", to: "ENG-3", kind: "dependency", reason: "r" },
        ],
        lanes: [{ name: "l", issues: ["ENG-2", "ENG-3"] }],
        closures: [{ issue: "ENG-4", as: "canceled", reason: "obsolete" }],
      }),
    );
    const by = new Map(cs.rows.map((r) => [r.key, r.needsApproval]));
    expect(by.get("edge+:ENG-2>ENG-3")).toBe(false);
    expect(by.get("edge-:ENG-6>ENG-2")).toBe(false);
    expect(by.get("edge-:ENG-3>ENG-4")).toBe(true);
    expect(by.get("close:ENG-4:canceled")).toBe(true);
    // epic priority 2; ENG-2→ENG-3 is the critical path → both High (2), from Medium (3)
    expect(by.get("prio:ENG-2:3>2")).toBe(true);
    expect(by.get("prio:ENG-3:3>2")).toBe(true);
    expect([...by.keys()].some((k) => k.startsWith("render:"))).toBe(true);
    expect(formatChangeset(cs)).toContain(`--approve ${digest(cs)}`);
  });

  it("the digest changes when the approval rows change", () => {
    const snap = snapshot([child("ENG-2"), child("ENG-3")]);
    const base = plan({ lanes: [{ name: "l", issues: ["ENG-2", "ENG-3"] }] });
    const d1 = digest(computeChangeset(snap, base));
    const d2 = digest(
      computeChangeset(snap, {
        ...base,
        priorityOverrides: [{ issue: "ENG-3", priority: 1, reason: "x" }],
      }),
    );
    expect(d1).not.toBe(d2);
  });

  it("keeps a render approval digest stable across a UTC minute boundary", () => {
    const s = snapshot([child("ENG-2")], {
      description: "## Execution Plan\n\nHand-written plan",
    });
    const cs = computeChangeset(
      s,
      plan({
        intent: "Retain planned=2026-09-01T01:00Z as an authored example",
        lanes: [{ name: "l", issues: ["ENG-2"] }],
      }),
    );
    const render = cs.rows.find((r) => r.op.op === "renderPlan");
    if (render?.op.op !== "renderPlan") throw new Error("missing render");
    const renderOp = render.op;
    expect(render.needsApproval).toBe(true);
    const shifted = {
      ...cs,
      rows: cs.rows.map((r) =>
        r === render
          ? {
              ...r,
              op: {
                ...renderOp,
                markdown: renderOp.markdown
                  .replace(
                    /^(`plan-epic:v2 )planned=\d{4}-\d\d-\d\dT\d\d:\d\dZ(?= structure=)/m,
                    "$1planned=2026-09-29T11:00Z",
                  )
                  .replace(
                    /^Planned \d{4}-\d\d-\d\d by \/plan-epic$/m,
                    "Planned 2026-09-29 by /plan-epic",
                  ),
              },
            }
          : r,
      ),
    };
    expect(digest(shifted)).toBe(digest(cs));
    expect(renderOp.markdown).toContain(
      "planned=2026-09-01T01:00Z as an authored example",
    );
    const changedProse = {
      ...cs,
      rows: cs.rows.map((r) =>
        r === render
          ? {
              ...r,
              op: {
                ...renderOp,
                markdown: renderOp.markdown.replace(
                  "as an authored example",
                  "as changed prose",
                ),
              },
            }
          : r,
      ),
    };
    expect(digest(changedProse)).not.toBe(digest(cs));
  });

  it("the digest also changes when only a gated row's reason drifts — the key alone is not enough", () => {
    // Same issue, same `as`, same `duplicateOf` — an unchanged `close:...`
    // key — but a different reason. An approval for one must not authorize
    // the other; only the full row content binds the digest.
    const snap = snapshot([child("ENG-2")]);
    const base = plan({
      closures: [{ issue: "ENG-2", as: "done", reason: "shipped in #100" }],
    });
    const changed = plan({
      closures: [{ issue: "ENG-2", as: "done", reason: "actually obsolete" }],
    });
    const csBase = computeChangeset(snap, base);
    const csChanged = computeChangeset(snap, changed);
    expect(csBase.rows.map((r) => r.key)).toEqual(
      csChanged.rows.map((r) => r.key),
    );
    expect(digest(csBase)).not.toBe(digest(csChanged));
  });

  it("escalates an addition to approval when applying it alone would complete a cycle with a still-live blocker awaiting approval — even indirectly, through a third node", () => {
    const snap = snapshot([child("ENG-2"), child("ENG-3"), child("ENG-4")]);
    block(snap, "ENG-2", "ENG-3"); // live, dropped → needs approval to remove
    block(snap, "ENG-3", "ENG-4"); // live, dropped → needs approval to remove
    const cs = computeChangeset(
      snap,
      plan({
        // ENG-4 → ENG-2 would close a 3-cycle with the two live edges above,
        // for as long as their removal stays pending.
        edges: [
          { from: "ENG-4", to: "ENG-2", kind: "dependency", reason: "r" },
        ],
        lanes: [{ name: "l", issues: ["ENG-2", "ENG-3", "ENG-4"] }],
      }),
    );
    const by = new Map(cs.rows.map((r) => [r.key, r.needsApproval]));
    expect(by.get("edge+:ENG-4>ENG-2")).toBe(true);
    expect(by.get("edge-:ENG-2>ENG-3")).toBe(true);
    expect(by.get("edge-:ENG-3>ENG-4")).toBe(true);
  });

  it("does not escalate an addition that reverses nothing live", () => {
    const snap = snapshot([child("ENG-2"), child("ENG-3")]);
    const cs = computeChangeset(
      snap,
      plan({
        edges: [
          { from: "ENG-2", to: "ENG-3", kind: "dependency", reason: "r" },
        ],
        lanes: [{ name: "l", issues: ["ENG-2", "ENG-3"] }],
      }),
    );
    expect(
      cs.rows.find((r) => r.key === "edge+:ENG-2>ENG-3")?.needsApproval,
    ).toBe(false);
  });

  it("escalates a cycle in one component even when a DIFFERENT, unescalatable cycle exists in another", () => {
    // ENG-2 ↔ ENG-3: a pre-existing live cycle the plan DROPS entirely —
    // both removals need approval on their own merits, and neither is an
    // addition, so there is nothing here for the escalation loop itself to
    // fix. ENG-4 ↔ ENG-5: a SEPARATE cycle formed by a still-live,
    // removal-pending edge plus this plan's own auto addition. A
    // single-cycle search sorted by identifier finds the ENG-2/ENG-3 cycle
    // FIRST (nothing in it is escalatable) and must not stop there — the
    // ENG-4/ENG-5 cycle is a real problem this plan introduces and must
    // still be caught.
    const snap = snapshot([
      child("ENG-2"),
      child("ENG-3"),
      child("ENG-4"),
      child("ENG-5"),
    ]);
    block(snap, "ENG-2", "ENG-3");
    block(snap, "ENG-3", "ENG-2");
    block(snap, "ENG-5", "ENG-4"); // live, dropped by the plan → removal needs approval
    const cs = computeChangeset(
      snap,
      plan({
        // The plan drops ENG-2↔ENG-3 entirely (not its concern) and only
        // wires the new ENG-4→ENG-5.
        edges: [
          { from: "ENG-4", to: "ENG-5", kind: "dependency", reason: "r" },
        ],
        lanes: [{ name: "l", issues: ["ENG-2", "ENG-3", "ENG-4", "ENG-5"] }],
      }),
    );
    const by = new Map(cs.rows.map((r) => [r.key, r.needsApproval]));
    expect(by.get("edge+:ENG-4>ENG-5")).toBe(true);
    expect(by.get("edge-:ENG-5>ENG-4")).toBe(true);
    // The pre-existing ENG-2/ENG-3 cycle's own removals need approval
    // regardless of escalation (neither side is canceled) — pinned here so
    // an SCC pass over that component cannot somehow flip either to `false`
    // as a side effect.
    expect(by.get("edge-:ENG-2>ENG-3")).toBe(true);
    expect(by.get("edge-:ENG-3>ENG-2")).toBe(true);
  });

  it("treats a hand-edited section as untrustworthy even though its stamp numbers are untouched", () => {
    const snap = snapshot([child("ENG-2"), child("ENG-3")]);
    const p = plan({
      edges: [{ from: "ENG-2", to: "ENG-3", kind: "dependency", reason: "r" }],
      lanes: [{ name: "l", issues: ["ENG-2", "ENG-3"] }],
    });
    snap.epic.description = spliceSection(
      snap.epic.description,
      renderPlan(snap, p),
    ).description;
    // Nothing changed yet — the stamp is trustworthy, so there is nothing
    // for computeChangeset to do.
    expect(
      computeChangeset(snap, p).rows.some((r) => r.op.op === "renderPlan"),
    ).toBe(false);
    // A human edits the rendered BODY — the intent line — but leaves the
    // stamp line (same old numbers) exactly as it was. `?? undefined`
    // normalizes liveRenderHash's `null` onto the same `string | undefined`
    // shape as `readStamp(...)?.render` — `toBe` otherwise has no overload
    // matching two differently-nullable operands.
    expect(liveRenderHash(snap.epic.description) ?? undefined).toBe(
      readStamp(snap.epic.description)?.render,
    );
    snap.epic.description = snap.epic.description.replace(
      "**Intent:** A before B",
      "**Intent:** something a human typed",
    );
    expect(liveRenderHash(snap.epic.description) ?? undefined).not.toBe(
      readStamp(snap.epic.description)?.render,
    );
    const cs = computeChangeset(snap, p);
    const row = cs.rows.find((r) => r.op.op === "renderPlan");
    expect(row?.needsApproval).toBe(true);
    expect(row?.op.op === "renderPlan" ? row.op.replaced : undefined).toContain(
      "something a human typed",
    );
  });

  it("requires approval when a v2-looking stamp is invalid, even if the section splices as stamped", () => {
    const snap = snapshot([child("ENG-2")]);
    const p = plan({ lanes: [{ name: "l", issues: ["ENG-2"] }] });
    const invalid = renderPlan(snap, p, at("2026-09-28T10:40:00Z"))
      .replace(/ planned=2026-09-28T10:40Z/, "")
      .replace("**Intent:** A before B", "**Intent:** changed by a human");
    expect(readStamp(invalid)).toBeNull();
    expect(spliceSection(invalid, renderPlan(snap, p)).replaced).toBe(
      "stamped",
    );
    snap.epic.description = invalid;
    const row = computeChangeset(snap, p).rows.find(
      (r) => r.op.op === "renderPlan",
    );
    expect(row?.needsApproval).toBe(true);
    expect(row?.op.op === "renderPlan" ? row.op.replaced : "").toContain(
      "changed by a human",
    );
  });

  it("reads keys of every tracker: rows for #12-style keys", () => {
    const snap = snapshot([child("#12"), child("#13"), child("#14")], {
      identifier: "#1",
    });
    block(snap, "#13", "#14");
    const cs = computeChangeset(
      snap,
      plan({
        epic: "#1",
        edges: [{ from: "#12", to: "#13", kind: "dependency", reason: "r" }],
        lanes: [{ name: "l", issues: ["#12", "#13", "#14"] }],
        closures: [
          { issue: "#14", as: "duplicate", duplicateOf: "#12", reason: "same" },
        ],
      }),
    );
    const by = new Map(cs.rows.map((r) => [r.key, r.needsApproval]));
    expect(by.get("edge+:#12>#13")).toBe(false);
    expect(by.get("edge-:#13>#14")).toBe(true);
    expect(by.get("close:#14:duplicate:#12")).toBe(true);
    const removal = cs.rows.find((r) => r.key === "edge-:#13>#14");
    expect(removal?.op).toEqual({
      op: "removeRelation",
      from: "#13",
      to: "#14",
      reason: "not in the plan",
    });
    expect(formatChangeset(cs)).toContain("remove #13 blocks #14");
  });

  it("removes a blocker whose source was closed as a duplicate without approval", () => {
    const snap = snapshot([
      child("ENG-2"),
      child("ENG-3", { state: stateBy("Duplicate") }),
    ]);
    block(snap, "ENG-3", "ENG-2");
    const cs = computeChangeset(
      snap,
      plan({ lanes: [{ name: "l", issues: ["ENG-2"] }] }),
    );
    expect(
      cs.rows.find((r) => r.key === "edge-:ENG-3>ENG-2")?.needsApproval,
    ).toBe(false);
  });
});
