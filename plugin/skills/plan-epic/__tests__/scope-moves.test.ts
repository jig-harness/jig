/**
 * Moving a not-started child out of an epic (ADR-0031): which moves a plan
 * may propose, that every move waits for a person's approval whatever
 * `plan_epic.scope` says, what apply writes and in which order, that a
 * started child is never moved, and that a rerun finishes a move without
 * filing a second follow-up epic.
 */
import { describe, expect, it } from "bun:test";
import {
  applyPlan,
  DriftError,
  MoveRefusedError,
  PartialApplyError,
} from "../scripts/lib/apply.ts";
import {
  computeChangeset,
  digest,
  formatChangeset,
} from "../scripts/lib/changeset.ts";
import type { MoveSign, MoveTarget, Plan } from "../scripts/lib/model.ts";
import { checkPlan, parsePlan, PlanError } from "../scripts/lib/plan.ts";
import { moveToken } from "../scripts/lib/move.ts";
import {
  PENDING_HOLD_REASON,
  PENDING_MOVE_LANE,
} from "../scripts/lib/placement.ts";
import {
  DEFAULT_SCOPE,
  type PlanEpicScope,
  SCOPE_CANDIDATES,
  SCOPE_DESTINATIONS,
  SCOPE_SIGNS,
} from "../scripts/lib/settings.ts";
import type { StartEvidence } from "../scripts/lib/start-evidence.ts";
import {
  fetchSnapshot,
  type ReadContext,
} from "../scripts/lib/tracker-read.ts";
import { readExecutionPlan } from "../../do-item/scripts/lib/execution-plan.ts";
import { ctx, descriptionOf, now } from "./apply-fixtures.ts";
import { plan } from "./fixtures.ts";
import type { MemoryTracker } from "./memory-tracker.ts";
import { memoryIssue, memoryState } from "./memory-tracker.ts";
import { basePlan, plannedEpic } from "./placement-fixtures.ts";

const NEW_EPIC: MoveTarget = { newEpic: { title: "Follow-up: outside work" } };
const unstarted: StartEvidence = async () => null;
const withEvidence = (
  scope: PlanEpicScope = DEFAULT_SCOPE,
  startEvidence: StartEvidence = unstarted,
): ReadContext => ({ ...ctx, scope, startEvidence });

/** The planned epic, where ENG-3 waits on ENG-77 outside it. */
async function waiting(): Promise<MemoryTracker> {
  const t = await plannedEpic();
  t.add(memoryIssue("ENG-77"));
  t.block("ENG-77", "ENG-3");
  return t;
}

/** A plan that moves ENG-3 and plans only ENG-2. */
function movePlan(
  to: MoveTarget = NEW_EPIC,
  over: Partial<Plan> = {},
  sign: MoveSign = "outside-work",
): Plan {
  return plan({
    ...basePlan,
    lanes: [{ name: "core", issues: ["ENG-2"] }],
    moves: [
      {
        issue: "ENG-3",
        sign,
        reason: "waits on ENG-77, which nobody has scheduled",
        to,
      },
    ],
    ...over,
  });
}

const read = (t: MemoryTracker) =>
  fetchSnapshot(t, "ENG-1", { ...ctx, nowMs: now() });

/** The follow-up epics the tracker holds (issues filed in the run, labelled epic). */
const followUps = (t: MemoryTracker) =>
  [...t.issues.values()].filter(
    (i) => i.identifier !== "ENG-1" && i.isEpic && i.parent === null,
  );

const has = (t: MemoryTracker, a: string, b: string) =>
  t.related.some(([x, y]) => (x === a && y === b) || (x === b && y === a));

describe("which moves a plan may propose", () => {
  it("is parsed strictly", () => {
    const base = { epic: "ENG-1", intent: "x" };
    const move = {
      issue: "ENG-3",
      sign: "not-needed" as const,
      reason: "the goal is met without it",
    };
    for (const bad of [
      { ...move, to: {} },
      { ...move, to: { epic: "ENG-9", backlog: true } },
      { ...move, to: { newEpic: { title: "t", extra: 1 } } },
      { ...move, to: { newEpic: {} } },
      { ...move, to: { backlog: false } },
      { ...move, sign: "because" },
      { ...move, to: { elsewhere: 1 } },
      { ...move, extra: 1, to: { backlog: true } },
    ])
      expect(() => parsePlan({ ...base, moves: [bad] })).toThrow(PlanError);
    expect(
      parsePlan({
        ...base,
        moves: [{ ...move, to: { newEpic: { title: "t", type: "Chore" } } }],
      }).moves,
    ).toEqual([{ ...move, to: { newEpic: { title: "t", type: "Chore" } } }]);
  });

  it("never proposes a child that has started", async () => {
    const t = await waiting();
    t.issue("ENG-3").state = memoryState("in_progress");
    const problems = checkPlan(await read(t), movePlan()).join("\n");
    expect(problems).toContain("moves[0]: ENG-3 has started (In Progress)");
    for (const state of [
      "pr_open",
      "blocked",
      "ops_pending",
      "in_review",
    ] as const) {
      t.issue("ENG-3").state = memoryState(state);
      expect(checkPlan(await read(t), movePlan()).join("\n")).toContain(
        "has started",
      );
    }
    t.issue("ENG-3").state = memoryState("backlog");
    expect(checkPlan(await read(t), movePlan())).toEqual([]);
  });

  it("refuses every move in report mode", async () => {
    const t = await waiting();
    const problems = checkPlan(await read(t), movePlan(), {
      ...DEFAULT_SCOPE,
      candidates: "report",
    });
    expect(problems.join("\n")).toContain("proposes no move");
  });

  it("holds the destination to the setting", async () => {
    const snap = await read(await waiting());
    const to = (p: MoveTarget, scope: Partial<PlanEpicScope>) =>
      checkPlan(snap, movePlan(p), { ...DEFAULT_SCOPE, ...scope }).join("\n");
    expect(to({ backlog: true }, {})).toContain("not the backlog");
    expect(to({ epic: "ENG-90" }, { destination: "backlog" })).toContain(
      "goes to the backlog with no parent",
    );
    expect(to(NEW_EPIC, { destination: "backlog" })).toContain("backlog");
    expect(to({ backlog: true }, { destination: "backlog" })).toBe("");
    expect(to({ epic: "ENG-90" }, {})).toBe("");
    expect(to({ epic: "ENG-1" }, {})).toContain(
      "never becomes a child of ENG-1",
    );
    expect(to({ epic: "ENG-2" }, {})).toContain("is a child of ENG-1");
  });

  it("holds the sign to the signs setting, and always allows not-needed", async () => {
    const snap = await read(await waiting());
    const sign = (s: MoveSign, signs: PlanEpicScope["signs"]) =>
      checkPlan(snap, movePlan(NEW_EPIC, {}, s), { ...DEFAULT_SCOPE, signs })
        .length;
    expect(sign("outside-work", "priority_rule")).toBeGreaterThan(0);
    expect(sign("outside-work", "none")).toBeGreaterThan(0);
    expect(sign("priority-rule", "outside_work")).toBeGreaterThan(0);
    expect(sign("priority-rule", "none")).toBeGreaterThan(0);
    expect(sign("outside-work", "outside_work")).toBe(0);
    expect(sign("priority-rule", "both")).toBe(0);
    for (const signs of SCOPE_SIGNS) expect(sign("not-needed", signs)).toBe(0);
  });

  it("fills a new follow-up epic's type from a mapping and refuses one that contradicts it", async () => {
    const snap = await read(await waiting());
    expect(snap.epic.type).toBe("Feature");
    const mapped: PlanEpicScope = {
      ...DEFAULT_SCOPE,
      followUpType: { Feature: "Chore" },
    };
    expect(
      checkPlan(
        snap,
        movePlan({ newEpic: { title: "t", type: "Bug" } }),
        mapped,
      ).join("\n"),
    ).toContain("maps Feature to Chore, not Bug");
    expect(
      checkPlan(
        snap,
        movePlan({ newEpic: { title: "t", type: "Chore" } }),
        mapped,
      ),
    ).toEqual([]);
    const row = computeChangeset(snap, movePlan(NEW_EPIC), undefined, {
      scope: mapped,
    }).rows.find((r) => r.op.op === "move");
    expect(row?.op.op === "move" ? row.op.to : null).toEqual({
      newEpic: { title: "Follow-up: outside work", type: "Chore" },
    });
  });

  it("takes a snapshot read before the type was kept", async () => {
    const snap = await read(await waiting());
    // An older snapshot has no key at all.
    delete snap.epic.type;
    const mapped: PlanEpicScope = {
      ...DEFAULT_SCOPE,
      followUpType: { Feature: "Chore" },
    };
    expect(
      checkPlan(
        snap,
        movePlan({ newEpic: { title: "t", type: "Bug" } }),
        mapped,
      ),
    ).toEqual([]);
  });

  it("refuses a moved child that the plan still plans", async () => {
    const snap = await read(await waiting());
    const p = movePlan(NEW_EPIC, {
      lanes: [{ name: "core", issues: ["ENG-2", "ENG-3"] }],
      closures: [{ issue: "ENG-3", as: "canceled", reason: "x" }],
      priorityOverrides: [{ issue: "ENG-3", priority: 4, reason: "x" }],
      batches: [{ issues: ["ENG-2", "ENG-3"], reason: "x" }],
      edges: [{ from: "ENG-2", to: "ENG-3", kind: "dependency", reason: "x" }],
    });
    expect(checkPlan(snap, p).join("\n")).toContain(
      "moves[0]: ENG-3 also appears in closures, edges, lanes, priorityOverrides, batches",
    );
  });

  it("does not object when the moved child has already left", async () => {
    const t = await waiting();
    t.issue("ENG-3").parent = null;
    const snap = await read(t);
    expect(checkPlan(snap, movePlan())).toEqual([]);
    expect(
      computeChangeset(snap, movePlan()).rows.filter((r) => r.op.op === "move"),
    ).toEqual([]);
  });
});

describe("a move waits for approval under every plan_epic.scope", () => {
  const scopes: PlanEpicScope[] = [];
  for (const candidates of SCOPE_CANDIDATES)
    for (const destination of SCOPE_DESTINATIONS)
      for (const signs of SCOPE_SIGNS)
        for (const followUpType of ["chosen", { Feature: "Chore" }] as const)
          scopes.push({ candidates, destination, signs, followUpType });

  it("yields an approval row and writes nothing without the digest, or refuses the move in report mode", async () => {
    for (const scope of scopes) {
      const t = await waiting();
      const snap = await read(t);
      const target: MoveTarget =
        scope.destination === "backlog" ? { backlog: true } : NEW_EPIC;
      const p = movePlan(target, {}, "not-needed");
      const label = JSON.stringify(scope);
      if (scope.candidates === "report") {
        expect(checkPlan(snap, p, scope).length, label).toBeGreaterThan(0);
        await expect(
          applyPlan(t, "ENG-1", p, null, withEvidence(scope), now),
        ).rejects.toBeInstanceOf(PlanError);
        expect(t.writes, label).toEqual([]);
        continue;
      }
      const rows = computeChangeset(snap, p, undefined, { scope }).rows;
      const move = rows.find((r) => r.op.op === "move");
      expect(move?.needsApproval, label).toBe(true);
      const r = await applyPlan(t, "ENG-1", p, null, withEvidence(scope), now);
      expect(
        r.pendingApproval.map((x) => x.op.op),
        label,
      ).toContain("move");
      expect(
        t.writes.filter(
          (w) => w.startsWith("createIssue") || w.includes(" parent"),
        ),
        label,
      ).toEqual([]);
      expect(
        t.commentsOn("ENG-1").filter((c) => c.includes("plan-epic:move")),
        label,
      ).toEqual([]);
      expect(t.issue("ENG-3").parent, label).toBe("ENG-1");
      expect(followUps(t), label).toEqual([]);
    }
  });

  it("is shown as one row that names the destination and the record it leaves", async () => {
    const cs = computeChangeset(await read(await waiting()), movePlan());
    const move = cs.rows.find((r) => r.op.op === "move");
    expect(move?.key).toBe("move:ENG-3:new:Follow-up: outside work");
    const text = formatChangeset(cs);
    expect(text).toContain(
      'move ENG-3 out of ENG-1 to a new follow-up epic "Follow-up: outside work", filed unassigned (outside-work: waits on ENG-77, which nobody has scheduled)',
    );
    expect(text).toContain("the record is a comment on ENG-1");
    expect(text).toContain("related");
  });

  it("changes the digest when the destination changes", async () => {
    const snap = await read(await waiting());
    const a = digest(computeChangeset(snap, movePlan({ backlog: true })));
    const b = digest(computeChangeset(snap, movePlan(NEW_EPIC)));
    expect(a).not.toBe(b);
  });
});

describe("an approved move", () => {
  async function approved(
    t: MemoryTracker,
    p: Plan,
    context: ReadContext = withEvidence(),
  ) {
    const first = await applyPlan(t, "ENG-1", p, null, context, now);
    t.writes.length = 0;
    return applyPlan(t, "ENG-1", p, first.digest, context, now);
  }

  it("reparents the child to a new follow-up epic related to the original, and records the move on it", async () => {
    const t = await waiting();
    await approved(t, movePlan());
    const [followUp] = followUps(t);
    expect(followUp?.title).toBe("Follow-up: outside work");
    expect(followUp?.labels).toEqual(["epic"]);
    expect(followUp?.description).toContain("ENG-1");
    expect(followUp?.assignee).toBeNull();
    expect(followUp?.state.type).toBe("unstarted");
    // The child sits under the follow-up epic and no longer under ENG-1.
    expect(t.issue("ENG-3").parent).toBe(followUp?.identifier as string);
    expect((await t.listChildren("ENG-1")).map((c) => c.identifier)).toEqual([
      "ENG-2",
    ]);
    // The follow-up epic is linked, never a child, and the child is related too.
    expect(has(t, followUp?.identifier as string, "ENG-1")).toBe(true);
    expect(has(t, "ENG-3", "ENG-1")).toBe(true);
    expect(followUp?.parent).toBeNull();
    // The record is on the original epic and names the digest and the destination.
    const record = t
      .commentsOn("ENG-1")
      .find((c) => c.includes("plan-epic:move"));
    expect(record).toContain("ENG-3");
    expect(record).toContain("waits on ENG-77");
    expect(record).toContain("Follow-up: outside work");
    expect(record).toContain(moveToken("ENG-1", "ENG-3", NEW_EPIC));
    // The plan no longer lists the child, and nothing is left to write.
    expect(
      readExecutionPlan(descriptionOf(t))?.steps.map((s) => s.issue),
    ).toEqual(["ENG-2"]);
    expect(descriptionOf(t)).not.toContain(PENDING_HOLD_REASON);
    const written = t.writes.length;
    const again = await applyPlan(
      t,
      "ENG-1",
      movePlan(),
      null,
      withEvidence(),
      now,
    );
    expect(again.applied).toEqual([]);
    expect(t.writes.length).toBe(written);
  });

  it("writes the record first and the reparenting last", async () => {
    const t = await waiting();
    await approved(t, movePlan());
    const writes = t.writes;
    const at = (prefix: string) =>
      writes.findIndex((w) => w.startsWith(prefix));
    expect(at("postComment ENG-1")).toBeGreaterThanOrEqual(0);
    expect(at("postComment ENG-1")).toBeLessThan(at("createIssue"));
    expect(at("createIssue")).toBeLessThan(at("relate"));
    expect(at("relate")).toBeLessThan(at("updateIssue ENG-3 parent"));
    expect(at("updateIssue ENG-3 parent")).toBeLessThan(
      at("updateIssue ENG-1 description"),
    );
  });

  it("gives the new epic the type the mapping fixes", async () => {
    const t = await waiting();
    await approved(
      t,
      movePlan(),
      withEvidence({ ...DEFAULT_SCOPE, followUpType: { Feature: "Chore" } }),
    );
    expect(followUps(t)[0]?.type).toBe("Chore");
  });

  it("moves a child to the backlog with no parent", async () => {
    const t = await waiting();
    const scope = { ...DEFAULT_SCOPE, destination: "backlog" } as const;
    await approved(t, movePlan({ backlog: true }), withEvidence(scope));
    expect(t.issue("ENG-3").parent).toBeNull();
    expect(has(t, "ENG-3", "ENG-1")).toBe(true);
    expect(followUps(t)).toEqual([]);
    expect(t.writes.some((w) => w.startsWith("createIssue"))).toBe(false);
  });

  it("moves a child to an open follow-up epic, and refuses one that is closed", async () => {
    const t = await waiting();
    t.add(
      memoryIssue("ENG-90", { isEpic: true, labels: ["epic"], priority: 3 }),
    );
    await approved(t, movePlan({ epic: "ENG-90" }));
    expect(t.issue("ENG-3").parent).toBe("ENG-90");
    expect(has(t, "ENG-90", "ENG-1")).toBe(true);
    expect(t.issue("ENG-90").parent).toBeNull();
    expect(t.writes.some((w) => w.startsWith("createIssue"))).toBe(false);

    const closed = await waiting();
    closed.add(
      memoryIssue("ENG-90", { isEpic: true, state: memoryState("done") }),
    );
    const error = await approved(closed, movePlan({ epic: "ENG-90" })).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(PartialApplyError);
    expect((error as PartialApplyError).cause).toBeInstanceOf(MoveRefusedError);
    expect(closed.issue("ENG-3").parent).toBe("ENG-1");
  });

  it("holds the child in the section as a human gate until it is approved, then leaves the plan", async () => {
    const t = await waiting();
    const p = movePlan();
    const first = await applyPlan(t, "ENG-1", p, null, withEvidence(), now);
    expect(first.provisional).toBe(true);
    const block = readExecutionPlan(descriptionOf(t));
    expect(block?.steps.find((s) => s.issue === "ENG-3")).toMatchObject({
      gate: "human",
      lane: PENDING_MOVE_LANE,
    });
    expect(block?.gates).toEqual([
      { issue: "ENG-3", gate: "human", reason: PENDING_HOLD_REASON },
    ]);
    expect(t.issue("ENG-3").parent).toBe("ENG-1");
    await applyPlan(t, "ENG-1", p, first.digest, withEvidence(), now);
    expect(
      readExecutionPlan(descriptionOf(t))?.steps.map((s) => s.issue),
    ).toEqual(["ENG-2"]);
    expect(readExecutionPlan(descriptionOf(t))?.gates).toEqual([]);
  });
});

describe("a move never takes a child that has started", () => {
  it("writes nothing for a child that started after it was proposed", async () => {
    const t = await waiting();
    const p = movePlan();
    const first = await applyPlan(t, "ENG-1", p, null, withEvidence(), now);
    t.issue("ENG-3").state = memoryState("in_progress");
    t.writes.length = 0;
    await expect(
      applyPlan(t, "ENG-1", p, first.digest, withEvidence(), now),
    ).rejects.toBeInstanceOf(DriftError);
    expect(t.writes).toEqual([]);
    expect(t.issue("ENG-3").parent).toBe("ENG-1");
  });

  it("writes nothing for a child that has an open pull request", async () => {
    const t = await waiting();
    const p = movePlan();
    const evidence: StartEvidence = async (key) =>
      key === "ENG-3" ? "a linked pull request of ENG-3 is open" : null;
    const first = await applyPlan(
      t,
      "ENG-1",
      p,
      null,
      withEvidence(DEFAULT_SCOPE, evidence),
      now,
    );
    t.writes.length = 0;
    const error = await applyPlan(
      t,
      "ENG-1",
      p,
      first.digest,
      withEvidence(DEFAULT_SCOPE, evidence),
      now,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PartialApplyError);
    expect((error as PartialApplyError).cause).toBeInstanceOf(MoveRefusedError);
    expect(((error as PartialApplyError).cause as Error).message).toContain(
      "open",
    );
    expect(t.writes.filter((w) => !w.startsWith("updateIssue ENG-1"))).toEqual(
      [],
    );
    expect(t.issue("ENG-3").parent).toBe("ENG-1");
    expect(followUps(t)).toEqual([]);
  });

  it("refuses when the check cannot answer, and when there is no check at all", async () => {
    const unreadable = async () =>
      "its pull requests cannot be read: gh failed";
    for (const context of [
      withEvidence(DEFAULT_SCOPE, unreadable),
      { ...ctx, scope: DEFAULT_SCOPE },
    ]) {
      const t = await waiting();
      const p = movePlan();
      const first = await applyPlan(t, "ENG-1", p, null, context, now);
      t.writes.length = 0;
      const error = await applyPlan(
        t,
        "ENG-1",
        p,
        first.digest,
        context,
        now,
      ).catch((e: unknown) => e);
      expect((error as PartialApplyError).cause).toBeInstanceOf(
        MoveRefusedError,
      );
      expect(
        t.writes.filter((w) => !w.startsWith("updateIssue ENG-1")),
      ).toEqual([]);
      expect(t.issue("ENG-3").parent).toBe("ENG-1");
    }
  });
});

describe("a rerun completes a move and files nothing twice", () => {
  it("after a failure between the record and the reparenting", async () => {
    const t = await waiting();
    const p = movePlan();
    const first = await applyPlan(t, "ENG-1", p, null, withEvidence(), now);
    t.failOn = (operation, args) =>
      operation === "updateIssue" && args.startsWith("ENG-3 parent")
        ? new Error("the tracker is down")
        : undefined;
    const error = await applyPlan(
      t,
      "ENG-1",
      p,
      first.digest,
      withEvidence(),
      now,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PartialApplyError);
    expect(t.issue("ENG-3").parent).toBe("ENG-1");
    expect(followUps(t)).toHaveLength(1);
    expect(
      t.commentsOn("ENG-1").filter((c) => c.includes("plan-epic:move")),
    ).toHaveLength(1);

    t.failOn = () => undefined;
    const rerun = await applyPlan(
      t,
      "ENG-1",
      p,
      first.digest,
      withEvidence(),
      now,
    );
    expect(rerun.residue).toEqual([]);
    expect(followUps(t)).toHaveLength(1);
    expect(
      t.commentsOn("ENG-1").filter((c) => c.includes("plan-epic:move")),
    ).toHaveLength(1);
    expect(t.issue("ENG-3").parent).toBe(followUps(t)[0]?.identifier as string);
    expect(t.writes.filter((w) => w.startsWith("createIssue"))).toHaveLength(1);
  });

  it("after a failure between filing the follow-up epic and linking it, finding it by the move's token", async () => {
    const t = await waiting();
    const p = movePlan();
    const first = await applyPlan(t, "ENG-1", p, null, withEvidence(), now);
    t.failOn = (operation) =>
      operation === "relate" ? new Error("the tracker is down") : undefined;
    await applyPlan(t, "ENG-1", p, first.digest, withEvidence(), now).catch(
      () => undefined,
    );
    expect(followUps(t)).toHaveLength(1);
    expect(t.related).toEqual([]);

    t.failOn = () => undefined;
    await applyPlan(t, "ENG-1", p, first.digest, withEvidence(), now);
    expect(followUps(t)).toHaveLength(1);
    expect(t.issue("ENG-3").parent).toBe(followUps(t)[0]?.identifier as string);
    expect(has(t, followUps(t)[0]?.identifier as string, "ENG-1")).toBe(true);
  });
});
