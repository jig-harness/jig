/**
 * The enforced order's effect on batches, lanes and starts: batches whose
 * members stand apart split where the ranking puts other work between them, no
 * lane holds a start back while ready work in another lane could take it, the
 * launch sequence keeps the ranking's order, and a repository's start policy
 * and filters decide what is admitted. The host's own `priorities.enforce`
 * setting is checked beside this in `priorities-enforce.test.ts`.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WeightedLane } from "../../shared/priorities/lanes.ts";
import { rank } from "../../shared/priorities/ranker.ts";
import {
  input,
  item,
  objectiveWork,
} from "../../shared/__tests__/priorities-fixtures.ts";
import type { ApplyState } from "../lib/actions/launch.ts";
import { pickupSequence } from "../lib/actions/pickup.ts";
import { priorityLines } from "../lib/priorities-lines.ts";
import { enforcePickupOrder, membersOf } from "../lib/priorities-order.ts";
import { preparePriorities, rankPriorities } from "../lib/tick-priorities.ts";
import type { Action, RepoReport } from "../lib/types.ts";
import {
  NOW,
  SLUG,
  checkout,
  classesOf,
  cleanupScratch,
  host,
  part,
  targets,
  tick,
  writeWeights,
} from "./priorities-enforce-fixtures.ts";
import { pickup, wanted } from "./priorities-pickup-fixtures.ts";
import { report } from "./line-fixtures.ts";

afterEach(cleanupScratch);

describe("a batch whose members stand apart in the enforced order", () => {
  // Ranked #101 core, #201 tactical, #102 core, #103 core, #202 tactical, #203 tactical.
  const items = objectiveWork(3, ["core", "tactical"]);
  const ranking = (w: Partial<Record<WeightedLane, number>> = {}) => {
    const base = input({
      snapshot: { readAt: "now", items },
      capacity: { starts: items.length },
      weights: {
        weights: {
          core: 50,
          tactical: 25,
          peripheral: 10,
          "bug-other": 15,
          ...w,
        },
        source: "file",
        problems: [],
      },
    });
    return { ranking: rank(base), classes: classesOf(items, base.records) };
  };
  /** Each member's own pickup, as the plan makes it before batching. */
  const own = (key: string): Action => ({
    ...pickup(key),
    reason: `assigned ${key}`,
    evidence: { title: `item ${key}` },
  });
  /** A batch as the plan makes it: the lead's pickup carrying its members and each member's own pickup. */
  const planned = (keys: string[]): Action => {
    const lead = own(keys[0] as string);
    return {
      ...lead,
      reason: `${lead.reason}; one work-batch pickup for ${keys.join(", ")}`,
      evidence: {
        ...lead.evidence,
        batchItems: JSON.stringify(keys.map((key) => ({ key, person: "p" }))),
      },
      batchParts: keys.map(own),
    };
  };
  const shape = (actions: Action[]) =>
    actions.map((a) => [a.target, ...membersOf(a).slice(1)]);

  it("ranks the fixture with tactical work between two core items", () => {
    const { ranking: out } = ranking();
    expect(out.shortlist.filter((p) => p.eligible).map((p) => p.key)).toEqual([
      "#101",
      "#201",
      "#102",
      "#103",
      "#202",
      "#203",
    ]);
  });

  it("splits a batch whose members have ranked work between them, each member starting in its own place", () => {
    const { ranking: out, classes } = ranking();
    const { actions, order } = enforcePickupOrder(
      [planned(["#101", "#102"]), own("#201")],
      out,
      classes,
    );
    expect(shape(actions)).toEqual([["#101"], ["#201"], ["#102"]]);
    // A lone member starts as its own pickup, not as a one-member batch.
    expect(actions[0]?.evidence).toEqual({ title: "item #101" });
    expect(actions[0]?.batchParts).toBeUndefined();
    expect(actions[2]?.evidence).toEqual({ title: "item #102" });
    expect(actions[2]?.reason).toContain("assigned #102; the enforced order");
    expect(order.starts.map((s) => [s.target, s.lane])).toEqual([
      ["#101", "core"],
      ["#201", "tactical"],
      ["#102", "core"],
    ]);
  });

  it("keeps the members that stand together batched, under the lead where it is among them", () => {
    const { ranking: out, classes } = ranking();
    const { actions } = enforcePickupOrder(
      [planned(["#101", "#102", "#103"]), own("#201")],
      out,
      classes,
    );
    expect(shape(actions)).toEqual([["#101"], ["#201"], ["#102", "#103"]]);
    expect(actions[2]?.reason).toBe(
      "assigned #102; one work-batch pickup for #102, #103; the enforced order puts other work between #101's batch members, so #101, #102 + #103 start apart",
    );
    expect(actions[2]?.batchParts?.map((p) => p.target)).toEqual([
      "#102",
      "#103",
    ]);
  });

  it("names only the run's members in the reason of a run that keeps the batch's lead", () => {
    const { ranking: out, classes } = ranking();
    const { actions } = enforcePickupOrder(
      [planned(["#102", "#103", "#101"]), own("#201")],
      out,
      classes,
    );
    const run = actions.find((a) => a.target === "#102");
    expect(shape([run as Action])).toEqual([["#102", "#103"]]);
    expect(run?.reason).toContain("one work-batch pickup for #102, #103;");
    expect(run?.reason).not.toContain("for #102, #103, #101");
    expect(run?.batchParts?.map((p) => p.target)).toEqual(["#102", "#103"]);
  });

  it("keeps a batch whole when nothing it would start ahead of stands between its members", () => {
    const { ranking: out, classes } = ranking();
    const batch = planned(["#102", "#103"]);
    const { actions } = enforcePickupOrder(
      [own("#101"), batch, own("#201")],
      out,
      classes,
    );
    expect(shape(actions)).toEqual([["#101"], ["#201"], ["#102", "#103"]]);
    expect(actions[2]).toBe(batch);
  });

  it("splits two batches whose members alternate into a pickup each", () => {
    const { ranking: out, classes } = ranking();
    const { actions } = enforcePickupOrder(
      [planned(["#101", "#102"]), planned(["#201", "#103"])],
      out,
      classes,
    );
    expect(shape(actions)).toEqual([["#101"], ["#201"], ["#102"], ["#103"]]);
  });

  it("splits off an unranked member that ranked work stands ahead of", () => {
    const { ranking: out, classes } = ranking();
    const { actions, order } = enforcePickupOrder(
      [planned(["#101", "#900"]), own("#201")],
      out,
      classes,
    );
    expect(shape(actions)).toEqual([["#101"], ["#201"], ["#900"]]);
    expect(order.starts.at(-1)?.unranked).toBe(true);
  });

  it("keeps every other action in its place, the pieces of a split batch following at the last pickup's", () => {
    const { ranking: out, classes } = ranking();
    const rearm: Action = { ...pickup("PR #7"), stage: "rearm" };
    const { actions } = enforcePickupOrder(
      [planned(["#101", "#102"]), rearm, own("#201")],
      out,
      classes,
    );
    expect(actions.map((a) => a.target)).toEqual([
      "#101",
      "PR #7",
      "#201",
      "#102",
    ]);
  });

  it("drops a paused member's own pickup from the batch it leaves", () => {
    const { ranking: out, classes } = ranking({ tactical: 0 });
    const { actions, order } = enforcePickupOrder(
      [planned(["#102", "#202", "#103"])],
      out,
      classes,
    );
    expect(shape(actions)).toEqual([["#102", "#103"]]);
    expect(actions[0]?.batchParts?.map((p) => p.target)).toEqual([
      "#102",
      "#103",
    ]);
    expect(order.withheld.map((w) => w.target)).toEqual(["#202"]);
  });

  it("lets a paused lead's members start without it, under one of their own", () => {
    const { ranking: out, classes } = ranking({ tactical: 0 });
    const { actions, order } = enforcePickupOrder(
      [planned(["#201", "#101", "#102"])],
      out,
      classes,
    );
    expect(shape(actions)).toEqual([["#101", "#102"]]);
    expect(actions[0]?.evidence.title).toBe("item #101");
    expect(order.withheld.map((w) => [w.target, w.lane])).toEqual([
      ["#201", "tactical"],
    ]);
    expect(order.withheld[0]?.why).toContain("its batch starts without it");
    expect(order.starts.map((s) => s.target)).toEqual(["#101"]);
  });

  it("withholds every member whose lane is paused, and starts the one left as its own pickup", () => {
    const { ranking: out, classes } = ranking({ tactical: 0 });
    const { actions, order } = enforcePickupOrder(
      [planned(["#201", "#101", "#202"])],
      out,
      classes,
    );
    expect(actions.map((a) => [a.target, a.evidence])).toEqual([
      ["#101", { title: "item #101" }],
    ]);
    expect(order.withheld.map((w) => w.target)).toEqual(["#201", "#202"]);
  });

  it("withholds a batch whose lead and members are all paused, without claiming it started", () => {
    const { ranking: out, classes } = ranking({ tactical: 0 });
    const { actions, order } = enforcePickupOrder(
      [planned(["#201", "#202"])],
      out,
      classes,
    );
    expect(actions).toEqual([]);
    expect(order.withheld.map((w) => w.target)).toEqual(["#201", "#202"]);
    expect(order.withheld[0]?.why).not.toContain("starts without it");
    expect(order.starts).toEqual([]);
  });

  it("names the paused lead as the cause in the reason of the batch that starts without it", () => {
    const { ranking: out, classes } = ranking({ tactical: 0 });
    const { actions } = enforcePickupOrder(
      [planned(["#201", "#101", "#102"])],
      out,
      classes,
    );
    expect(actions[0]?.reason).toContain("#201 (");
    expect(actions[0]?.reason).not.toContain("priorities policy");
  });
});

describe("no lane keeps a start free", () => {
  it("puts every ready pickup of every lane in rotation in the order, the floor owed with no peripheral work ready", () => {
    const items = [
      ...objectiveWork(2, ["core", "tactical"]),
      item("#401", { type: "bug", priority: 3 }),
      item("#700"),
      item("#800", { isEpic: true, state: "ready" }),
    ];
    const base = input({
      snapshot: { readAt: "now", items },
      capacity: { starts: items.length },
      // Owed more than a whole start: the floor would pick peripheral work, and none is ready.
      week: { week: "2026-11-16", d0: 3, d0Reason: null, charges: [] },
    });
    const ranking = rank(base);
    expect(ranking.floor.owed).toBeGreaterThanOrEqual(1);
    const plan = items
      .filter((i) => i.key.startsWith("#") && !["#100", "#200"].includes(i.key))
      .map((i) => pickup(i.key));
    const { actions, order } = enforcePickupOrder(
      plan,
      ranking,
      classesOf(items, base.records),
    );
    expect(order.withheld).toEqual([]);
    expect(actions.map((a) => a.target).sort()).toEqual(
      plan.map((a) => a.target).sort(),
    );
    // Lent while no peripheral work is ready; the unallocated item and the epic follow the ranked work.
    expect(order.starts.map((s) => s.lane).slice(-2)).toEqual([
      "unallocated",
      "unallocated",
    ]);
    expect(order.starts.at(-1)?.why).toContain("not ranked: an epic");
  });

  it("names a pickup that did not start and why", () => {
    const r = report({
      priorities: {
        record: { source: "x", blocked: null, lastValid: null, revision: 1 },
        weights: { source: "defaults", problems: [] },
        policy: {
          unallocated: "start" as const,
          holdOtherBugs: false,
          objectiveBugs: false,
          sources: {
            unallocated: "default",
            holdOtherBugs: "default",
            objectiveBugs: "default",
          },
        },
        ranking: rank(input()),
        enforced: {
          starts: [
            {
              target: "#1",
              orderedBy: "#1",
              lane: "core",
              objective: "o",
              why: "position 1",
            },
            {
              target: "#2",
              orderedBy: "#2",
              lane: "tactical",
              objective: null,
              why: "position 2",
            },
          ],
          withheld: [],
        },
      },
      launches: [
        {
          target: "#1",
          action: "pickup",
          outcome: "waits",
          account: null,
          record: null,
          detail: "the epic is at its width",
        },
        {
          target: "#2",
          action: "pickup",
          outcome: "launched",
          account: "a",
          record: "r",
          detail: "launched",
        },
      ],
    });
    const lines = priorityLines(r, "wants");
    expect(lines).toContainEqual(
      "  waits    #1 [core o]: did not start, and the next in the order may take the start: the epic is at its width",
    );
    expect(lines).toContainEqual("  started  #2 [tactical]: position 2");
  });
});

describe("the launch sequence of an applied tick", () => {
  const wanted = ["#4", "#3", "#5", "#2"].map(pickup);
  const state = { tick: 12, repos: 1 } as ApplyState;
  const enforced = {
    enforced: { starts: [], withheld: [] },
  } as unknown as NonNullable<RepoReport["priorities"]>;

  it("keeps the ranking's order under a nonzero rotation cursor when the host opted in", () => {
    const seq = pickupSequence(state, { priorities: enforced }, wanted);
    expect(seq.map((a) => a.target)).toEqual(["#4", "#3", "#5", "#2"]);
  });

  it("rotates the unranked factory pickups when the host did not opt in", () => {
    const seq = pickupSequence(state, {}, wanted);
    expect(seq.map((a) => a.target)).toEqual(["#2", "#4", "#3", "#5"]);
  });
});

describe("repository start policy", () => {
  it("holds unallocated pickups, and host overrides restore them", () => {
    const h = host();
    writeFileSync(
      join(h.repo, ".config", "jig.yaml"),
      "priorities:\n  start_policy:\n    unallocated: hold\n",
    );
    const held = tick(h, true);
    expect(targets(held)).not.toContain("#1");
    expect(held.quiet).toContainEqual(
      expect.objectContaining({
        target: "#1",
        why: expect.stringContaining("hold"),
      }),
    );
    writeWeights(h, `repositories:\n  ${SLUG}:\n    unallocated: start\n`);
    const started = tick(h, true);
    expect(targets(started)).toContain("#1");
    expect(part(started).policy.sources.unallocated).toContain(
      "weights.local.yaml",
    );
  });

  it("keeps a repository bug floor independent and allows objective bugs into their lane", () => {
    const h = host();
    writeWeights(
      h,
      `repositories:\n  ${SLUG}:\n    hold_bug_other: true\n    objective_bugs: true\n`,
    );
    const bugs = [wanted("#20", null), wanted("#21", "core-goal")];
    for (const bug of bugs) if (bug.queueIssue) bug.queueIssue.type = "Bug";
    const r = report({
      path: h.repo,
      slug: SLUG,
      actions: bugs.map((b) => pickup(b.key)),
    });
    const prepared = preparePriorities(r, {
      slug: SLUG,
      path: h.repo,
      defaultBranch: "main",
      scope: SLUG,
      pickups: bugs,
      unplaced: [],
      trackerComplete: true,
      nowMs: NOW,
      env: { JIG_HOME: join(h.home, ".jig") },
      stateRoot: h.state,
      enforce: true,
    });
    expect(prepared).not.toBeNull();
    if (!prepared) return;
    rankPriorities([prepared], NOW, true, true);
    expect(targets(r)).toEqual(["#21"]);
    expect(r.quiet).toContainEqual(expect.objectContaining({ target: "#20" }));
    expect(part(r).enforced?.starts[0]?.lane).toBe("core");
  });
});

describe("filtered and per-repository starts", () => {
  it("admits only unallocated High bugs through a bug and priority filter", () => {
    const h = host();
    writeWeights(
      h,
      `repositories:\n  ${SLUG}:\n    unallocated:\n      types: [bug]\n      priority: high\n`,
    );
    const bugs = [
      wanted("#30", null),
      wanted("#31", null),
      wanted("#32", null),
    ];
    for (const [i, bug] of bugs.entries())
      if (bug.queueIssue) {
        bug.queueIssue.type = i === 1 ? "Feature" : "Bug";
        bug.queueIssue.assignee = null;
        bug.queueIssue.priority = i === 0 ? 3 : 2;
      }
    const r = report({
      path: h.repo,
      slug: SLUG,
      actions: bugs.map((b) => pickup(b.key)),
    });
    const p = preparePriorities(r, {
      slug: SLUG,
      path: h.repo,
      defaultBranch: "main",
      scope: SLUG,
      pickups: bugs,
      unplaced: [],
      trackerComplete: true,
      nowMs: NOW,
      env: { JIG_HOME: join(h.home, ".jig") },
      stateRoot: h.state,
      enforce: true,
    });
    expect(p).not.toBeNull();
    if (!p) return;
    rankPriorities([p], NOW, true, true);
    expect(targets(r)).toEqual(["#32"]);
    expect(r.quiet).toContainEqual(
      expect.objectContaining({
        target: "#30",
        why: expect.stringContaining("priority"),
      }),
    );
    expect(r.quiet).toContainEqual(
      expect.objectContaining({
        target: "#31",
        why: expect.stringContaining("type or labels"),
      }),
    );
  });

  it("pauses bugs in one repository without pausing another on the same host", () => {
    const h = host();
    const other = checkout();
    writeWeights(h, `repositories:\n  ${SLUG}:\n    hold_bug_other: true\n`);
    const prepare = (path: string, slug: string, key: string) => {
      const bug = wanted(key, null);
      if (bug.queueIssue) bug.queueIssue.type = "Bug";
      const r = report({ path, slug, actions: [pickup(key)] });
      const p = preparePriorities(r, {
        slug,
        path,
        defaultBranch: "main",
        scope: slug,
        pickups: [bug],
        unplaced: [],
        trackerComplete: true,
        nowMs: NOW,
        env: { JIG_HOME: join(h.home, ".jig") },
        stateRoot: h.state,
        enforce: true,
      });
      if (!p) throw new Error("preparation failed");
      return { r, p };
    };
    const a = prepare(h.repo, SLUG, "#40");
    const b = prepare(other, "example-org/other", "#41");
    rankPriorities([a.p, b.p], NOW, true, true);
    expect(targets(a.r)).toEqual([]);
    expect(targets(b.r)).toEqual(["#41"]);
  });
});
