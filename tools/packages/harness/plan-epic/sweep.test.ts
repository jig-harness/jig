/**
 * `sweep`: the read-only ranking of every open epic by plan health.
 *
 * - `planStatusFromFindings` reads lint's own codes, never re-derives a
 *   second opinion from the stamp directly.
 * - `rankEpics` orders worst health first (missing > stale > current), then
 *   by finding severity, with the key only as the final tie-break.
 * - `sweep` fails closed the way `snapshot` does, and over the tracker's own
 *   scope: an unreachable tracker, a missing epic label, a truncated listing.
 */
import { describe, expect, it } from "bun:test";
import { applyPlan } from "../../../../packages/harness/src/skills/plan-epic/lib/apply.ts";
import { lint } from "../../../../packages/harness/src/skills/plan-epic/lib/lint.ts";
import { renderPlan } from "../../../../packages/harness/src/skills/plan-epic/lib/render.ts";
import { DEFAULT_SCOPE } from "../../../../packages/harness/src/skills/plan-epic/lib/settings.ts";
import {
  computeEpicHealth,
  type EpicHealth,
  formatSweepTable,
  planStatusFromFindings,
  rankEpics,
} from "../../../../packages/harness/src/skills/plan-epic/lib/sweep.ts";
import { UsageError } from "../../../../packages/harness/src/skills/plan-epic/lib/exits.ts";
import { main as planEpicMain } from "../../../../packages/harness/src/skills/plan-epic/plan-epic.ts";
import { main as sweepMain } from "../../../../packages/harness/src/skills/plan-epic/sweep.ts";
import { child, plan, SETTINGS, snapshot } from "./fixtures.ts";
import {
  type MemoryTracker,
  MemoryTracker as Memory,
  memoryIssue,
} from "./memory-tracker.ts";
import { fakeRuntime, NOW_MS } from "./runtime-fixtures.ts";

/** Output a test does not read. */
const quiet = (_line: string): void => undefined;

describe("planStatusFromFindings", () => {
  const f = (code: string, severity: "warn" | "error" = "warn") => ({
    code,
    severity,
    message: "x",
  });

  it('reads "missing" from plan-missing or plan-unstamped, even alongside other codes', () => {
    expect(planStatusFromFindings([f("no-size"), f("plan-missing")])).toBe(
      "missing",
    );
    expect(planStatusFromFindings([f("plan-unstamped")])).toBe("missing");
  });

  it('reads "stale" from plan-stale or plan-aged when nothing says missing', () => {
    expect(planStatusFromFindings([f("plan-stale")])).toBe("stale");
    expect(planStatusFromFindings([f("plan-aged")])).toBe("stale");
  });

  it("missing outranks stale when both somehow appear", () => {
    expect(planStatusFromFindings([f("plan-stale"), f("plan-missing")])).toBe(
      "missing",
    );
  });

  it('is "current" when no plan-* code fires, whatever else does', () => {
    expect(planStatusFromFindings([f("no-size"), f("cycle", "error")])).toBe(
      "current",
    );
    expect(planStatusFromFindings([])).toBe("current");
  });
});

describe("computeEpicHealth", () => {
  const opts = { nowMs: NOW_MS };

  it('is "missing" for an epic with no Execution Plan section at all', () => {
    const snap = snapshot([child("ENG-2"), child("ENG-3")]);
    const health = computeEpicHealth(snap, opts);
    expect(health.planStatus).toBe("missing");
    expect(health.identifier).toBe("ENG-1");
    expect(health.findingCounts.warn).toBeGreaterThan(0);
  });

  it('is "current" for a freshly rendered, structurally matching plan', () => {
    const snap = snapshot([child("ENG-2"), child("ENG-3")]);
    snap.epic.description = renderPlan(
      snap,
      plan({
        lanes: [
          { name: "all", issues: snap.children.map((c) => c.identifier) },
        ],
      }),
      NOW_MS,
    );
    const health = computeEpicHealth(snap, opts);
    expect(health.planStatus).toBe("current");
    expect(health.findingCounts.warn).toBe(0);
    expect(health.findingCounts.error).toBe(0);
  });

  it('is "stale" once the live graph moves past what the stamp recorded', () => {
    const snap = snapshot([child("ENG-2"), child("ENG-3")]);
    snap.epic.description = renderPlan(
      snap,
      plan({
        lanes: [
          { name: "all", issues: snap.children.map((c) => c.identifier) },
        ],
      }),
      NOW_MS,
    );
    // A new open child the stamp never saw: the structure hash disagrees.
    snap.children.push(child("ENG-4"));
    expect(computeEpicHealth(snap, opts).planStatus).toBe("stale");
  });

  it('is "stale" once the plan is older than the age threshold, however well it matches', () => {
    const snap = snapshot([child("ENG-2"), child("ENG-3")]);
    snap.epic.description = renderPlan(
      snap,
      plan({
        lanes: [
          { name: "all", issues: snap.children.map((c) => c.identifier) },
        ],
      }),
      NOW_MS,
    );
    const later = NOW_MS + 31 * 86_400_000;
    expect(computeEpicHealth(snap, { nowMs: later }).planStatus).toBe("stale");
    expect(
      computeEpicHealth(snap, { nowMs: later, maxAgeDays: 60 }).planStatus,
    ).toBe("current");
  });

  it("findingCounts is exactly lint()'s own output, tallied by severity", () => {
    const snap = snapshot([child("ENG-2"), child("ENG-3")]);
    const findings = lint(snap, opts);
    const health = computeEpicHealth(snap, opts);
    const want = { error: 0, warn: 0, info: 0 };
    for (const finding of findings) want[finding.severity]++;
    expect(health.findingCounts).toEqual(want);
    expect(health.findings).toEqual(findings);
  });
});

function health(over: Partial<EpicHealth>): EpicHealth {
  return {
    identifier: "ENG-1",
    title: "x",
    url: "https://tracker.example/ENG-1",
    priority: 2,
    planStatus: "current",
    findingCounts: { error: 0, warn: 0, info: 0 },
    findings: [],
    ...over,
  };
}

describe("rankEpics", () => {
  it("orders missing before stale before current, regardless of key", () => {
    const missing = health({ identifier: "ENG-9", planStatus: "missing" });
    const stale = health({ identifier: "ENG-1", planStatus: "stale" });
    const current = health({ identifier: "ENG-5", planStatus: "current" });
    expect(
      rankEpics([current, stale, missing]).map((e) => e.identifier),
    ).toEqual(["ENG-9", "ENG-1", "ENG-5"]);
  });

  it("within a status tier, ranks more errors first, then more warns, then more infos", () => {
    const tier = (
      identifier: string,
      error: number,
      warn: number,
      info: number,
    ) =>
      health({
        identifier,
        planStatus: "stale",
        findingCounts: { error, warn, info },
      });
    expect(
      rankEpics([
        tier("A", 0, 3, 0),
        tier("B", 1, 0, 0),
        tier("C", 0, 0, 5),
      ]).map((e) => e.identifier),
    ).toEqual(["B", "A", "C"]);
  });

  it("breaks a complete tie by key, never by input order", () => {
    const x = health({ identifier: "ENG-20" });
    const y = health({ identifier: "ENG-3" });
    expect(rankEpics([x, y]).map((e) => e.identifier)).toEqual([
      "ENG-20",
      "ENG-3",
    ]);
    expect(rankEpics([y, x]).map((e) => e.identifier)).toEqual([
      "ENG-20",
      "ENG-3",
    ]);
  });

  it("does not sort by epic priority: plan health is the only key", () => {
    const urgent = health({ identifier: "ENG-9", priority: 1 });
    const low = health({
      identifier: "ENG-1",
      priority: 4,
      planStatus: "missing",
    });
    expect(rankEpics([urgent, low]).map((e) => e.identifier)).toEqual([
      "ENG-1",
      "ENG-9",
    ]);
  });
});

describe("formatSweepTable", () => {
  it("reports no open epics found for an empty list", () => {
    expect(formatSweepTable([])).toBe("No open epics found.");
  });

  it("renders one row per epic, in the given order, under a header", () => {
    const out = formatSweepTable([
      health({
        identifier: "ENG-9",
        planStatus: "missing",
        title: "Needs a plan",
      }),
      health({ identifier: "ENG-1", title: "Fine" }),
    ]);
    const lines = out.split("\n");
    expect(lines[0]).toMatch(/STATUS.*ERR.*WARN.*INFO.*PRI.*EPIC.*TITLE/);
    expect(lines[1]).toContain("ENG-9");
    expect(lines[1]).toContain("NONE");
    expect(lines[2]).toContain("ENG-1");
    expect(lines[2]).toContain("OK");
  });
});

/** An epic with two children; `planned` renders and applies its plan first. */
async function addEpic(
  t: MemoryTracker,
  key: string,
  opts: { planned?: boolean; priority?: number } = {},
): Promise<void> {
  t.add(
    memoryIssue(key, {
      isEpic: true,
      labels: ["epic"],
      priority: opts.priority ?? 2,
      title: `Epic ${key}`,
      description: "## Outcome\n\nShip it.",
    }),
  );
  const kids = [`${key}1`, `${key}2`];
  for (const k of kids)
    t.add(memoryIssue(`ENG-${k.slice(4)}`, { parent: key }));
  if (opts.planned !== true) return;
  const keys = kids.map((k) => `ENG-${k.slice(4)}`);
  const p = plan({
    epic: key,
    lanes: [{ name: "all", issues: keys }],
  });
  const ctx = { settings: SETTINGS };
  const first = await applyPlan(t, key, p, null, ctx, () => NOW_MS);
  await applyPlan(t, key, p, first.digest, ctx, () => NOW_MS);
}

describe("sweep over an in-memory tracker", () => {
  async function scope() {
    const t = new Memory();
    await addEpic(t, "ENG-100", { planned: true, priority: 1 });
    await addEpic(t, "ENG-200", { planned: true });
    // ENG-200 grows a child its stamp never saw.
    t.add(memoryIssue("ENG-2003", { parent: "ENG-200" }));
    await addEpic(t, "ENG-9000");
    return t;
  }

  it("ranks worst-health epics first, in an order the keys alone would not produce", async () => {
    const t = await scope();
    const lines: string[] = [];
    const code = await sweepMain(
      ["--format", "json"],
      (s) => lines.push(s),
      fakeRuntime(t),
    );
    expect(code).toBe(0);
    const ranked = JSON.parse(lines.join("\n")) as EpicHealth[];
    expect(ranked.map((h) => h.identifier)).toEqual([
      "ENG-9000",
      "ENG-200",
      "ENG-100",
    ]);
    expect(ranked.map((h) => h.planStatus)).toEqual([
      "missing",
      "stale",
      "current",
    ]);
    // Read-only: the sweep wrote nothing.
    const before = t.writes.length;
    expect(before).toBeGreaterThan(0);
    await sweepMain([], quiet, fakeRuntime(t));
    expect(t.writes.length).toBe(before);
  });

  it("is reached through the plan-epic command, and prints the plain-text table without --format", async () => {
    const t = await scope();
    const lines: string[] = [];
    const code = await planEpicMain(
      ["sweep"],
      (s) => lines.push(s),
      fakeRuntime(t),
    );
    expect(code).toBe(0);
    const out = lines.join("\n");
    expect(out).toMatch(/STATUS.*ERR.*WARN.*INFO.*PRI.*EPIC.*TITLE/);
    expect(out.indexOf("ENG-9000")).toBeLessThan(out.indexOf("ENG-100"));
    expect(() => JSON.parse(out)).toThrow();
  });

  it("reads the age threshold from the planner's settings, the flag overriding it", async () => {
    const t = await scope();
    const later = NOW_MS + 40 * 86_400_000;
    const rank = async (args: string[], maxPlanAgeDays: number) => {
      const lines: string[] = [];
      await sweepMain(
        ["--format", "json", ...args],
        (s) => lines.push(s),
        fakeRuntime(t, {
          nowMs: () => later,
          settings: () => ({
            opsCheckCommand: null,
            maxPlanAgeDays,
            scope: DEFAULT_SCOPE,
          }),
        }),
      );
      return (JSON.parse(lines.join("\n")) as EpicHealth[]).map(
        (h) => h.planStatus,
      );
    };
    expect(await rank([], 30)).toEqual(["missing", "stale", "stale"]);
    expect(await rank([], 90)).toEqual(["missing", "stale", "current"]);
    expect(await rank(["--maxPlanAgeDays", "30"], 90)).toEqual([
      "missing",
      "stale",
      "stale",
    ]);
  });

  it("says so when no epic is open, once the tracker has the epic label", async () => {
    const t = new Memory([
      memoryIssue("ENG-5", { isEpic: true, labels: ["epic"] }),
    ]);
    t.issue("ENG-5").state = { name: "Done", type: "completed" };
    const lines: string[] = [];
    await sweepMain([], (s) => lines.push(s), fakeRuntime(t));
    expect(lines).toEqual(["No open epics found."]);
  });
});

describe("sweep on a tracker whose epics are a native type", () => {
  it("reports an empty scope as empty, not refused, when epic_types is configured", async () => {
    const t = new Memory([memoryIssue("ENG-5", { labels: [] })]);
    const lines: string[] = [];
    const typed = fakeRuntime(t, {
      readContext: () => ({ settings: SETTINGS, epicTypes: ["Epic"] }),
    });
    expect(await sweepMain([], (s) => lines.push(s), typed)).toBe(0);
    expect(lines).toEqual(["No open epics found."]);
    await expect(sweepMain([], quiet, fakeRuntime(t))).rejects.toThrow(
      "does not exist",
    );
  });
});

describe("sweep fails closed", () => {
  it("refuses a tracker scope that does not answer, writing nothing", async () => {
    const t = new Memory();
    t.failOn = (op) => (op === "reach" ? new Error("no answer") : undefined);
    await expect(sweepMain([], quiet, fakeRuntime(t))).rejects.toThrow(
      "no answer",
    );
    expect(t.writes).toEqual([]);
  });

  it("refuses an epic label nothing carries, rather than reporting no open epics", async () => {
    const t = new Memory([memoryIssue("ENG-7", { labels: ["bug"] })]);
    await expect(sweepMain([], quiet, fakeRuntime(t))).rejects.toThrow(
      /the label 'epic' does not exist/,
    );
  });

  it("refuses a listing that could not take an issue in full", async () => {
    const t = new Memory();
    await addEpic(t, "ENG-100");
    const open = t.openIssues.bind(t);
    t.openIssues = async (q) =>
      (await open(q)).map((i) => ({ ...i, truncated: ["labels"] }));
    await expect(sweepMain([], quiet, fakeRuntime(t))).rejects.toThrow(
      /could not take labels in full/,
    );
  });

  it("refuses an epic whose own read fails, instead of ranking the rest as the whole", async () => {
    const t = new Memory();
    await addEpic(t, "ENG-100");
    await addEpic(t, "ENG-200");
    t.failOn = (op, args) =>
      op === "listChildren" && args === "ENG-200"
        ? new Error("children unavailable")
        : undefined;
    const lines: string[] = [];
    await expect(
      sweepMain([], (s) => lines.push(s), fakeRuntime(t)),
    ).rejects.toThrow("children unavailable");
    expect(lines).toEqual([]);
  });

  it("rejects an unsupported --format value as a usage error, before touching the tracker", async () => {
    const t = new Memory();
    await expect(
      sweepMain(["--format", "jsno"], quiet, fakeRuntime(t)),
    ).rejects.toBeInstanceOf(UsageError);
    await expect(
      sweepMain(["--format", "jsno"], quiet, fakeRuntime(t)),
    ).rejects.toThrow(/--format must be "json"/);
    expect(t.reads).toEqual([]);
  });

  it("rejects a negative age threshold as a usage error", async () => {
    await expect(
      sweepMain(["--maxPlanAgeDays=-1"], quiet, fakeRuntime(new Memory())),
    ).rejects.toBeInstanceOf(UsageError);
  });
});
