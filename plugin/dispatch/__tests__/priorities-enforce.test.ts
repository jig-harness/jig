/**
 * The host's `priorities.enforce` opt-in: off, the tick's pickups keep the
 * plan's order whatever the ranking says; on, they start in the ranking's
 * order, the design's sample week launch by launch, and a weights file edited
 * between two ticks changes the next tick's first start.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { join } from "node:path";
import type { WeightedLane } from "../../shared/priorities/lanes.ts";
import { PRIORITIES_FILE } from "../../shared/priorities/record.ts";
import {
  type LaneEpochs,
  rank,
  readyLanes,
} from "../../shared/priorities/ranker.ts";
import type { SnapshotItem } from "../../shared/priorities/snapshot.ts";
import { closeWeek, type WeekCharge } from "../../shared/priorities/week.ts";
import {
  input,
  item,
  objectiveWork,
} from "../../shared/__tests__/priorities-fixtures.ts";
import { parseMachineConfigText } from "../lib/machine-config.ts";
import { priorityLines } from "../lib/priorities-lines.ts";
import { enforcePickupOrder } from "../lib/priorities-order.ts";
import { preparePriorities, rankPriorities } from "../lib/tick-priorities.ts";
import type { Action } from "../lib/types.ts";
import {
  NOW,
  SLUG,
  classesOf,
  cleanupScratch,
  host,
  part,
  targets,
  tick,
  writeWeights,
} from "./priorities-enforce-fixtures.ts";
import { PICKUPS, pickup, wanted } from "./priorities-pickup-fixtures.ts";
import { report } from "./line-fixtures.ts";

afterEach(cleanupScratch);

describe("the host's priorities.enforce setting", () => {
  it("is off unless the machine file says true, and refuses anything else", () => {
    const read = (text: string) => {
      const m = parseMachineConfigText(text, "dispatch.yaml");
      return m.ok ? (m.value.priorities?.enforce ?? false) : m.failure.reason;
    };
    expect(read("repositories: []\n")).toBe(false);
    expect(read("priorities:\n  enforce: true\n")).toBe(true);
    expect(read("priorities:\n  enforce: yes please\n")).toContain(
      "priorities.enforce must be true or false",
    );
    expect(read("priorities:\n  order: true\n")).toContain(
      "priorities has unknown key(s): order",
    );
  });

  it("off, keeps the plan's selection over a sequence of ticks, whatever the weights say", () => {
    const h = host();
    const plan = ["PR #7", ...PICKUPS.map(([k]) => k)];
    for (const weights of [null, "lanes:\n  core: 0\n", "lanes: [core: 1\n"]) {
      if (weights !== null) writeWeights(h, weights);
      const r = tick(h, false);
      expect(targets(r)).toEqual(plan);
      expect(part(r).enforced).toBeUndefined();
      expect(priorityLines(r, "would").at(-1)).toContain(
        "(dispatch's own selection)",
      );
    }
  });

  it("on, starts the pickups in the ranking's order and keeps every other action where it stands", () => {
    const r = tick(host(), true);
    expect(targets(r)).toEqual(["PR #7", "#4", "#3", "#5", "#2", "#1"]);
    const order = part(r).enforced;
    expect(order?.starts.map((s) => [s.target, s.lane])).toEqual([
      ["#4", "core"],
      ["#3", "tactical"],
      ["#5", "core"],
      ["#2", "peripheral"],
      ["#1", "unallocated"],
    ]);
    expect(order?.starts[0]?.objective).toBe("core-goal");
    expect(order?.starts[0]?.why).toContain("position 1: largest deficit");
    expect(order?.starts[4]?.why).toContain("outside every objective");
    const lines = priorityLines(r, "would");
    expect(lines).toContainEqual(
      expect.stringContaining("would    #4 [core core-goal]: position 1"),
    );
  });

  it("on, reads the weights file again on the next tick and changes its first start, with no restart", () => {
    const h = host();
    expect(targets(tick(h, true))[1]).toBe("#4");
    writeWeights(h, "lanes:\n  core: 0\n");
    const paused = tick(h, true);
    expect(targets(paused)).toEqual(["PR #7", "#3", "#2", "#1"]);
    expect(part(paused).enforced?.withheld).toEqual([
      expect.objectContaining({ target: "#4", lane: "core" }),
      expect.objectContaining({ target: "#5", lane: "core" }),
    ]);
    expect(priorityLines(paused, "would")).toContainEqual(
      expect.stringContaining(
        "withheld #4 [core]: its lane core is out of rotation",
      ),
    );
    writeWeights(h, "lanes:\n  core: 50\n  tactical: 0\n");
    expect(targets(tick(h, true))[1]).toBe("#4");
  });

  it("on, ranks only what the plan starts: a pickup a running session holds takes no start from its lane", () => {
    const r = tick(host(), true, {
      actions: ["#1", "#2", "#3", "#5"].map(pickup),
      running: [
        {
          target: "#4",
          stage: "pickup",
          reason: "a session is running for it",
          evidence: {},
        },
      ],
    });
    // #4 would hold core's first start; held, core's next item takes it.
    expect(targets(r)).toEqual(["#5", "#3", "#2", "#1"]);
    expect(part(r).ranking.excluded).toContainEqual({
      key: "#4",
      reason: "running: a session is running for it",
    });
  });

  it("on, lists a withheld pickup as quiet in the report", () => {
    const h = host();
    writeWeights(h, "lanes:\n  core: 0\n");
    const r = tick(h, true);
    expect(r.quiet).toContainEqual({
      target: "#4",
      class: "lane-paused",
      why: expect.stringContaining("its lane core is out of rotation"),
    });
  });

  it("on, a ranking that fails leaves the plan's order and says so", () => {
    const h = host();
    const r = report({
      path: h.repo,
      slug: SLUG,
      actions: PICKUPS.map(([k]) => pickup(k)),
    });
    const prepared = preparePriorities(r, {
      slug: SLUG,
      path: h.repo,
      defaultBranch: "main",
      scope: SLUG,
      pickups: PICKUPS.map(([k, l]) => wanted(k, l)),
      unplaced: [],
      trackerComplete: true,
      nowMs: NOW,
      env: { JIG_HOME: join(h.home, ".jig") },
      // A state root that is a file: the database cannot open.
      stateRoot: join(h.repo, PRIORITIES_FILE),
      enforce: true,
    });
    if (prepared === null) throw new Error("not prepared");
    rankPriorities([prepared], NOW, true, true);
    expect(targets(r)).toEqual(PICKUPS.map(([k]) => k));
    expect(r.priorities).toEqual({
      failed: expect.stringContaining(
        "pickups start in dispatch's own order this tick",
      ),
    });
  });
});

/** The design's sample week, the rows `shared/__tests__/priorities-sample-week.test.ts` checks the ranker against. */
const WEEK: Array<[number, string]> = [
  [1, "core"],
  [2, "tactical"],
  [3, "urgent"],
  [4, "core"],
  [5, "bug-other"],
  [6, "core"],
  [7, "tactical"],
  [8, "bug-high"],
  [9, "peripheral"],
  [10, "core"],
  [11, "core"],
  [12, "tactical"],
  [13, "bug-other"],
  [14, "core"],
  [15, "core"],
  [16, "peripheral"],
];

describe("the enforced order over the design's sample week", () => {
  it("starts each launch's pickup in the sample week's lane, ending core 7, tactical 3, peripheral 2, bug-other 2", () => {
    const previous: WeekCharge[] = Array.from({ length: 16 }, (_, i) => ({
      claimId: `prev-${i}`,
      lane: i === 0 ? "peripheral" : "core",
      objective: null,
      peripheralShare: 0.1,
      atMs: i,
    }));
    const opening = closeWeek("2026-11-09", previous, 0);
    const pools: SnapshotItem[] = [
      ...objectiveWork(20, ["core", "tactical"]),
      ...Array.from({ length: 6 }, (_, i) =>
        item(`#40${i}`, { type: "bug", priority: 3 }),
      ),
    ];
    const charges: WeekCharge[] = [];
    const taken: string[] = [];
    const startN: Partial<Record<WeightedLane, number>> = {};
    let ready = new Set<WeightedLane>();
    let revision = 0;
    for (const [launch, lane] of WEEK) {
      if (launch === 9) pools.push(...objectiveWork(5, ["peripheral"]));
      const items = [...pools];
      if (launch === 3) items.push(item("#500", { priority: 1 }));
      if (launch === 8) items.push(item("#600", { type: "bug", priority: 2 }));
      const base = input({
        snapshot: { readAt: `launch-${launch}`, items },
        capacity: { starts: items.length },
        week: {
          week: "2026-11-16",
          d0: opening.nextDebt,
          d0Reason: null,
          charges: [...charges],
        },
      });
      const weighted = charges.filter(
        (c) => c.lane !== "urgent" && c.lane !== "bug-high",
      ).length;
      const now = readyLanes(base);
      for (const l of now)
        if (!ready.has(l) && launch > 1) {
          startN[l] = weighted;
          revision++;
        }
      ready = now;
      const epochs: LaneEpochs = { revision, startN: { ...startN } };
      const ranking = rank({ ...base, epochs });
      // The plan lists the pickups in reverse key order, so only the ranking can put the owed one first.
      const plan = items
        .filter((i) => !i.isEpic)
        .map((i) => pickup(i.key))
        .reverse();
      const { actions, order } = enforcePickupOrder(
        plan,
        ranking,
        classesOf(items, base.records),
      );
      expect(actions).toHaveLength(plan.length);
      const first = order.starts[0];
      if (first === undefined)
        throw new Error(`launch ${launch} started nothing`);
      expect(`${launch} ${first.lane}`).toBe(`${launch} ${lane}`);
      expect(actions[0]?.target).toBe(first.target);
      taken.push(first.target);
      charges.push({
        claimId: `claim-${launch}`,
        lane: first.lane as WeekCharge["lane"],
        objective: first.objective,
        peripheralShare: 0.1,
        atMs: launch,
      });
      const at = pools.findIndex((i) => i.key === first.target);
      if (at >= 0) pools.splice(at, 1);
    }
    expect(new Set(taken).size).toBe(taken.length);
    const count = (l: string) => charges.filter((c) => c.lane === l).length;
    expect([
      count("core"),
      count("tactical"),
      count("peripheral"),
      count("bug-other"),
    ]).toEqual([7, 3, 2, 2]);
  });
});

describe("a batch under the enforced order", () => {
  const items = [...objectiveWork(2, ["core", "peripheral"])];
  const ranking = (w: Partial<Record<WeightedLane, number>>) => {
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
  const batch = (lead: string, keys: string[]): Action => ({
    ...pickup(lead),
    evidence: {
      batchItems: JSON.stringify(keys.map((key) => ({ key, person: "p" }))),
    },
    batchParts: keys.map((key) => pickup(key)),
  });

  it("leaves a paused-lane member out of the batch and withholds it", () => {
    const { ranking: out, classes } = ranking({ peripheral: 0 });
    const { actions, order } = enforcePickupOrder(
      [batch("#101", ["#101", "#301", "#102"])],
      out,
      classes,
    );
    expect(actions[0]?.evidence.batchItems).toBe(
      JSON.stringify([
        { key: "#101", person: "p" },
        { key: "#102", person: "p" },
      ]),
    );
    expect(order.withheld.map((w) => [w.target, w.lane])).toEqual([
      ["#301", "peripheral"],
    ]);
  });

  it("starts the lead alone when only it is left", () => {
    const { ranking: out, classes } = ranking({ peripheral: 0 });
    const { actions } = enforcePickupOrder(
      [batch("#101", ["#101", "#301"])],
      out,
      classes,
    );
    expect(actions[0]?.evidence.batchItems).toBeUndefined();
    expect(actions[0]?.target).toBe("#101");
  });

  it("promotes an active member when the batch lead's lane is paused", () => {
    const { ranking: out, classes } = ranking({ peripheral: 0 });
    const { actions, order } = enforcePickupOrder(
      [batch("#301", ["#301", "#101"])],
      out,
      classes,
    );
    expect(actions.map((a) => a.target)).toEqual(["#101"]);
    expect(actions[0]?.evidence.batchItems).toBeUndefined();
    expect(order.starts.map((s) => [s.target, s.lane])).toEqual([
      ["#101", "core"],
    ]);
    expect(order.withheld.map((w) => [w.target, w.lane])).toEqual([
      ["#301", "peripheral"],
    ]);
  });

  it("splits active members across lanes when a paused lead leaves a batch, and reports each withheld member's own classification", () => {
    const { ranking: out, classes } = ranking({ peripheral: 0 });
    const { actions, order } = enforcePickupOrder(
      [batch("#301", ["#301", "#101", "#102"])],
      out,
      {
        ...classes,
        "#101": { lane: "bug-high", objective: null, owners: {} },
        "#102": { lane: "unallocated", objective: null, owners: {} },
      },
      "hold",
      [item("#102")],
    );
    expect(actions.map((a) => a.target)).toEqual(["#101"]);
    expect(actions[0]?.evidence.batchItems).toBeUndefined();
    expect(order.withheld.map((w) => [w.target, w.lane])).toEqual([
      ["#301", "peripheral"],
      ["#102", "unallocated"],
    ]);
  });

  it("splits a pre-batched cross-lane action so one lane never pulls another ahead of intervening work", () => {
    const { ranking: out, classes } = ranking({});
    const { actions, order } = enforcePickupOrder(
      [batch("#101", ["#101", "#301"])],
      out,
      classes,
    );
    expect(actions.map((a) => a.target)).toEqual(["#101", "#301"]);
    expect(actions.every((a) => a.evidence.batchItems === undefined)).toBe(
      true,
    );
    expect(order.starts.map((s) => [s.target, s.lane])).toEqual([
      ["#101", "core"],
      ["#301", "peripheral"],
    ]);
  });

  it("keeps a split's extra pickup at its ranked slot, before the actions that follow the pickups", () => {
    const { ranking: out, classes } = ranking({});
    const notify: Action = {
      stage: "notify",
      target: "PR #9",
      record: "runtime",
      reason: "merged",
      evidence: {},
    };
    const { actions } = enforcePickupOrder(
      [batch("#101", ["#101", "#301"]), notify],
      out,
      classes,
    );
    expect(actions.map((a) => a.target)).toEqual(["#101", "#301", "PR #9"]);
  });

  it("keeps a promoted member's own evidence and reason", () => {
    const { ranking: out, classes } = ranking({ peripheral: 0 });
    const leadAction = pickup("#301");
    const memberAction: Action = {
      ...pickup("#101"),
      reason: "assigned to alex by writer, in Todo, with no running session",
      evidence: {
        title: "task #101",
        state: "Todo",
        assignee: "alex",
        assignedBy: "writer",
        servedPerson: "alex",
        blockingFor: "#900",
      },
    };
    const batched: Action = {
      ...leadAction,
      reason: "assigned; one work-batch pickup for #301, #101",
      evidence: {
        batchItems: JSON.stringify([
          { key: "#301", person: "p" },
          { key: "#101", person: "p" },
        ]),
      },
      batchParts: [leadAction, memberAction],
    };
    const { actions } = enforcePickupOrder([batched], out, classes);
    expect(actions.map((a) => a.target)).toEqual(["#101"]);
    expect(actions[0]?.evidence).toMatchObject({
      title: "task #101",
      state: "Todo",
      assignee: "alex",
      assignedBy: "writer",
      servedPerson: "alex",
      blockingFor: "#900",
    });
    expect(actions[0]?.reason).toContain("assigned to alex by writer");
    expect(actions[0]?.reason).toContain("#301");
  });

  it("withholds a batched target the member list omits when its own lane is paused", () => {
    const { ranking: out, classes } = ranking({ peripheral: 0 });
    const batched: Action = {
      ...pickup("#301"),
      evidence: {
        batchItems: JSON.stringify([{ key: "#101", person: "p" }]),
      },
    };
    const { actions, order } = enforcePickupOrder([batched], out, classes);
    // A batch without each member's own pickup cannot start one safely: the
    // target's own lane is still checked, and the batch is held.
    expect(actions).toEqual([]);
    expect(order.withheld.map((w) => [w.target, w.lane])).toEqual([
      ["#301", "peripheral"],
      ["#101", "core"],
    ]);
  });
});
