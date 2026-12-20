/**
 * A dispatched pass's approval rows as one parked decision, and an approval
 * answered after the epic moved, which writes nothing.
 */
import { describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { framedDecisionProblems } from "../../../../packages/harness/src/shared/decisions/framed.ts";
import type { ParkedDecision } from "../../../../plugin/shared/decisions/park.ts";
import {
  applyPlan,
  DriftError,
} from "../../../../packages/harness/src/skills/plan-epic/lib/apply.ts";
import {
  digest,
  computeChangeset,
} from "../../../../packages/harness/src/skills/plan-epic/lib/changeset.ts";
import {
  EXIT,
  UsageError,
} from "../../../../packages/harness/src/skills/plan-epic/lib/exits.ts";
import { failure } from "../../../../packages/harness/src/skills/plan-epic/lib/failure.ts";
import type { Plan } from "../../../../packages/harness/src/skills/plan-epic/lib/model.ts";
import { main } from "../../../../packages/harness/src/skills/plan-epic/plan-epic.ts";
import { fetchSnapshot } from "../../../../packages/harness/src/skills/plan-epic/lib/tracker-read.ts";
import { ctx, descriptionOf, now } from "./apply-fixtures.ts";
import { plan, SETTINGS } from "./fixtures.ts";
import type { MemoryTracker } from "./memory-tracker.ts";
import { memoryIssue, memoryState } from "./memory-tracker.ts";
import {
  addChild,
  basePlan,
  plannedEpic,
  replan,
} from "./placement-fixtures.ts";
import { fakeRuntime } from "./runtime-fixtures.ts";

/** ENG-3 is closed as canceled (an approval row) and a stale blocker is removed (a row that applies on its own). */
async function withClosure(): Promise<{ t: MemoryTracker; plan: Plan }> {
  const t = await plannedEpic();
  t.add(memoryIssue("ENG-9", { state: memoryState("canceled") }));
  t.block("ENG-9", "ENG-3");
  return {
    t,
    plan: plan({
      ...basePlan,
      lanes: [{ name: "core", issues: ["ENG-2"] }],
      closures: [{ issue: "ENG-3", as: "canceled", reason: "not needed" }],
    }),
  };
}

/** Run a command over scratch files, returning what it printed. */
async function run(
  t: MemoryTracker,
  argv: (files: { snapshot: string; plan: string; out: string }) => string[],
  files: { plan: Plan },
): Promise<string[]> {
  const dir = mkdtempSync(join(tmpdir(), "plan-epic-decision-"));
  try {
    const paths = {
      snapshot: join(dir, "snapshot.json"),
      plan: join(dir, "plan.json"),
      out: join(dir, "out.json"),
    };
    writeFileSync(paths.plan, JSON.stringify(files.plan));
    const lines: string[] = [];
    await main(
      ["snapshot", "ENG-1", "--out", paths.snapshot],
      () => undefined,
      fakeRuntime(t),
    );
    await main(argv(paths), (l) => lines.push(l), fakeRuntime(t));
    return [...lines, ...(await readIfThere(paths.out))];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function readIfThere(path: string): Promise<string[]> {
  try {
    return [readFileSync(path, "utf8")];
  } catch {
    return [];
  }
}

describe("decision", () => {
  it("frames the approval rows as one parked decision with the digest", async () => {
    const { t, plan: p } = await withClosure();
    const [text] = await run(
      t,
      (f) => ["decision", "--snapshot", f.snapshot, "--plan", f.plan],
      { plan: p },
    );
    const decision = JSON.parse(text as string) as ParkedDecision;
    expect(framedDecisionProblems(decision)).toEqual([]);
    expect(decision.schema).toBe("parked-decision/v1");
    expect(decision.class).toBe("human-decision");
    const cs = computeChangeset(
      await fetchSnapshot(t, "ENG-1", { settings: SETTINGS }),
      p,
    );
    const d = digest(cs);
    expect(decision.call.question).toEndWith("?");
    expect(decision.call.question).toContain("ENG-1");
    expect(decision.call.question).toContain("1 plan change");
    expect(decision.call.question).toContain(d);
    expect(decision.call.options.map((o) => [o.id, o.next])).toEqual([
      ["approve", "pass"],
      ["amend", "person"],
    ]);
    expect(decision.call.options[0]?.summary).toContain(`--approve ${d}`);
    expect(decision.call.options[0]?.summary).toContain(
      "writes nothing if the epic moved",
    );
    expect(decision.call.recommended).toBe("approve");
    expect(decision.steps).toEqual([]);
    expect(decision.alreadyDone).toContain("edge-:ENG-9>ENG-3");
  });

  it("frames a second mismatch as an epic moving too fast to plan unattended", async () => {
    const { t, plan: p } = await withClosure();
    const [text] = await run(
      t,
      (f) => [
        "decision",
        "--snapshot",
        f.snapshot,
        "--plan",
        f.plan,
        "--attempt",
        "2",
      ],
      { plan: p },
    );
    const decision = JSON.parse(text as string) as ParkedDecision;
    expect(framedDecisionProblems(decision)).toEqual([]);
    expect(decision.call.options.map((o) => [o.id, o.next])).toEqual([
      ["planner", "person"],
      ["hold", "hold"],
    ]);
    expect(decision.call.recommended).toBe("planner");
    expect(decision.call.why).toContain("moving too fast");
  });

  it("writes to --out and refuses an attempt that is not 1 or 2", async () => {
    const { t, plan: p } = await withClosure();
    const lines = await run(
      t,
      (f) => [
        "decision",
        "--snapshot",
        f.snapshot,
        "--plan",
        f.plan,
        "--out",
        f.out,
      ],
      { plan: p },
    );
    expect(lines[0]).toContain("parked decision →");
    expect(JSON.parse(lines[1] as string).schema).toBe("parked-decision/v1");
    await expect(
      run(
        t,
        (f) => [
          "decision",
          "--snapshot",
          f.snapshot,
          "--plan",
          f.plan,
          "--attempt",
          "3",
        ],
        { plan: p },
      ),
    ).rejects.toBeInstanceOf(UsageError);
  });

  it("exits 2 when no row needs approval", async () => {
    const t = await plannedEpic();
    const error = await run(
      t,
      (f) => ["decision", "--snapshot", f.snapshot, "--plan", f.plan],
      { plan: basePlan },
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UsageError);
    expect(failure(error).code).toBe(EXIT.usage);
  });
});

describe("an approval answered after the epic moved", () => {
  async function approvalFor(
    move: (t: MemoryTracker) => void,
  ): Promise<{ code: number; writes: string[] }> {
    const { t, plan: p } = await withClosure();
    const dir = mkdtempSync(join(tmpdir(), "plan-epic-moved-"));
    try {
      const snapshot = join(dir, "snapshot.json");
      const planFile = join(dir, "plan.json");
      writeFileSync(planFile, JSON.stringify(p));
      await main(
        ["snapshot", "ENG-1", "--out", snapshot],
        () => undefined,
        fakeRuntime(t),
      );
      const lines: string[] = [];
      await main(
        [
          "propose",
          "--snapshot",
          snapshot,
          "--plan",
          planFile,
          "--format",
          "json",
        ],
        (l) => lines.push(l),
        fakeRuntime(t),
      );
      const proposed = (JSON.parse(lines.join("\n")) as { digest: string })
        .digest;
      move(t);
      t.writes.length = 0;
      const error = await main(
        ["apply", "ENG-1", "--plan", planFile, "--approve", proposed],
        () => undefined,
        fakeRuntime(t),
      ).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(DriftError);
      return { code: failure(error).code, writes: [...t.writes] };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("writes nothing and exits 3 when a child was added", async () => {
    const r = await approvalFor((t) => addChild(t, "ENG-4"));
    expect(r.code).toBe(EXIT.drift);
    expect(r.writes).toEqual([]);
  });

  it("writes nothing and exits 3 when a priority changed", async () => {
    const r = await approvalFor((t) => {
      t.issue("ENG-2").priority = 4;
    });
    expect(r.code).toBe(EXIT.drift);
    expect(r.writes).toEqual([]);
  });
});

describe("what the parked decision says the pass already did", () => {
  const alreadyDone = async (t: MemoryTracker, p: Plan) => {
    const [text] = await run(
      t,
      (f) => ["decision", "--snapshot", f.snapshot, "--plan", f.plan],
      { plan: p },
    );
    return (JSON.parse(text as string) as ParkedDecision).alreadyDone;
  };

  it("names the rows that apply on their own and no section while the section is withheld", async () => {
    const { t, plan: p } = await withClosure();
    const text = await alreadyDone(t, p);
    expect(text).toContain("edge-:ENG-9>ENG-3");
    expect(text).not.toContain("render:");
    expect(text).not.toContain("plan section");
  });

  it("names the provisional section when apply writes it", async () => {
    const t = await plannedEpic();
    addChild(t, "ENG-4", { priority: 4 });
    const { plan: p } = await replan(t);
    const text = await alreadyDone(t, p);
    expect(text).toContain("render:");
    expect(text).toContain(
      "The plan section is written without the rows awaiting approval",
    );
  });

  it("does not claim that nothing was written when no row applies on its own", async () => {
    const t = await plannedEpic();
    const p = plan({
      ...basePlan,
      lanes: [{ name: "core", issues: ["ENG-2"] }],
      closures: [{ issue: "ENG-3", as: "canceled", reason: "not needed" }],
    });
    // The section is withheld and nothing else applies: the pass writes nothing of its own.
    const text = await alreadyDone(t, p);
    expect(text).toContain("No row applies on its own");
    expect(text).not.toContain("nothing was written to the tracker");
  });
});

describe("the decision's digest is the one apply asks for", () => {
  const digestOf = (decision: ParkedDecision) =>
    /digest ([0-9a-f]{10})/.exec(decision.call.question)?.[1];

  /** ENG-4 added with a priority that waits, and optionally the section hand-edited. */
  async function scenario(handEdited: boolean) {
    const t = await plannedEpic();
    addChild(t, "ENG-4", { priority: 4 });
    if (handEdited)
      t.issue("ENG-1").description = descriptionOf(t).replace(
        "**Intent:**",
        "**Intent (edited by hand):**",
      );
    // A hand-edited section cannot be recovered, so the plan is written out.
    const p = plan({
      ...basePlan,
      lanes: [{ name: "core", issues: ["ENG-2", "ENG-3", "ENG-4"] }],
      placed: [{ issue: "ENG-4", assessed: true }],
    });
    return { t, plan: p };
  }

  for (const handEdited of [false, true])
    it(`matches applyPlan's digest${handEdited ? " when the section was hand-edited" : ""}, and that digest approves the apply`, async () => {
      const { t, plan: p } = await scenario(handEdited);
      const [text] = await run(
        t,
        (f) => ["decision", "--snapshot", f.snapshot, "--plan", f.plan],
        { plan: p },
      );
      const decision = JSON.parse(text as string) as ParkedDecision;
      const applied = await applyPlan(t, "ENG-1", p, null, ctx, now);
      expect(applied.provisional).toBe(!handEdited);
      expect(digestOf(decision)).toBe(applied.digest);
      expect(decision.call.options[0]?.summary).toContain(
        `--approve ${applied.digest}`,
      );
      const done = await applyPlan(t, "ENG-1", p, applied.digest, ctx, now);
      expect(done.pendingApproval).toEqual([]);
      expect(t.issue("ENG-4").priority).toBe(3);
    });
});
