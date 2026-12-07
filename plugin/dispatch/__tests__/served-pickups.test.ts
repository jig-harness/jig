import { describe, expect, it } from "bun:test";
import type {
  PoolIssue,
  Tracker,
} from "../../skills/do-item/scripts/lib/tracker/port.ts";
import { freshServedPickup, readServedPickups } from "../lib/sources/served.ts";
import { parkedOnPerson } from "../lib/sources/served-epics.ts";
import { readPickups } from "../lib/sources/tracker.ts";
import type { DispatchSection } from "../lib/types.ts";
import { renderExecutionPlan } from "../../skills/do-item/scripts/lib/execution-plan.ts";
import { rankQueue } from "../lib/queue-rank.ts";
import type { PickupReads } from "../lib/pickup-reads.ts";
import { issue } from "./served-fixtures.ts";
import { TrackerRateLimited } from "../../shared/outbound/budget.ts";
import { facetBound } from "../lib/sources/tracker-facets.ts";
const people = [{ name: "Alex", forge: ["alex"], tracker: { github: "alex" } }];
function fake() {
  const store = new Map<string, unknown>();
  const cache: PickupReads = {
    get: <T>(k: string) => (store.get(k) as T) ?? null,
    set: (k, v) => {
      store.set(k, v);
    },
  };
  const roots = [issue("#1", ["epic"]), issue("#4", ["hitl"]), issue("#5")];
  const children: Record<string, PoolIssue[]> = {
    "#1": [issue("#2", ["epic"], null)],
    "#2": [issue("#3", [], null)],
  };
  const calls: string[] = [];
  const tracker = {
    adapter: "github",
    team: "example/repo",
    stateName: (s: string) => (s === "pr_open" ? null : s),
    assignUnassigned: async () => ({ assigned: true }),
    assignedIssues: async (_: string, s: string[]) =>
      s.includes("in_progress") ? [] : roots,
    assignedBy: async (k: string) => {
      calls.push(`assigner ${k}`);
      return { id: "writer", name: "writer", trusted: true };
    },
    openChildren: async (k: string) => children[k] ?? [],
    listRelations: async (k: string) => {
      calls.push(`relations ${k}`);
      return k === "#5" ? [{ type: "blocked_by", issue: "#9" }] : [];
    },
    poolIssue: async (k: string) =>
      [...roots, ...Object.values(children).flat()].find(
        (i) => i.identifier === k,
      ) ?? issue(k),
    getIssue: async (k: string) => ({ identifier: k, description: "" }),
  } as unknown as Tracker;
  return { tracker, cache, calls };
}
describe("served pickups", () => {
  it("only offers served leaves in claim_from, including inherited assignments", async () => {
    const f = fake();
    const backlog = { id: "b", name: "Backlog", type: "backlog" } as const;
    const triage = { id: "t", name: "Triage", type: "triage" } as const;
    const parent = { ...issue("#7", ["epic"]), state: backlog };
    const child = issue("#8", [], null);
    const roots = [
      { ...issue("#2"), state: triage },
      { ...issue("#3"), state: backlog },
      issue("#4"),
      parent,
    ];
    const stateNames = new Map([
      ["todo", "Todo"],
      ["backlog", "Backlog"],
      ["triage", "Triage"],
    ]);
    f.tracker.stateName = ((state: string) =>
      stateNames.get(state) ?? null) as Tracker["stateName"];
    f.tracker.assignedIssues = async (_, states) =>
      states.includes("in_progress") ? [] : roots;
    f.tracker.openChildren = async (key) => (key === "#7" ? [child] : []);
    f.tracker.poolIssue = async (key) =>
      [child, ...roots].find((item) => item.identifier === key) ?? null;
    const policy = { claimFrom: ["todo"] as const };
    const read = await readPickups(
      () => f.tracker,
      { identity: null } as DispatchSection,
      undefined,
      { people, cache: f.cache, nowMs: 1, headroom: true, ...policy },
    );
    expect(read.wanted.map((item) => item.key).sort()).toEqual(["#4", "#8"]);
    expect(read.wanted.find((item) => item.key === "#8")?.ancestorEpic).toBe(
      "#7",
    );
    expect(read.unplaced.map((item) => item.target)).not.toContain("#3");
    expect(
      await freshServedPickup(f.tracker, "#3", "alex", undefined, policy),
    ).toEqual(
      "#3 is in Backlog (backlog); do_item.claim_from lets work start only from todo (Todo)",
    );
  });

  it("keeps an eligible direct factory assignment outside claim_from", async () => {
    const f = fake();
    const backlog = { id: "b", name: "Backlog", type: "backlog" } as const;
    const direct = { ...issue("#6"), state: backlog };
    f.tracker.assignedIssues = async (_, states) =>
      states.includes("in_progress") ? [] : [direct];
    const read = await readPickups(
      () => f.tracker,
      { identity: "factory", states: ["backlog"] } as DispatchSection,
      undefined,
      {
        people,
        cache: f.cache,
        nowMs: 1,
        headroom: true,
        claimFrom: ["todo"],
      },
    );
    expect(read.wanted.map((item) => item.key)).toContain("#6");
  });

  it.each([
    { isEpic: true, hasOpenChildren: false },
    { isEpic: false, hasOpenChildren: false, hasChildren: true },
  ])("shows why an assigned epic cannot be picked up", async (facts) => {
    const f = fake();
    f.tracker.assignedIssues = async (_, states) =>
      states.includes("in_progress") ? [] : [{ ...issue("#7"), ...facts }];
    const read = await readServedPickups(f.tracker, people, {
      cache: f.cache,
      nowMs: 1,
      headroom: true,
    });
    expect(read.wanted).toEqual([]);
    expect(read.unplaced).toContainEqual(
      expect.objectContaining({
        target: "#7",
        reason: "epics are worked through their children",
      }),
    );
  });

  it("offers the ready child of an assigned parent without an epic marker", async () => {
    const f = fake();
    const parent = { ...issue("#7"), hasOpenChildren: true };
    const child = issue("#8", [], null);
    f.tracker.assignedIssues = async (_, states) =>
      states.includes("in_progress") ? [] : [parent];
    f.tracker.openChildren = async (key) => (key === "#7" ? [child] : []);
    f.tracker.poolIssue = async (key) => (key === "#8" ? child : parent);
    const read = await readServedPickups(f.tracker, people, {
      cache: f.cache,
      nowMs: 1,
      headroom: true,
    });
    expect(read.wanted.map((item) => item.key)).toEqual(["#8"]);
    expect(read.wanted[0]?.ancestorEpic).toBe("#7");
  });

  it("carries configured human labels and plan blocks through the public reader", async () => {
    const f = fake();
    const description =
      "## Execution Plan\n" +
      renderExecutionPlan({
        epic: "#1",
        intent: "deliver",
        steps: [{ issue: "#5", band: 1, lane: "one", gate: "human" }],
        edges: [],
        gates: [],
      }).replaceAll("execution-plan-v1", "custom-plan");
    f.tracker.assignedIssues = async (_, states) =>
      states.includes("in_progress")
        ? []
        : [issue("#4", ["person-check:legal"]), issue("#5")];
    f.tracker.getIssue = async (key: string) =>
      ({
        identifier: key,
        description: key === "#1" ? description : "",
        parent: key === "#5" ? { identifier: "#1" } : null,
      }) as Awaited<ReturnType<Tracker["getIssue"]>>;
    f.tracker.listRelations = async () => [];
    const read = await readPickups(
      () => f.tracker,
      { identity: null } as DispatchSection,
      undefined,
      {
        people,
        cache: f.cache,
        nowMs: 1,
        headroom: true,
        hitl: "person-check",
        executionPlanBlock: "custom-plan",
      },
    );
    expect(read.wanted).toEqual([]);
    for (const key of ["#4", "#5"])
      expect(read.unplaced).toContainEqual(
        expect.objectContaining({
          target: key,
          reason: "needs a person to start",
        }),
      );
  });
  it("keeps a served queue's failure class in the aggregate record", async () => {
    const f = fake();
    f.tracker.assignedIssues = async () => {
      throw Object.assign(new Error("tracker timed out"), {
        name: "TimeoutError",
      });
    };
    const read = await readPickups(
      () => f.tracker,
      { identity: null } as DispatchSection,
      undefined,
      { people, cache: f.cache, nowMs: 1, headroom: true },
    );
    expect(read.read.ok).toBe(false);
    expect(read.read.failure).toMatchObject({ class: "unreachable" });
    expect(read.claimed).toBeNull();
  });
  it("does not start a served queue after the tick deadline", async () => {
    const f = fake();
    let calls = 0;
    f.tracker.assignedIssues = async () => {
      calls += 1;
      return [];
    };
    const read = await readPickups(
      () => f.tracker,
      { identity: null } as DispatchSection,
      undefined,
      {
        people,
        cache: f.cache,
        nowMs: 1,
        headroom: true,
        bound: facetBound(Date.now() - 1),
      },
    );
    expect(calls).toBe(0);
    expect(read.read.ok).toBe(false);
    expect(read.claimed).toBeNull();
  });
  it("stops an in-flight served queue at the tick deadline", async () => {
    const f = fake();
    const calls: Array<{ signal?: AbortSignal; deadline?: number }> = [];
    f.tracker.assignedIssues = async (_identity, _states, options) => {
      calls.push(options ?? {});
      return await new Promise<never>(() => undefined);
    };
    const bound = facetBound(Date.now() + 50);
    const read = await readPickups(
      () => f.tracker,
      { identity: null } as DispatchSection,
      undefined,
      {
        people,
        cache: f.cache,
        nowMs: 1,
        headroom: true,
        bound,
      },
    );
    expect(calls).toEqual([{ signal: bound.signal, deadline: bound.deadline }]);
    expect(read.read.ok).toBe(false);
    expect(read.claimed).toBeNull();
  });
  it("keeps the class of a child read that failed after the queue read, and the claims the queue read", async () => {
    const f = fake();
    const poolIssue = f.tracker.poolIssue.bind(f.tracker);
    f.tracker.poolIssue = async (k: string) => {
      if (k === "#2")
        throw Object.assign(new Error("tracker timed out"), {
          name: "TimeoutError",
        });
      return poolIssue(k);
    };
    const read = await readPickups(
      () => f.tracker,
      { identity: null } as DispatchSection,
      undefined,
      { people, cache: f.cache, nowMs: 1, headroom: true },
    );
    expect(read.read.ok).toBe(false);
    expect(read.read.failure).toMatchObject({ class: "unreachable" });
    expect(read.claimed).toEqual([]);
    expect(read.partial).toBe(true);
  });
  const readWithChildRead = async (
    child: (poolIssue: (k: string) => Promise<unknown>, k: string) => unknown,
  ) => {
    const f = fake();
    const poolIssue = f.tracker.poolIssue.bind(f.tracker);
    f.tracker.poolIssue = (async (k: string) =>
      child(poolIssue, k)) as typeof f.tracker.poolIssue;
    return readPickups(
      () => f.tracker,
      { identity: null } as DispatchSection,
      undefined,
      { people, cache: f.cache, nowMs: 1, headroom: true },
    );
  };
  it("fails the record for a child read that threw an error of no class", async () => {
    const read = await readWithChildRead(async (poolIssue, k) => {
      if (k === "#2") throw new TypeError("a defect in the read");
      return poolIssue(k);
    });
    expect(read.read.ok).toBe(false);
    expect(read.claimed).toEqual([]);
    expect(read.partial).toBe(true);
  });
  it("fails the record for a child read that threw an error with no value", async () => {
    const read = await readWithChildRead(async (poolIssue, k) => {
      if (k === "#2") return Promise.reject(undefined);
      return poolIssue(k);
    });
    expect(read.read.ok).toBe(false);
    expect(read.claimed).toEqual([]);
    expect(read.partial).toBe(true);
  });
  it("keeps the record ok for an item no read threw for, and the claims known but the pickups partial", async () => {
    const read = await readWithChildRead(async (poolIssue, k) =>
      k === "#2"
        ? { ...issue("#2", ["epic"], null), truncated: ["labels"] }
        : poolIssue(k),
    );
    expect(read.read.ok).toBe(true);
    expect(read.read.failure).toBeUndefined();
    expect(read.unplaced).toContainEqual(
      expect.objectContaining({
        target: "#2",
        reason: "the child cannot be read completely",
      }),
    );
    expect(read.claimed).toEqual([]);
    expect(read.partial).toBe(true);
  });
  it("carries a tracker namespace through the public reader", async () => {
    const f = fake();
    const read = await readPickups(
      () => f.tracker,
      { identity: null } as DispatchSection,
      undefined,
      {
        people,
        cache: f.cache,
        nowMs: 1,
        headroom: true,
        repoScope: { own: "web", others: ["api"] },
        unlabeled: "hold",
        trackerNamespace: "linear:eng",
      },
    );
    expect(read.unplaced).toContainEqual(
      expect.objectContaining({
        cause: "needs-repository-label",
        source: "linear:eng",
      }),
    );
  });
  it("keeps a directly assigned child behind its parent's human gate", async () => {
    const f = fake();
    const description =
      "## Execution Plan\n" +
      renderExecutionPlan({
        epic: "#1",
        intent: "deliver",
        steps: [{ issue: "#5", band: 1, lane: "one", gate: "human" }],
        edges: [],
        gates: [],
      });
    f.tracker.getIssue = async (key: string) =>
      ({
        identifier: key,
        description: key === "#1" ? description : "",
        parent: key === "#5" ? { identifier: "#1" } : null,
      }) as Awaited<ReturnType<Tracker["getIssue"]>>;
    f.tracker.listRelations = async () => [];
    const read = await readServedPickups(f.tracker, people, {
      cache: f.cache,
      nowMs: 1,
      headroom: true,
    });
    expect(read.wanted.some((i) => i.key === "#5")).toBe(false);
    expect(read.unplaced).toContainEqual(
      expect.objectContaining({
        target: "#5",
        reason: "needs a person to start",
      }),
    );
  });
  it("holds an epic whose full description cannot be read", async () => {
    const f = fake();
    f.tracker.getIssue = async () => null;
    const read = await readServedPickups(f.tracker, people, {
      cache: f.cache,
      nowMs: 1,
      headroom: true,
    });
    expect(read.wanted.some((i) => i.key === "#3")).toBe(false);
    expect(read.unplaced).toContainEqual(
      expect.objectContaining({
        target: "#1",
        reason: "the epic description cannot be read",
      }),
    );
    expect(read.incomplete).toBe(true);
  });
  it("walks nested epic children and reports blocked and human work", async () => {
    const f = fake();
    const read = await readServedPickups(f.tracker, people, {
      cache: f.cache,
      nowMs: 1,
      headroom: true,
    });
    expect(read.wanted.map((i) => i.key)).toContain("#3");
    expect(read.wanted.find((i) => i.key === "#3")?.ancestorEpic).toBe("#1");
    expect(read.unplaced).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          target: "#4",
          reason: "needs a person to start",
        }),
        expect.objectContaining({
          target: "#5",
          reason: "waiting on #9 (assigned to alex)",
        }),
      ]),
    );
  });
  it.each(["#1", "#2", "#3"])(
    "does not start the epic leaf when %s is held locally",
    async (key) => {
      const f = fake();
      const read = await readServedPickups(f.tracker, people, {
        cache: f.cache,
        nowMs: 1,
        headroom: true,
        personHold: (item) => (item === key ? "held by a person" : null),
      });
      expect(read.wanted.map((i) => i.key)).not.toContain("#3");
    },
  );
  it("keeps a held child's slot once it is started, and frees it before", () => {
    const tracker = { stateName: (s: string) => s } as Pick<
      Tracker,
      "stateName"
    >;
    const policy = { personHold: () => "held by a person" };
    const waiting = issue("#3", [], null);
    const running = {
      ...waiting,
      state: { id: "s", name: "in_progress", type: "started" },
    };
    expect(parkedOnPerson(waiting, tracker, policy)).toBe(true);
    expect(parkedOnPerson(running, tracker, policy)).toBe(false);
  });
  it("keeps a held epic's running descendants visible and a label hold parked beside a local one", () => {
    const tracker = { stateName: (s: string) => s } as Pick<
      Tracker,
      "stateName"
    >;
    const policy = { personHold: () => "held by a person" };
    const nested = {
      ...issue("#3", [], null),
      isEpic: true,
      hasOpenChildren: true,
    };
    expect(parkedOnPerson(nested, tracker, policy)).toBe(false);
    expect(parkedOnPerson(nested, tracker, policy, true)).toBe(true);
    const both = { ...issue("#4", ["hitl"], null), isEpic: false };
    const running = {
      ...both,
      state: { id: "s", name: "in_progress", type: "started" },
    };
    expect(parkedOnPerson(running, tracker, policy)).toBe(true);
  });
  it("keeps the title and link the listing returned on an item it cannot place and on a claimed item", async () => {
    const f = fake();
    const held = {
      ...issue("#4", ["hitl"]),
      title: "Sign off the copy",
      url: "https://forge.example/example/repo/issues/4",
    };
    const claimed = {
      ...issue("#8"),
      title: "Ship the export",
      url: "https://forge.example/example/repo/issues/8",
    };
    f.tracker.assignedIssues = async (_: string, s: readonly string[]) =>
      s.includes("in_progress") ? [claimed] : [held];
    const read = await readServedPickups(f.tracker, people, {
      cache: f.cache,
      nowMs: 1,
      headroom: true,
    });
    expect(read.unplaced).toContainEqual({
      target: "#4",
      title: "Sign off the copy",
      url: "https://forge.example/example/repo/issues/4",
      record: "tracker",
      reason: "needs a person to start",
    });
    expect(read.claimed).toContainEqual(
      expect.objectContaining({
        key: "#8",
        url: "https://forge.example/example/repo/issues/8",
      }),
    );
  });
  it("walks the ready children of a blocked epic without offering the epic", async () => {
    const f = fake();
    const epic = {
      ...issue("#1", ["epic"]),
      hasOpenChildren: true,
      state: { id: "b", name: "Blocked", type: "started" },
    };
    f.tracker.stateName = ((s: string) =>
      s === "blocked"
        ? "Blocked"
        : s === "pr_open"
          ? null
          : s) as Tracker["stateName"];
    f.tracker.assignedIssues = async (_: string, s: readonly string[]) =>
      s.includes("blocked") ? [epic] : [];
    const read = await readServedPickups(f.tracker, people, {
      cache: f.cache,
      nowMs: 1,
      headroom: true,
    });
    expect(read.wanted.map((w) => w.key)).toEqual(["#3"]);
  });
  it("asks the one-request queue read for the blocked state and walks a blocked epic's children", async () => {
    const f = fake();
    const epic = {
      ...issue("#1", ["epic"]),
      hasOpenChildren: true,
      state: { id: "b", name: "Blocked", type: "started" },
    };
    f.tracker.stateName = ((s: string) =>
      s === "blocked"
        ? "Blocked"
        : s === "pr_open"
          ? null
          : s) as Tracker["stateName"];
    const asked: string[][] = [];
    f.tracker.queueIssues = async (_: string, s: readonly string[]) => {
      asked.push([...s]);
      return [{ ...epic, relations: [], parent: null }];
    };
    const read = await readServedPickups(f.tracker, people, {
      cache: f.cache,
      nowMs: 1,
      headroom: true,
    });
    expect(asked[0]).toContain("blocked");
    expect(read.wanted.map((w) => w.key)).toEqual(["#3"]);
  });
  it("reports no claims when a served queue fails to read for another reason than the rate limit", async () => {
    const f = fake();
    f.tracker.assignedIssues = async () => {
      throw new Error("queue timed out");
    };
    const read = await readServedPickups(f.tracker, people, {
      cache: f.cache,
      nowMs: 1,
      headroom: true,
    });
    expect(read.incomplete).toBe(true);
  });
  it("does not share a view or cached reads between tracker instances with the same team", async () => {
    const f = fake();
    const other = fake();
    const options = {
      epic: "epic",
      nowMs: 1,
      headroom: true,
      views: new Map(),
    };
    const shared = { cache: f.cache, ...options };
    (f.tracker as { instance?: string }).instance = "https://a.example";
    (other.tracker as { instance?: string }).instance = "https://b.example";
    other.tracker.assignedBy = async () => ({
      id: "reader",
      name: "reader",
      trusted: false,
    });
    const first = await readServedPickups(f.tracker, people, shared);
    const second = await readServedPickups(other.tracker, people, shared);
    expect(first.wanted.map((w) => w.key)).toContain("#3");
    expect(second.wanted).toEqual([]);
    expect(second.unplaced).toContainEqual(
      expect.objectContaining({
        target: "#1",
        reason: expect.stringContaining("not made by a repository writer"),
      }),
    );
  });
  it("marks the reading incomplete when a node's metadata cannot be read", async () => {
    const f = fake();
    f.tracker.openChildren = async () => {
      throw new Error("children timed out");
    };
    const read = await readServedPickups(f.tracker, people, {
      cache: f.cache,
      nowMs: 1,
      headroom: true,
    });
    expect(read.unplaced).toContainEqual(
      expect.objectContaining({
        target: "#1",
        reason: expect.stringContaining("could not be read"),
      }),
    );
    expect(read.incomplete).toBe(true);
  });
  it("records a truncated child read beside a rate-limited sibling before the limit ends the walk", async () => {
    const f = fake();
    const reset = 30 * 60_000;
    const children = [issue("#2", ["epic"], null), issue("#6", [], null)];
    f.tracker.openChildren = async (k: string) => (k === "#1" ? children : []);
    const pool = f.tracker.poolIssue.bind(f.tracker);
    f.tracker.poolIssue = async (k: string) => {
      if (k === "#6") throw new TrackerRateLimited("github", reset, "limited");
      if (k === "#2")
        return { ...issue("#2", ["epic"], null), truncated: ["labels"] };
      return pool(k);
    };
    const read = await readServedPickups(f.tracker, people, {
      cache: f.cache,
      nowMs: 1,
      headroom: true,
    });
    expect(read.incomplete).toBe(true);
    expect(read.unplaced).toContainEqual(
      expect.objectContaining({
        target: "#2",
        reason: expect.stringContaining("cannot be read completely"),
      }),
    );
  });
  it("keeps metadata at the same updatedAt", async () => {
    const f = fake();
    await readServedPickups(f.tracker, people, {
      cache: f.cache,
      nowMs: 1,
      headroom: true,
    });
    f.calls.length = 0;
    await readServedPickups(f.tracker, people, {
      cache: f.cache,
      nowMs: 2,
      headroom: true,
    });
    expect(f.calls).toEqual([]);
  });
  it("orders urgent and unblocking work before smaller newer work", () => {
    const a = { issue: issue("#1"), blockers: [], unblocks: 0 };
    const b = {
      issue: { ...issue("#2"), priority: 1 },
      blockers: [],
      unblocks: 0,
    };
    expect(rankQueue([a, b]).map((i) => i.issue.identifier)).toEqual([
      "#2",
      "#1",
    ]);
  });
});
