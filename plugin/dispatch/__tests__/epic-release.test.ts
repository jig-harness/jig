/** An epic released for work makes its not-started children eligible, whatever their own start state. */
import { describe, expect, it } from "bun:test";
import type {
  PoolIssue,
  Tracker,
} from "../../skills/do-item/scripts/lib/tracker/port.ts";
import { renderExecutionPlan } from "../../skills/do-item/scripts/lib/execution-plan.ts";
import { freshServedPickup } from "../lib/sources/served.ts";
import { readPickups } from "../lib/sources/tracker.ts";
import { dispatchSection } from "../lib/section.ts";
import { PERSON_HOLD } from "../lib/queue-rank.ts";
import { world, type Spec } from "./served-blocker-fixtures.ts";
import { issue } from "./served-fixtures.ts";

const NAMES: Record<string, string> = {
  triage: "Triage",
  backlog: "Backlog",
  todo: "Todo",
  in_progress: "In Progress",
  blocked: "Blocked",
};
const TYPES = {
  Triage: "triage",
  Backlog: "backlog",
  Todo: "unstarted",
  "In Progress": "started",
  Blocked: "unstarted",
} as const;
type Named = keyof typeof TYPES;

const inState = (item: PoolIssue, name: Named): PoolIssue => ({
  ...item,
  state: { id: name, name, type: TYPES[name] },
});
const epic = (key: string, name: Named, assignee: string | null = "alex") =>
  inState(issue(key, ["epic"], assignee), name);
const child = (key: string, name: Named, labels: string[] = []) =>
  inState(issue(key, labels, null), name);

const policy = { claimFrom: ["todo"] as const };

/** A tracker world whose states carry the names a configured repository maps. */
function named(spec: Spec) {
  const w = world(spec);
  w.tracker.stateName = ((s: string) =>
    NAMES[s] ?? null) as Tracker["stateName"];
  return w;
}

const wantedKeys = async (spec: Spec) =>
  (await named(spec).read(policy)).wanted.map((i) => i.key).sort();

describe("an epic released for work", () => {
  it("makes its Backlog and Triage children wanted; an unreleased epic does not", async () => {
    const children = (e: string) => ({
      [e]: [child("#2", "Backlog"), child("#3", "Triage")],
    });
    expect(
      await wantedKeys({
        assigned: [epic("#1", "Todo")],
        children: children("#1"),
      }),
    ).toEqual(["#2", "#3"]);
    expect(
      await wantedKeys({
        assigned: [epic("#1", "Backlog")],
        children: children("#1"),
      }),
    ).toEqual([]);
  });

  it("keeps the Backlog siblings wanted once the epic is in progress", async () => {
    const root = epic("#1", "In Progress");
    const w = named({
      assigned: [root],
      children: {
        "#1": [
          inState(issue("#2", [], "alex"), "In Progress"),
          child("#3", "Backlog"),
        ],
      },
    });
    w.tracker.assignedIssues = async (_, states) =>
      states.includes("in_progress") ? [root] : [];
    const read = await w.read(policy);
    expect(read.wanted.map((i) => i.key)).toEqual(["#3"]);
    expect(read.wanted[0]?.ancestorEpic).toBe("#1");
  });

  it("does not release a blocked, started or held child", async () => {
    const read = await named({
      assigned: [epic("#1", "Todo")],
      children: {
        "#1": [
          child("#2", "Blocked"),
          child("#3", "In Progress"),
          child("#4", "Backlog", ["jig:hold"]),
          child("#5", "Backlog", ["hitl"]),
        ],
      },
    }).read(policy);
    expect(read.wanted).toEqual([]);
    const reasons = Object.fromEntries(
      read.unplaced.map((row) => [row.target, row.reason]),
    );
    expect(reasons["#2"]).toBeUndefined();
    expect(reasons["#3"]).toBeUndefined();
    expect(reasons["#4"]).toBe(PERSON_HOLD);
    expect(reasons["#5"]).toBe(PERSON_HOLD);
  });
});

describe("what a release does not reach", () => {
  it("stops at a blocked child epic", async () => {
    const w = named({
      assigned: [epic("#1", "Todo")],
      children: {
        "#1": [epic("#2", "Blocked", null)],
        "#2": [child("#3", "Backlog")],
      },
    });
    expect((await w.read(policy)).wanted).toEqual([]);
    expect(
      await freshServedPickup(w.tracker, "#3", "alex", "#1", policy),
    ).toContain("do_item.claim_from lets work start only from todo");
  });

  it("leaves a child in a side state that maps to no canonical state", async () => {
    const parked: PoolIssue = {
      ...issue("#2", [], null),
      state: { id: "n", name: "Needs spec", type: "backlog" },
    };
    expect(
      await wantedKeys({
        assigned: [epic("#1", "Todo")],
        children: { "#1": [parked] },
      }),
    ).toEqual([]);
  });

  it("stops at an intermediate epic in a side state that maps to no canonical state", async () => {
    const parked: PoolIssue = {
      ...epic("#2", "Backlog", null),
      state: { id: "n", name: "Needs spec", type: "backlog" },
    };
    const w = named({
      assigned: [epic("#1", "Todo")],
      children: { "#1": [parked], "#2": [child("#3", "Backlog")] },
    });
    expect((await w.read(policy)).wanted).toEqual([]);
  });
});

describe("a blocker pulled for a released child", () => {
  it("is wanted, and its launch recheck honours the child's release", async () => {
    const w = named({
      assigned: [epic("#1", "Todo")],
      children: { "#1": [child("#2", "Backlog")] },
      others: [child("#9", "Todo")],
      waits: { "#2": ["#9"] },
    });
    const read = await w.read(policy);
    expect(read.wanted.map((i) => i.key)).toEqual(["#9"]);
    expect(read.wanted[0]).toMatchObject({ blockingFor: "#2" });
    const fresh = await freshServedPickup(
      w.tracker,
      "#9",
      "alex",
      "#1",
      policy,
      "#2",
    );
    expect(fresh).toMatchObject({ identifier: "#9" });
  });
});

describe("an epic's release only adds eligibility", () => {
  it("only adds eligibility: a Todo child of a Backlog epic stays wanted", async () => {
    expect(
      await wantedKeys({
        assigned: [epic("#1", "Backlog")],
        children: { "#1": [child("#2", "Todo"), child("#3", "Backlog")] },
      }),
    ).toEqual(["#2"]);
  });

  it("releases a grandchild through a not-started child epic", async () => {
    const spec = (outer: Named): Spec => ({
      assigned: [epic("#1", outer)],
      children: {
        "#1": [epic("#2", "Backlog", null)],
        "#2": [child("#3", "Backlog")],
      },
    });
    const read = await named(spec("Todo")).read(policy);
    expect(read.wanted.map((i) => i.key)).toEqual(["#3"]);
    expect(read.wanted[0]?.ancestorEpic).toBe("#1");
    expect(await wantedKeys(spec("Backlog"))).toEqual([]);
  });
});

describe("a released epic's plan and factory epics", () => {
  it("keeps the execution plan's order and holds a child the plan does not list", async () => {
    const description =
      "## Execution Plan\n" +
      renderExecutionPlan({
        epic: "#1",
        intent: "deliver",
        steps: [
          { issue: "#2", band: 1, lane: "a", gate: "agent" },
          { issue: "#3", band: 2, lane: "a", gate: "agent" },
        ],
        edges: [
          {
            from: "#2",
            to: "#3",
            kind: "dependency",
            reason: "needs it",
            completion: "done",
          },
        ],
        gates: [],
      });
    const read = await named({
      assigned: [epic("#1", "Todo")],
      descriptions: { "#1": description },
      children: {
        "#1": [
          child("#2", "Backlog"),
          child("#3", "Backlog"),
          child("#4", "Backlog"),
        ],
      },
    }).read(policy);
    expect(read.wanted.map((i) => i.key)).toEqual(["#2"]);
    const reasons = Object.fromEntries(
      read.unplaced.map((row) => [row.target, row.reason]),
    );
    expect(reasons["#3"]).toContain("waiting on #2");
    expect(reasons["#4"]).toStartWith("not in #1's execution plan");
  });

  it("is applied to the factory identity's epics as to a served person's", async () => {
    const section = dispatchSection({ dispatch: { identity: "factory" } });
    if (!section.ok) throw new Error(section.failure.reason);
    const w = named({
      assigned: [epic("#1", "Todo", "factory")],
      children: { "#1": [child("#2", "Backlog"), child("#3", "Triage")] },
    });
    const read = await readPickups(() => w.tracker, section.value, undefined, {
      people: [],
      cache: w.cache,
      nowMs: 1,
      headroom: true,
      ...policy,
    });
    expect(read.wanted.map((i) => i.key)).toEqual(["#2", "#3"]);
    expect(read.wanted[0]).toMatchObject({ factoryAncestor: "#1" });
  });
});

describe("the launch recheck of a released child", () => {
  const spec = (state: Named): Spec => ({
    assigned: [epic("#1", state)],
    children: { "#1": [child("#2", "Backlog")] },
  });

  it("accepts a child its epic released", async () => {
    const w = named(spec("Todo"));
    const fresh = await freshServedPickup(
      w.tracker,
      "#2",
      "alex",
      "#1",
      policy,
    );
    expect(fresh).toMatchObject({ identifier: "#2" });
  });

  it("refuses with the claim_from reason a child whose epic is not released", async () => {
    const w = named(spec("Backlog"));
    expect(await freshServedPickup(w.tracker, "#2", "alex", "#1", policy)).toBe(
      "#2 is in Backlog (backlog); do_item.claim_from lets work start only from todo (Todo)",
    );
  });
});
