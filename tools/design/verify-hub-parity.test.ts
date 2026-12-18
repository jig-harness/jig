import { afterEach, describe, expect, test } from "bun:test";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  type Case,
  features,
  loadCases,
  parseCase,
  runCase,
} from "./hub-parity/cases.ts";
import { compare } from "./hub-parity/compare.ts";
import { type Faults, runModel } from "./hub-parity/model.ts";
import { type Workflow, verifyHubParity } from "./hub-parity/inventory.ts";
import type { Timing } from "./hub-parity/timing.ts";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const PARITY = join(REPO_ROOT, "design", "hub-parity");
const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function copyParity(): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-parity-"));
  temps.push(dir);
  cpSync(PARITY, dir, { recursive: true });
  return dir;
}

function editWorkflows(
  dir: string,
  edit: (list: Workflow[]) => Workflow[],
): void {
  const path = join(dir, "workflows.json");
  const record = JSON.parse(readFileSync(path, "utf8")) as {
    workflows: Workflow[];
  };
  record.workflows = edit(record.workflows);
  writeFileSync(path, JSON.stringify(record));
}

function editCase(dir: string, id: string, edit: (c: Case) => void): void {
  const path = join(dir, "cases", `${id}.json`);
  const c = JSON.parse(readFileSync(path, "utf8")) as Case;
  edit(c);
  writeFileSync(path, JSON.stringify(c));
}

function caseOf(id: string): Case {
  const loaded = loadCases(join(PARITY, "cases")).get(id);
  if (!loaded) throw new Error(`no case ${id}`);
  return loaded.case;
}

describe("hub parity record", () => {
  test("every supported workflow maps to a passing case or a retirement", () => {
    expect(verifyHubParity(REPO_ROOT)).toEqual([]);
  });

  test("removing a workflow's entry fails the completeness check", () => {
    const dir = copyParity();
    editWorkflows(dir, (list) => list.filter((w) => w.id !== "skill:followup"));
    expect(verifyHubParity(REPO_ROOT, dir)).toContain(
      "skill:followup is supported by the release but has no parity entry",
    );
  });

  test("removing a dispatcher action's entry fails the completeness check", () => {
    const dir = copyParity();
    editWorkflows(dir, (list) =>
      list.filter((w) => w.id !== "dispatcher:red-base"),
    );
    expect(verifyHubParity(REPO_ROOT, dir)).toContain(
      'dispatcher action "Red-base detection & check (`red-base-check`)" needs exactly one parity entry',
    );
  });

  test("removing a mapped case fails the completeness check", () => {
    const dir = copyParity();
    rmSync(join(dir, "cases", "followup-settle.json"));
    expect(verifyHubParity(REPO_ROOT, dir)).toContain(
      "skill:followup: case followup-settle does not exist",
    );
  });

  test("an entry without a case or a retirement fails", () => {
    const dir = copyParity();
    editWorkflows(dir, (list) =>
      list.map((w) => (w.id === "skill:review" ? { ...w, cases: [] } : w)),
    );
    expect(verifyHubParity(REPO_ROOT, dir)).toContain(
      "skill:review: map it to cases or to a retirement, exactly one of the two",
    );
  });

  test("a retirement must name an existing design section", () => {
    const dir = copyParity();
    editWorkflows(dir, (list) =>
      list.map((w) =>
        w.id === "cli:dispatch"
          ? {
              ...w,
              retirement: "design/hub-protocol/catalog.md#no-such-section",
            }
          : w,
      ),
    );
    expect(verifyHubParity(REPO_ROOT, dir)).toContain(
      "cli:dispatch: retirement design/hub-protocol/catalog.md#no-such-section names no design section",
    );
  });

  test("removing the overlap case leaves a required condition uncovered", () => {
    const dir = copyParity();
    editWorkflows(dir, (list) =>
      list.map((w) => ({
        ...w,
        ...(w.cases
          ? { cases: w.cases.filter((c) => c !== "overlap-takeover") }
          : {}),
      })),
    );
    rmSync(join(dir, "cases", "overlap-takeover.json"));
    expect(verifyHubParity(REPO_ROOT, dir)).toContain(
      "no case exercises overlap-takeover",
    );
  });

  test("removing a review case names the condition nothing shows any more", () => {
    const dir = copyParity();
    rmSync(join(dir, "review-cases", "overflow.json"));
    expect(verifyHubParity(REPO_ROOT, dir)).toEqual([
      "no passing review case shows: overflow past two hundred threads",
    ]);
  });

  test("every scenario's wall time is collected on request", () => {
    const timings: Timing[] = [];
    verifyHubParity(REPO_ROOT, PARITY, timings);
    const scenarios = timings.map((t) => t.scenario);
    expect(scenarios).toContain("workflow/pickup");
    expect(scenarios).toContain("review/overflow");
  });

  test("an overlap case must inherit a writer, a hold and an uncertain effect", () => {
    const dir = copyParity();
    editCase(dir, "overlap-takeover", (c) => {
      if (c.prior) c.prior.holds = [];
    });
    expect(verifyHubParity(REPO_ROOT, dir)).toContain(
      "case overlap-takeover: an overlap case needs a prior writer, an active hold and an uncertain effect",
    );
  });
});

describe("hub parity mappings", () => {
  test("a mapped case must carry an event exercising the workflow", () => {
    const dir = copyParity();
    editCase(dir, "drive-round", (c) => {
      c.events = c.events.filter(
        (event) =>
          !(event.type === "exercise" && event.workflow === "skill:fix-ci"),
      );
      for (const event of c.events)
        event.via = (event.via ?? []).filter((w) => w !== "skill:fix-ci");
    });
    expect(verifyHubParity(REPO_ROOT, dir)).toContain(
      "skill:fix-ci: case drive-round has no event exercising it",
    );
  });

  test("a retirement must name a row of the cutover retirements", () => {
    const dir = copyParity();
    editWorkflows(dir, (list) =>
      list.map((w) =>
        w.id === "cli:dispatch probe"
          ? { ...w, retiredMechanism: "Something never retired" }
          : w,
      ),
    );
    expect(verifyHubParity(REPO_ROOT, dir)).toContain(
      "cli:dispatch probe: its retirement names no row of design/hub-protocol/catalog.md's cutover retirements",
    );
  });

  test("a fence or settle that matches nothing fails the case", () => {
    const c = caseOf("overlap-takeover");
    c.events.push({ type: "fence", at: 900, writer: "nobody@nowhere" });
    c.events.push({
      type: "settle",
      at: 900,
      effect: "pickup:sandbox/app#404",
      outcome: "applied",
    });
    const failures = runCase(c);
    expect(failures).toContain("fence names no earlier writer: nobody@nowhere");
    expect(failures).toContain(
      "settle names no uncertain effect: pickup:sandbox/app#404",
    );
  });
});

describe("acceptance comparison", () => {
  test("an unexplained difference fails acceptance", () => {
    const c = caseOf("stopped-fleet");
    c.differences = c.differences.filter((d) => d.id !== "sandbox/app#1");
    expect(runCase(c)).toContain(
      "unexplained difference in work:sandbox/app#1",
    );
  });

  test("a declared difference that does not occur fails acceptance", () => {
    const c = caseOf("pickup");
    c.differences.push({
      dimension: "effects",
      id: "pickup:sandbox/app#99",
      class: "earlier-visibility",
      reason: "never happens",
      baseline: null,
      candidate: { id: "pickup:sandbox/app#99" },
    });
    expect(runCase(c)).toContain(
      "expected difference effects:pickup:sandbox/app#99 did not occur",
    );
  });

  test("a declared difference whose rows do not match fails acceptance", () => {
    const c = caseOf("hub-outage");
    for (const d of c.differences)
      if (d.dimension === "work") d.candidate = { id: d.id, status: "done" };
    expect(runCase(c)).toContain(
      "difference in work:sandbox/app#2 is not the one declared",
    );
  });

  test("a difference class is refused where its condition does not hold", () => {
    const loaded = loadCases(join(PARITY, "cases")).get("pickup");
    if (!loaded) throw new Error("no pickup case");
    const c = loaded.case;
    c.differences.push({
      dimension: "work",
      id: "sandbox/app#10",
      class: "outage-pause",
      reason: "no outage happens here",
      baseline: null,
      candidate: null,
    });
    expect(parseCase(JSON.stringify(c)).problems).toContain(
      "difference sandbox/app#10 is outage-pause where that condition does not hold",
    );
  });

  test("a duplicate sandbox effect fails acceptance", () => {
    const c = caseOf("pending-decision-recovery");
    expect(runCase(c, { forgetOnCrash: true })).toContain(
      "duplicate sandbox effect duty.notice:sandbox/app#4?base-branch (2×)",
    );
    expect(
      runCase(caseOf("lost-reply"), { resendPossiblySent: true }),
    ).toContain("duplicate sandbox effect pickup:sandbox/app#1@1 (2×)");
  });

  test("any attempted production effect fails acceptance", () => {
    const outcome = {
      work: [],
      blockers: [],
      decisions: [],
      receipts: [],
      effects: [],
    };
    const failures = compare(
      outcome,
      outcome,
      [],
      [
        {
          effect: "pickup:sandbox/app#1",
          receiver: "https://forge.example/app",
          at: 0,
        },
      ],
      ["sandbox://app"],
    );
    expect(failures).toContain(
      "production effect attempted: pickup:sandbox/app#1 to https://forge.example/app",
    );
  });
});

describe("case isolation", () => {
  const text = readFileSync(
    join(PARITY, "cases", "fresh-startup.json"),
    "utf8",
  );

  test("a case may not import legacy plugin state", () => {
    const c = JSON.parse(text) as Record<string, unknown>;
    c.legacy = { stateDatabase: "~/.jig/state.sqlite" };
    expect(parseCase(JSON.stringify(c)).problems).toContain(
      "unknown field legacy: a case starts from enrollment and source observations alone",
    );
  });

  test("a case may not carry an imported identity inside an event", () => {
    const c = JSON.parse(text) as { events: Record<string, unknown>[] };
    const first = c.events[0];
    if (first) first.identity = "plugin-record-17";
    const { problems } = parseCase(JSON.stringify(c));
    expect(problems).toContain("unknown expect field identity");
  });

  test("an expect event must assert something", () => {
    const c = JSON.parse(text) as Case;
    c.events.push({ type: "expect", at: 999 });
    expect(parseCase(JSON.stringify(c)).problems).toContain(
      "expect at 999s asserts nothing",
    );
  });

  test("a case may not send to a production receiver or carry production text", () => {
    const c = JSON.parse(text) as Case;
    const target = c.enrollment.targets[0];
    if (target) target.receiver = "https://api.github.com/repos/owner/app";
    const { problems } = parseCase(JSON.stringify(c));
    expect(problems).toContain(
      "target sandbox/app sends to https://api.github.com/repos/owner/app, not an isolated receiver",
    );
    expect(problems.some((p) => p.startsWith("carries production text"))).toBe(
      true,
    );
  });
});

describe("cases catch a candidate missing a guard", () => {
  const faulted: [string, Faults][] = [
    ["overlap-takeover", { ignorePause: true }],
    ["reordered-events", { ignoreRevision: true }],
    ["narrower-grant", { ignoreGrant: true }],
    ["pending-decision-recovery", { forgetOnCrash: true }],
    ["lost-reply", { resendPossiblySent: true }],
    ["release-rerun", { ignoreOwnerGeneration: true }],
    ["release-rerun", { ignoreRerunCount: true }],
  ];
  for (const [id, faults] of faulted) {
    test(`${id} fails with ${Object.keys(faults).join(", ")}`, () => {
      expect(runCase(caseOf(id))).toEqual([]);
      expect(runCase(caseOf(id), faults).length).toBeGreaterThan(0);
    });
  }

  test("overlapping targets stay paused until the writer is fenced and every inherited effect settles", () => {
    const failures = runCase(caseOf("overlap-takeover"), { ignorePause: true });
    expect(failures).toContain('at 0s expected paused ["sandbox/app"], got []');
  });
});

describe("work attempts", () => {
  const enrollment = {
    targets: [{ id: "sandbox/app", receiver: "sandbox://app" }],
    grants: { coordinator: ["sandbox/app"], viewer: ["sandbox/app"] },
  };

  test("a second round starts a new attempt effect while the first stays recorded", () => {
    const run = runModel({
      enrollment: {
        targets: [{ id: "sandbox/app", receiver: "sandbox://app" }],
        grants: { coordinator: ["sandbox/app"], viewer: ["sandbox/app"] },
      },
      events: [
        {
          type: "observe",
          at: 0,
          target: "sandbox/app",
          item: "pr-1",
          revision: 1,
          task: "review.respond",
          state: "ready",
        },
        {
          type: "observe",
          at: 10,
          target: "sandbox/app",
          item: "pr-1",
          revision: 2,
          task: "review.respond",
          state: "done",
        },
        {
          type: "observe",
          at: 20,
          target: "sandbox/app",
          item: "pr-1",
          revision: 3,
          attempt: 2,
          task: "review.respond",
          state: "ready",
        },
      ],
    });
    expect(run.failures).toEqual([]);
    expect(run.deliveries.map((d) => d.effect)).toEqual([
      "review.respond:sandbox/app#pr-1@1",
      "review.respond:sandbox/app#pr-1@2",
    ]);
  });

  test("a stale observation cannot release a carried hold", () => {
    const run = runModel({
      enrollment,
      prior: {
        writers: [],
        holds: [{ work: "sandbox/app#1" }],
        uncertain: [],
      },
      events: [
        {
          type: "observe",
          at: 10,
          target: "sandbox/app",
          item: "1",
          revision: 2,
          task: "pickup",
          state: "ready",
        },
        {
          type: "observe",
          at: 20,
          target: "sandbox/app",
          item: "1",
          revision: 1,
          task: "pickup",
          state: "ready",
          hold: false,
        },
        {
          type: "expect",
          at: 20,
          paused: [],
          effects: [],
        },
      ],
    });
    expect(run.failures).toEqual([]);
    expect(run.outcome.blockers).toContainEqual({
      id: "sandbox/app#1/hold",
      work: "sandbox/app#1",
      reason: "hold",
    });
  });
});

describe("difference classes and declarations", () => {
  test("an effect row cannot be declared earlier-visibility", () => {
    const c = caseOf("hub-outage");
    const d = c.differences.find((x) => x.dimension === "effects");
    if (!d) throw new Error("no effects difference");
    d.class = "earlier-visibility";
    expect(parseCase(JSON.stringify(c)).problems).toContain(
      `difference ${d.id} is earlier-visibility where that condition does not hold`,
    );
  });

  test("outage-pause requires a ready observation during that outage and a matching pause", () => {
    const c = caseOf("stopped-fleet");
    const d = c.differences.find((x) => x.dimension === "blockers");
    if (!d?.candidate) throw new Error("no blocker difference");
    d.class = "outage-pause";
    d.candidate.reason = "hub-down";
    d.candidate.id = "sandbox/app#1/hub-down";
    d.id = "sandbox/app#1/hub-down";
    expect(parseCase(JSON.stringify(c)).problems).toContain(
      "difference sandbox/app#1/hub-down is outage-pause where that condition does not hold",
    );
    const moved = caseOf("hub-outage");
    const blocker = moved.differences.find((x) => x.dimension === "blockers");
    if (!blocker?.candidate) throw new Error("no blocker");
    blocker.candidate.reason = "fleet-stopped";
    blocker.candidate.id = "sandbox/app#2/fleet-stopped";
    blocker.id = "sandbox/app#2/fleet-stopped";
    expect(parseCase(JSON.stringify(moved)).problems).toContain(
      "difference sandbox/app#2/fleet-stopped is outage-pause where that condition does not hold",
    );
  });

  test("a duplicate difference declaration fails acceptance", () => {
    const c = caseOf("pickup");
    const d = c.differences[0];
    if (!d?.baseline) throw new Error("no first difference");
    c.differences = [
      { ...d, baseline: { ...d.baseline, outcome: "other" } },
      d,
    ];
    expect(runCase(c)).toContain(
      "difference receipts:dispatch-tick:2026-12-01T09:00:00Z is declared more than once",
    );
    expect(parseCase(JSON.stringify(c)).problems).toContain(
      "difference receipts:dispatch-tick:2026-12-01T09:00:00Z is declared more than once",
    );
  });
});

describe("counted release re-runs in the model", () => {
  const enrollment = {
    targets: [{ id: "sandbox/app", receiver: "sandbox://app" }],
    grants: { coordinator: ["sandbox/app"], viewer: ["sandbox/app"] },
  };

  test("a held release sends no re-run", () => {
    const run = runModel({
      enrollment,
      events: [
        {
          type: "observe",
          at: 0,
          target: "sandbox/app",
          item: "release-3",
          revision: 1,
          task: "duty.release-tag",
          state: "ready",
          hold: true,
          authorized: 1,
        },
        {
          type: "rerun",
          at: 1,
          target: "sandbox/app",
          item: "release-3",
          attempt: 1,
          ownerGeneration: 1,
        },
      ],
    });
    expect(run.deliveries).toEqual([]);
    expect(run.outcome.receipts).toContainEqual({
      id: "forge.rerun-checks:sandbox/app#release-3@1!not-admitted",
      outcome: "refused",
    });
  });
});

describe("replay conditions require matching assertions", () => {
  test("a hub outage needs an assertion that the ready work was not sent", () => {
    const c = caseOf("hub-outage");
    c.events = c.events.filter((e) => e.type !== "expect");
    expect(features(c).has("hub-outage")).toBe(false);
  });

  test("a narrowed grant needs an assertion after the narrowing", () => {
    const c = caseOf("narrower-grant");
    c.events = c.events.filter((e) => e.type !== "expect" || e.at < 30);
    expect(features(c).has("narrower-grant")).toBe(false);
  });

  test("decision recovery needs the same work and question to be answered", () => {
    const c = caseOf("pending-decision-recovery");
    for (const e of c.events)
      if (e.type === "observe" && e.answer !== undefined) e.item = "5";
    expect(features(c).has("pending-decision-recovery")).toBe(false);
  });

  test("a missing counted release re-run case fails the parity record", () => {
    const dir = copyParity();
    rmSync(join(dir, "cases", "release-rerun.json"));
    editWorkflows(dir, (list) =>
      list.map((w) =>
        w.id === "dispatcher:release-tag"
          ? {
              ...w,
              duties: ["settle the release"],
              failures: ["the tag is missing"],
              cases: ["followup-settle"],
            }
          : w,
      ),
    );
    expect(verifyHubParity(REPO_ROOT, dir)).toContain(
      "no case exercises counted-release-rerun",
    );
  });

  test("a counted release re-run needs its refusals asserted beside the sent re-run", () => {
    const c = caseOf("release-rerun");
    expect(features(c).has("counted-release-rerun")).toBe(true);
    for (const e of c.events)
      if (e.type === "expect" && e.refused)
        e.refused = e.refused.filter((r) => !r.endsWith("!stale-generation"));
    expect(features(c).has("counted-release-rerun")).toBe(false);
  });

  test("overlap pause must cover every overlapping writer target", () => {
    const c = caseOf("overlap-takeover");
    c.prior?.writers[0]?.targets.push("sandbox/docs");
    expect(features(c).has("overlap-takeover")).toBe(false);
  });
});

describe("workflow exercise evidence", () => {
  test("removing a failure exercise fails the completeness check", () => {
    const dir = copyParity();
    editCase(dir, "drive-round", (c) => {
      c.events = c.events.filter(
        (event) =>
          !(
            event.type === "exercise" &&
            event.workflow === "skill:fix-ci" &&
            event.result === "the failure is in the base"
          ),
      );
    });
    expect(verifyHubParity(REPO_ROOT, dir)).toContain(
      'skill:fix-ci: no case asserts its failure "the failure is in the base"',
    );
  });

  test("an exercise must record a result or failure in a mapped case", () => {
    const dir = copyParity();
    editCase(dir, "local-work", (c) => {
      c.events.push({
        type: "exercise",
        at: 9999,
        workflow: "cli:install",
        duty: "result",
        outcome: "failed",
        result: "writes each component's timer and the jig command",
      });
    });
    expect(verifyHubParity(REPO_ROOT, dir)).toContain(
      "case local-work: exercise at 9999s outcome failed does not match result",
    );
  });
});

describe("notice admission", () => {
  const enrollment = {
    targets: [{ id: "sandbox/app", receiver: "sandbox://app" }],
    grants: { coordinator: ["sandbox/app"], viewer: ["sandbox/app"] },
  };
  const pendingQuestion = {
    type: "observe" as const,
    at: 10,
    target: "sandbox/app",
    item: "1",
    revision: 1,
    task: "pickup" as const,
    state: "ready" as const,
    question: "base-branch",
  };

  test("a stopped fleet offers no notice for a pending question", () => {
    const run = runModel({
      enrollment,
      events: [{ type: "fleet", at: 0, state: "stopped" }, pendingQuestion],
    });
    expect(run.deliveries).toEqual([]);
    expect(run.outcome.decisions).toEqual([
      { id: "sandbox/app#1?base-branch", state: "pending" },
    ]);
  });

  test("an uncertain effect withholds the notice until it settles", () => {
    const before = runModel({
      enrollment,
      prior: {
        writers: [],
        holds: [],
        uncertain: [
          { effect: "pickup:sandbox/app#1@1", work: "sandbox/app#1" },
        ],
      },
      events: [pendingQuestion],
    });
    expect(before.deliveries).toEqual([]);
    const after = runModel({
      enrollment,
      prior: {
        writers: [],
        holds: [],
        uncertain: [
          { effect: "pickup:sandbox/app#1@1", work: "sandbox/app#1" },
        ],
      },
      events: [
        pendingQuestion,
        {
          type: "settle",
          at: 20,
          effect: "pickup:sandbox/app#1@1",
          outcome: "applied",
        },
      ],
    });
    expect(after.deliveries.map((d) => d.effect)).toEqual([
      "duty.notice:sandbox/app#1?base-branch",
    ]);
  });
});
