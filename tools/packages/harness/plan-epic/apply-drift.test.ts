/**
 * `applyPlan` when something moves or fails mid-run: a write that fails
 * leaves a partial apply with its audit; a change a person makes between the
 * approved read and a write stops the run, never becoming the new baseline;
 * a child waiting on an operator step closes only on the repository's check.
 */
import { describe, expect, it } from "bun:test";
import {
  applyPlan,
  DriftError,
  PartialApplyError,
} from "../../../../packages/harness/src/skills/plan-epic/lib/apply.ts";
import type { OpsCheck } from "../../../../packages/harness/src/skills/plan-epic/lib/model.ts";
import { PlanError } from "../../../../packages/harness/src/skills/plan-epic/lib/plan.ts";
import { fetchSnapshot } from "../../../../packages/harness/src/skills/plan-epic/lib/tracker-read.ts";
import {
  ctx,
  descriptionOf,
  epicTracker,
  now,
  thePlan,
} from "./apply-fixtures.ts";
import { failure } from "../../../../packages/harness/src/skills/plan-epic/lib/failure.ts";
import { plan } from "./fixtures.ts";
import {
  type MemoryTracker,
  memoryIssue,
  memoryState,
} from "./memory-tracker.ts";

/** Propose, then return the digest a person would approve. */
async function proposed(t: MemoryTracker): Promise<string> {
  return (await applyPlan(t, "ENG-1", thePlan, null, ctx, now)).digest;
}

/** The error an approved apply stopped with. */
async function stoppedWith(t: MemoryTracker, digest: string) {
  const error = await applyPlan(t, "ENG-1", thePlan, digest, ctx, now).catch(
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(PartialApplyError);
  return error as PartialApplyError;
}

describe("a write that fails", () => {
  it("stops with the rows that landed, still posts the audit comment, and a rerun finishes", async () => {
    const t = epicTracker();
    const digest = await proposed(t);
    t.failOn = (op, args) =>
      op === "relate" && args === "ENG-2 blocks ENG-3"
        ? new Error("tracker unavailable")
        : undefined;
    const error = await stoppedWith(t, digest);
    expect(error.cause).toMatchObject({ message: "tracker unavailable" });
    expect(error.applied.map((r) => r.key)).toEqual(["edge-:ENG-3>ENG-2"]);
    expect(error.digest).toBe(digest);
    expect(error.auditCommentError).toBeNull();
    expect(t.commentsOn("ENG-1").at(-1)).toContain("`edge-:ENG-3>ENG-2`");
    expect(t.commentsOn("ENG-1").at(-1)).toContain("verification incomplete");
    expect(descriptionOf(t)).not.toContain("Execution Plan");
    // Nothing after the failed row ran.
    expect(t.writes.some((w) => w.startsWith("transition"))).toBe(false);

    t.failOn = () => undefined;
    const rerun = await applyPlan(t, "ENG-1", thePlan, digest, ctx, now).catch(
      (e: unknown) => e,
    );
    // The removal that landed shifts the changeset, so the old digest no
    // longer matches: the rerun proposes again rather than writing blind.
    expect(rerun).toBeInstanceOf(DriftError);
    const again = await applyPlan(t, "ENG-1", thePlan, null, ctx, now);
    const finished = await applyPlan(
      t,
      "ENG-1",
      thePlan,
      again.digest,
      ctx,
      now,
    );
    expect(finished.residue).toEqual([]);
    expect(descriptionOf(t)).toContain("## Execution Plan");
  });

  for (const [name, op, args] of [
    ["a priority change", "updateIssue", "ENG-2 priority"],
    ["a closure's state change", "transition", "ENG-4 duplicate"],
    ["the description", "updateIssue", "ENG-1 description"],
    ["a relation removal", "unrelate", "ENG-3 blocks ENG-2"],
  ] as const) {
    it(`reports ${name} that fails as a partial apply`, async () => {
      const t = epicTracker();
      const digest = await proposed(t);
      t.failOn = (o, a) =>
        o === op && a === args ? new Error("boom") : undefined;
      const error = await stoppedWith(t, digest);
      expect(error.message).toContain("boom");
      expect(error.applied.length).toBeLessThan(6);
    });
  }

  it("reports a failed audit comment alongside the partial apply", async () => {
    const t = epicTracker();
    const digest = await proposed(t);
    t.failOn = (op, args) => {
      if (op === "relate" && args === "ENG-2 blocks ENG-3")
        return new Error("boom");
      return op === "postComment" && args === "ENG-1"
        ? new Error("comments down")
        : undefined;
    };
    const error = await stoppedWith(t, digest);
    expect(error.auditCommentError).toBe("comments down");
  });

  it("is a partial apply when the read after the writes fails", async () => {
    const t = epicTracker();
    const digest = await proposed(t);
    // The run's own reads succeed up to the plan section (the approved
    // snapshot's listing, then the epic's check before its description is
    // written); the check after it is the last snapshot read, whose first
    // listing fails.
    let listings = 0;
    t.failOn = (op) =>
      op === "listChildren" && ++listings === 3
        ? new Error("verification read failed")
        : undefined;
    const error = await stoppedWith(t, digest);
    expect(error.cause).toMatchObject({ message: "verification read failed" });
    expect(error.applied.length).toBeGreaterThan(0);
    expect(descriptionOf(t)).toContain("## Execution Plan");
  });
});

describe("a change made between the approved read and a write", () => {
  it("stops before a closure when the child moved, writing nothing further", async () => {
    const t = epicTracker();
    const digest = await proposed(t);
    let moved = false;
    t.failOn = (op) => {
      if (op === "unrelate" && !moved) {
        moved = true;
        // A person starts the duplicate while the run is writing relations.
        t.issue("ENG-4").state = memoryState("in_progress");
      }
      return undefined;
    };
    const error = await stoppedWith(t, digest);
    expect(error.cause).toBeInstanceOf(DriftError);
    expect(String(error.cause)).toContain("ENG-4 differs");
    expect(String(error.cause)).toContain("state");
    expect(t.writes.some((w) => w.startsWith("transition"))).toBe(false);
    expect(t.writes.some((w) => w.includes("description"))).toBe(false);
    expect(t.issue("ENG-4").state).toEqual(memoryState("in_progress"));
  });

  it("stops before a priority write when a person changed that priority", async () => {
    const t = epicTracker();
    const digest = await proposed(t);
    let moved = false;
    t.failOn = (op) => {
      if (op === "relate" && !moved) {
        moved = true;
        t.issue("ENG-3").priority = 1;
      }
      return undefined;
    };
    const error = await stoppedWith(t, digest);
    expect(error.cause).toBeInstanceOf(DriftError);
    expect(String(error.cause)).toContain("priority (expected 3, found 1)");
    expect(t.issue("ENG-3").priority).toBe(1);
    expect(t.writes.filter((w) => w.endsWith("priority"))).toEqual([]);
  });

  it("stops when a person adds a relation to a child the run is about to write", async () => {
    const t = epicTracker();
    const digest = await proposed(t);
    let moved = false;
    t.failOn = (op) => {
      if (op === "unrelate" && !moved) {
        moved = true;
        t.block("ENG-8", "ENG-2");
      }
      return undefined;
    };
    const error = await stoppedWith(t, digest);
    expect(error.cause).toBeInstanceOf(DriftError);
    expect(String(error.cause)).toContain("relations");
  });

  it("stops at the first mismatch the write itself does not explain, read back after it", async () => {
    const t = epicTracker();
    const digest = await proposed(t);
    // The tracker swallows the new blocker: the read-back shows no relation.
    t.relate = async (key, type, target) => {
      t.writes.push(`relate ${key} ${type} ${target}`);
    };
    const error = await stoppedWith(t, digest);
    expect(error.cause).toBeInstanceOf(DriftError);
    expect(String(error.cause)).toContain("when read back after the write");
    expect(t.writes.some((w) => w.includes("description"))).toBe(false);
    // The write returned, so the row is reported as written, unverified.
    expect(error.unverified.map((r) => r.key)).toEqual(["edge+:ENG-2>ENG-3"]);
    expect(error.applied.map((r) => r.key)).not.toContain("edge+:ENG-2>ENG-3");
    const audit = t.commentsOn("ENG-1").at(-1) ?? "";
    expect(audit).toContain("Written, unverified");
    expect(audit).toContain("`edge+:ENG-2>ENG-3`");
    expect(failure(error).lines.join("\n")).toContain(
      "Written, unverified (the read-back failed): edge+:ENG-2>ENG-3",
    );
  });

  it("stops before the plan section when a child was added to the epic after the approved read", async () => {
    const t = epicTracker();
    const digest = await proposed(t);
    let added = false;
    t.failOn = (op) => {
      if (op === "transition" && !added) {
        added = true;
        t.add(memoryIssue("ENG-6", { parent: "ENG-1" }));
      }
      return undefined;
    };
    const error = await stoppedWith(t, digest);
    expect(error.cause).toBeInstanceOf(DriftError);
    expect(String(error.cause)).toContain("the children of ENG-1 differ");
    expect(descriptionOf(t)).not.toContain("Execution Plan");
  });

  it("stops before the plan section when the epic itself moved after the approved read", async () => {
    const t = epicTracker();
    const digest = await proposed(t);
    let moved = false;
    t.failOn = (op) => {
      if (op === "transition" && !moved) {
        moved = true;
        t.issue("ENG-1").priority = 1;
      }
      return undefined;
    };
    const error = await stoppedWith(t, digest);
    expect(error.cause).toBeInstanceOf(DriftError);
    expect(String(error.cause)).toContain("ENG-1 differs");
    expect(String(error.cause)).toContain("priority");
    expect(descriptionOf(t)).not.toContain("Execution Plan");
  });

  it("does not render the plan section over a planned edge the tracker no longer holds", async () => {
    const t = epicTracker();
    const kept = plan({
      edges: [
        { from: "ENG-3", to: "ENG-2", kind: "dependency", reason: "existing" },
      ],
      lanes: [{ name: "backend", issues: ["ENG-2", "ENG-3"] }],
      closures: [{ issue: "ENG-4", as: "canceled", reason: "superseded" }],
    });
    const first = await applyPlan(t, "ENG-1", kept, null, ctx, now);
    let removed = false;
    t.failOn = (op, args) => {
      if (op === "transition" && args === "ENG-4 canceled" && !removed) {
        removed = true;
        t.blocks = t.blocks.filter(
          ([f, to]) => !(f === "ENG-3" && to === "ENG-2"),
        );
      }
      return undefined;
    };
    const error = await applyPlan(
      t,
      "ENG-1",
      kept,
      first.digest,
      ctx,
      now,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PartialApplyError);
    const cause = (error as PartialApplyError).cause;
    expect(cause).toBeInstanceOf(DriftError);
    expect(String(cause)).toContain("ENG-3 should hold blocks:ENG-2");
    expect(descriptionOf(t)).not.toContain("Execution Plan");
  });

  it("refuses to overwrite a plan section a person edited during the run", async () => {
    const t2 = epicTracker();
    t2.issue("ENG-1").description =
      "## Outcome\n\n- ship it\n\n## Execution Plan\n\nhand-written";
    const proposal = await applyPlan(t2, "ENG-1", thePlan, null, ctx, now);
    let edited = false;
    t2.failOn = (op) => {
      if (op === "transition" && !edited) {
        edited = true;
        t2.issue("ENG-1").description =
          "## Outcome\n\n- ship it\n\n## Execution Plan\n\nedited meanwhile";
      }
      return undefined;
    };
    const error = await applyPlan(
      t2,
      "ENG-1",
      thePlan,
      proposal.digest,
      ctx,
      now,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PartialApplyError);
    expect(String((error as PartialApplyError).cause)).toContain(
      "changed since this row was computed",
    );
    expect(descriptionOf(t2)).toContain("edited meanwhile");
  });

  it("keeps a person's edit outside the section", async () => {
    const t = epicTracker();
    const digest = await proposed(t);
    let edited = false;
    t.failOn = (op) => {
      if (op === "transition" && !edited) {
        edited = true;
        t.issue("ENG-1").description += "\n\n## Notes\n\nadded meanwhile";
      }
      return undefined;
    };
    await applyPlan(t, "ENG-1", thePlan, digest, ctx, now);
    expect(descriptionOf(t)).toContain("added meanwhile");
    expect(descriptionOf(t)).toContain("## Execution Plan");
  });

  it("stops with an explained failure instead of a residue loop when the tracker alters the saved section beyond canonicalisation", async () => {
    const t = epicTracker();
    // Simulate a tracker that mutates prose inside the saved section in a way
    // the canonical form cannot reconcile.
    t.rewriteMarkdown = (text) =>
      text.replace("Parallel steps share a number", "Steps mutated by tracker");
    const proposal = await applyPlan(t, "ENG-1", thePlan, null, ctx, now);
    const commentsBefore = t.commentsOn("ENG-1").length;

    const error = await stoppedWith(t, proposal.digest);
    expect(error.cause).toBeInstanceOf(Error);
    expect((error.cause as Error).name).toBe("RenderVerificationError");
    expect(error.message).toMatch(/tracker.*changed|changed.*on save/i);
    expect(error.unverified.map((r) => r.key)).toEqual([
      expect.stringMatching(/^render:/),
    ]);
    expect(error.applied.map((r) => r.key)).not.toContain(
      error.unverified[0]?.key,
    );
    // At most one audit comment for that write, recording the unverified render.
    expect(t.commentsOn("ENG-1")).toHaveLength(commentsBefore + 1);
    expect(t.commentsOn("ENG-1").at(-1)).toContain("Written, unverified");
    expect(failure(error).code).toBe(15);

    // A second run without a person's approval must not rewrite the section or
    // post a second audit comment.
    const writesAfterFirst = t.writes.length;
    const commentsAfterFirst = t.commentsOn("ENG-1").length;
    const retry = await applyPlan(t, "ENG-1", thePlan, null, ctx, now);
    expect(retry.applied).toEqual([]);
    expect(retry.residue).toEqual([]);
    expect(retry.pendingApproval.map((r) => r.op.op)).toEqual(["renderPlan"]);
    expect(t.writes.length).toBe(writesAfterFirst);
    expect(t.commentsOn("ENG-1")).toHaveLength(commentsAfterFirst);

    // Re-running with the stale digest from the first run is refused as drift
    // without rewriting or commenting.
    await expect(
      applyPlan(t, "ENG-1", thePlan, proposal.digest, ctx, now),
    ).rejects.toBeInstanceOf(DriftError);
    expect(t.writes.length).toBe(writesAfterFirst);
    expect(t.commentsOn("ENG-1")).toHaveLength(commentsAfterFirst);
  });

  it("also stops with RenderVerificationError on a mechanical render when the tracker alters the saved section", async () => {
    const t = epicTracker();
    // Set up an epic with no approval rows so renderPlan runs mechanically.
    t.blocks = [];
    t.issue("ENG-2").priority = 2;
    t.issue("ENG-3").priority = 2;
    t.issue("ENG-4").state = memoryState("done");
    const mechPlan = plan({
      edges: [
        { from: "ENG-2", to: "ENG-3", kind: "dependency", reason: "needs API" },
      ],
      lanes: [{ name: "backend", issues: ["ENG-2", "ENG-3"] }],
    });
    t.rewriteMarkdown = (text) =>
      text.replace("Parallel steps share a number", "Steps mutated by tracker");

    const error = await applyPlan(t, "ENG-1", mechPlan, null, ctx, now).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(PartialApplyError);
    const partial = error as PartialApplyError;
    expect((partial.cause as Error).name).toBe("RenderVerificationError");
    expect(partial.applied.map((r) => r.key)).toEqual(["edge+:ENG-2>ENG-3"]);
    expect(partial.unverified.map((r) => r.key)).toEqual([
      expect.stringMatching(/^render:/),
    ]);
    expect(t.commentsOn("ENG-1")).toHaveLength(1);

    // A second mechanical run neither rewrites the section nor posts a second comment.
    const writesAfterFirst = t.writes.length;
    const retry = await applyPlan(t, "ENG-1", mechPlan, null, ctx, now);
    expect(retry.applied).toEqual([]);
    expect(retry.residue).toEqual([]);
    expect(retry.pendingApproval.map((r) => r.op.op)).toEqual(["renderPlan"]);
    expect(t.writes.length).toBe(writesAfterFirst);
    expect(t.commentsOn("ENG-1")).toHaveLength(1);
  });

  it("stops with RenderVerificationError when the tracker strips or corrupts the stamp line on save", async () => {
    const t = epicTracker();
    t.rewriteMarkdown = (text) =>
      text.replace(/`plan-epic:v2[^`]*`/, "plan-epic:v2 corrupted");
    const proposal = await applyPlan(t, "ENG-1", thePlan, null, ctx, now);
    const commentsBefore = t.commentsOn("ENG-1").length;

    const error = await stoppedWith(t, proposal.digest);
    expect((error.cause as Error).name).toBe("RenderVerificationError");
    expect(error.message).toContain("untrustworthy");
    expect(error.unverified.map((r) => r.key)).toEqual([
      expect.stringMatching(/^render:/),
    ]);
    expect(t.commentsOn("ENG-1")).toHaveLength(commentsBefore + 1);
    expect(failure(error).code).toBe(15);

    // Without approval, a second run does not rewrite or post another comment.
    const writesAfterFirst = t.writes.length;
    const retry = await applyPlan(t, "ENG-1", thePlan, null, ctx, now);
    expect(retry.applied).toEqual([]);
    expect(retry.pendingApproval.map((r) => r.op.op)).toEqual(["renderPlan"]);
    expect(t.writes.length).toBe(writesAfterFirst);
    expect(t.commentsOn("ENG-1")).toHaveLength(commentsBefore + 1);
  });

  it("leaves a dropped structure-only stamp refresh as residue rather than misclassifying it as a tracker rewrite", async () => {
    const t = epicTracker();
    const proposal = await applyPlan(t, "ENG-1", thePlan, null, ctx, now);
    await applyPlan(t, "ENG-1", thePlan, proposal.digest, ctx, now);
    // Simulate a stale structure hash with the same render hash, so apply owes
    // a mechanical structure-only refresh.
    t.issue("ENG-1").description = t
      .issue("ENG-1")
      .description.replace(/structure=[0-9a-f]{12}/, "structure=000000000000");
    // The tracker silently drops the description update.
    t.updateIssue = async (key, patch) => {
      t.writes.push(`updateIssue ${key} ${Object.keys(patch).join(",")}`);
    };

    const result = await applyPlan(t, "ENG-1", thePlan, null, ctx, now);
    expect(result.residue.map((r) => r.op.op)).toEqual(["renderPlan"]);
  });

  it("explains when the tracker alters only the stamp's structure field on save", async () => {
    const t = epicTracker();
    t.rewriteMarkdown = (text) =>
      text.replace(/structure=[0-9a-f]{12}/, "structure=ffffffffffff");
    const proposal = await applyPlan(t, "ENG-1", thePlan, null, ctx, now);

    const error = await stoppedWith(t, proposal.digest);
    expect((error.cause as Error).name).toBe("RenderVerificationError");
    expect(error.message).toContain("stamp metadata altered");
    expect(failure(error).code).toBe(15);
  });

  it("leaves a dropped overwrite of a hand-edited section at a later minute as residue", async () => {
    const t = epicTracker();
    const proposal = await applyPlan(t, "ENG-1", thePlan, null, ctx, now);
    await applyPlan(t, "ENG-1", thePlan, proposal.digest, ctx, now);
    // A person hand-edits the body while leaving the original stamp untouched.
    t.issue("ENG-1").description = t
      .issue("ENG-1")
      .description.replace("**Intent:** A before B", "**Intent:** hand edit");
    const later = () => now() + 40 * 60 * 1000;
    const repropose = await applyPlan(t, "ENG-1", thePlan, null, ctx, later);
    expect(repropose.pendingApproval.map((r) => r.op.op)).toEqual([
      "renderPlan",
    ]);
    // The tracker silently drops the description update at the later timestamp.
    t.updateIssue = async (key, patch) => {
      t.writes.push(`updateIssue ${key} ${Object.keys(patch).join(",")}`);
    };
    const result = await applyPlan(
      t,
      "ENG-1",
      thePlan,
      repropose.digest,
      ctx,
      later,
    );
    expect(result.residue.map((r) => r.op.op)).toEqual(["renderPlan"]);
  });
});

describe("a child waiting on an operator step", () => {
  const withOps = (check?: OpsCheck) => {
    const t = epicTracker();
    t.add(
      memoryIssue("ENG-5", {
        parent: "ENG-1",
        state: memoryState("ops_pending"),
      }),
    );
    const readCtx = {
      ...ctx,
      ...(check === undefined ? {} : { checkOps: async () => check }),
    };
    const p = plan({
      edges: [
        { from: "ENG-3", to: "ENG-2", kind: "dependency", reason: "existing" },
      ],
      lanes: [{ name: "backend", issues: ["ENG-2", "ENG-3", "ENG-4"] }],
      closures: [{ issue: "ENG-5", as: "done", reason: "rolled out" }],
    });
    return { t, readCtx, p };
  };

  it("closes on a complete answer with evidence", async () => {
    const { t, readCtx, p } = withOps({
      status: "complete",
      evidence: "verified on every environment",
    });
    const first = await applyPlan(t, "ENG-1", p, null, readCtx, now);
    expect(first.pendingApproval.map((r) => r.key)).toContain(
      "close:ENG-5:done",
    );
    await applyPlan(t, "ENG-1", p, first.digest, readCtx, now);
    expect(t.issue("ENG-5").state).toEqual(memoryState("done"));
  });

  for (const [name, check] of [
    ["an incomplete answer", { status: "incomplete", evidence: null }],
    ["an unchecked answer", { status: "unchecked", reason: "timed out" }],
    ["no command at all", undefined],
  ] as const) {
    it(`never closes on ${name}, and says why`, async () => {
      const { t, readCtx, p } = withOps(check);
      await expect(
        applyPlan(t, "ENG-1", p, null, readCtx, now),
      ).rejects.toThrow(PlanError);
      await expect(
        applyPlan(t, "ENG-1", p, null, readCtx, now),
      ).rejects.toThrow(/ENG-5 is waiting on an operator step/);
      expect(t.writes).toEqual([]);
      expect(t.issue("ENG-5").state).toEqual(memoryState("ops_pending"));
    });
  }

  it("shows the answer to the next snapshot, closed or not", async () => {
    const { t, readCtx } = withOps({
      status: "incomplete",
      evidence: "one environment left",
    });
    const snap = await fetchSnapshot(t, "ENG-1", readCtx);
    expect(snap.opsChecks["ENG-5"]).toEqual({
      status: "incomplete",
      evidence: "one environment left",
    });
  });
});
