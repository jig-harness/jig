/**
 * The host-wide start order under `priorities.enforce`: every owned
 * repository's ranking in one order (`host-order.ts`), and the apply phase
 * starting the pickups in it across repositories (`apply-order.ts`).
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { item } from "../../shared/__tests__/priorities-fixtures.ts";
import { DEFAULT_WEIGHTS, type Lane } from "../../shared/priorities/lanes.ts";
import type { SnapshotItem } from "../../shared/priorities/snapshot.ts";
import {
  applyInTurns,
  cooperativeTurns,
  type HostStart,
  type HostTurn,
  inHostPlace,
  type PendingRepository,
} from "../lib/apply-order.ts";
import { closeStateDb } from "../lib/state.ts";
import {
  type PreparedPriorities,
  rankPriorities,
} from "../lib/tick-priorities.ts";
import { report } from "./line-fixtures.ts";
import { pickup } from "./priorities-pickup-fixtures.ts";
import {
  type HostRanking,
  hostStartOrder,
  hostTurns,
} from "../lib/host-order.ts";
import type { OrderedStart } from "../lib/priorities-order.ts";

const start = (target: string, lane: Lane | "unallocated"): OrderedStart => ({
  target,
  orderedBy: target,
  lane,
  objective: null,
  why: "test",
});

const walk = (
  weights: Partial<Record<string, number>> = {},
): HostRanking["walk"] => ({
  weights: {
    weights: {
      core: 50,
      tactical: 50,
      peripheral: 0,
      "bug-other": 0,
      ...weights,
    },
    source: "test",
    problems: [],
  },
  week: { week: "2026-11-30", d0: 0, d0Reason: null, charges: [] },
  epochs: { revision: 1, startN: {} },
});

const targets = (order: readonly HostStart[]) =>
  order.map((s) => `${s.repo}:${s.target}`);

/** A repository whose background group launches its pickups as `applyPickups` does: in their places in the host's order, each through the host's turn, starting each while the host has a slot. */
function repository(
  repo: string,
  pickups: readonly string[],
  state: { hostTurn?: HostTurn },
  launch: (name: string) => void,
): PendingRepository {
  return {
    repo,
    apply: async (group) => {
      if (group !== "background") return;
      const ordered = inHostPlace(
        state.hostTurn,
        repo,
        pickups.map((target) => ({ target })),
      );
      for (const { target } of ordered) {
        await state.hostTurn?.wait(repo, target);
        // A launch reads its item again before it starts: a real await.
        await Promise.resolve();
        launch(`${repo}:${target}`);
      }
    },
    finish: async () => undefined,
  };
}

function slots(count: number) {
  const started: string[] = [];
  const attempted: string[] = [];
  let left = count;
  return {
    started,
    attempted,
    launch: (name: string) => {
      attempted.push(name);
      if (left > 0) {
        left--;
        started.push(name);
      }
    },
  };
}

describe("the host's start order", () => {
  it("starts an Urgent pickup in the second repository before a weighted-lane pickup in the first, in the same tick", async () => {
    const ranking: HostRanking = {
      repos: [
        { repo: "/a", starts: [start("#1", "core")] },
        { repo: "/b", starts: [start("#9", "urgent")] },
      ],
      walk: walk(),
    };
    expect(targets(hostStartOrder(ranking, ["/a", "/b"]))).toEqual([
      "/b:#9",
      "/a:#1",
    ]);
    const state: { hostTurn?: HostTurn } = {};
    const host = slots(1);
    // Tick 0: the first repository leads the turn and would take the one slot.
    await applyInTurns(
      [
        repository("/a", ["#1"], state, host.launch),
        repository("/b", ["#9"], state, host.launch),
      ],
      0,
      hostTurns(ranking, state),
    );
    expect(host.started).toEqual(["/b:#9"]);
    expect(host.attempted).toEqual(["/b:#9", "/a:#1"]);
    expect(state.hostTurn).toBeUndefined();
  });

  it("counts a tentative weighted start in one repository toward the next repository's lane choice", () => {
    // Each repository's own ranking, alone, puts its core work first.
    const ranking: HostRanking = {
      repos: [
        { repo: "/a", starts: [start("#1", "core")] },
        {
          repo: "/b",
          starts: [start("#2", "core"), start("#3", "tactical")],
        },
      ],
      walk: walk(),
    };
    // The first repository's core start is counted: the tactical lane is owed the next one.
    expect(targets(hostStartOrder(ranking, ["/a", "/b"]))).toEqual([
      "/a:#1",
      "/b:#3",
      "/b:#2",
    ]);
  });

  it("starts the lane the walk owes when the host has fewer slots than pickups, whatever a repository's own order", async () => {
    const ranking: HostRanking = {
      repos: [
        {
          repo: "/a",
          starts: [start("#1", "core"), start("#2", "tactical")],
        },
        { repo: "/b", starts: [start("#3", "core"), start("#4", "core")] },
      ],
      walk: walk(),
    };
    expect(targets(hostStartOrder(ranking, ["/b", "/a"]))).toEqual([
      "/b:#3",
      "/a:#2",
      "/a:#1",
      "/b:#4",
    ]);
    const state: { hostTurn?: HostTurn } = {};
    const host = slots(2);
    // Tick 2 turns the order: the second repository leads.
    await applyInTurns(
      [
        repository("/a", ["#1", "#2"], state, host.launch),
        repository("/b", ["#3", "#4"], state, host.launch),
      ],
      2,
      hostTurns(ranking, state),
    );
    expect(host.started).toEqual(["/b:#3", "/a:#2"]);
  });

  it("counts each member of a batch as a tentative start", () => {
    const ranking: HostRanking = {
      repos: [
        {
          repo: "/a",
          starts: [start("#1", "core")],
          members: new Map([["#1", 3]]),
        },
        { repo: "/b", starts: [start("#2", "core"), start("#3", "tactical")] },
      ],
      walk: walk({ core: 80, tactical: 20 }),
    };
    // Alone, #1 would leave core owed the next start; its three members are not.
    expect(targets(hostStartOrder(ranking, ["/a", "/b"]))).toEqual([
      "/a:#1",
      "/b:#3",
      "/b:#2",
    ]);
  });

  it("charges each batch member to its own lane in the walk", () => {
    const ranking: HostRanking = {
      repos: [
        {
          repo: "/a",
          starts: [
            {
              ...start("#1", "core"),
              memberLanes: ["core", "tactical", "tactical"],
            },
          ],
          members: new Map([["#1", 3]]),
        },
        { repo: "/b", starts: [start("#2", "core"), start("#3", "tactical")] },
      ],
      walk: walk({ core: 50, tactical: 50 }),
    };
    // Two of #1's members charge tactical, so core is owed the next start.
    expect(targets(hostStartOrder(ranking, ["/a", "/b"]))).toEqual([
      "/a:#1",
      "/b:#2",
      "/b:#3",
    ]);
  });

  it("places unranked pickups after every repository's unallocated ones", () => {
    const ranking: HostRanking = {
      repos: [
        {
          repo: "/a",
          starts: [{ ...start("#1", "unallocated"), unranked: true }],
        },
        { repo: "/b", starts: [start("#2", "unallocated")] },
      ],
      walk: walk(),
    };
    expect(targets(hostStartOrder(ranking, ["/a", "/b"]))).toEqual([
      "/b:#2",
      "/a:#1",
    ]);
  });

  it("counts the week's charges and keeps each repository's order within a lane", () => {
    const ranking: HostRanking = {
      repos: [
        {
          repo: "/a",
          starts: [start("#1", "core"), start("#2", "core")],
        },
        { repo: "/b", starts: [start("#3", "tactical")] },
      ],
      walk: {
        ...walk(),
        week: {
          week: "2026-11-30",
          d0: 0,
          d0Reason: null,
          charges: [
            {
              claimId: "c0",
              lane: "tactical",
              objective: null,
              peripheralShare: 0,
              atMs: 0,
            },
          ],
        },
      },
    };
    // Tactical already took this week's start: core is owed the next two.
    expect(targets(hostStartOrder(ranking, ["/a", "/b"]))).toEqual([
      "/a:#1",
      "/a:#2",
      "/b:#3",
    ]);
  });

  it("places Urgent, then High bugs, then the weighted walk, then unallocated work, the repositories alternating in the turn order", () => {
    const ranking: HostRanking = {
      repos: [
        {
          repo: "/a",
          starts: [
            start("#1", "urgent"),
            start("#2", "bug-high"),
            start("#3", "unallocated"),
          ],
        },
        {
          repo: "/b",
          starts: [
            start("#4", "urgent"),
            start("#5", "core"),
            start("#6", "unallocated"),
          ],
        },
      ],
      walk: walk(),
    };
    expect(targets(hostStartOrder(ranking, ["/b", "/a"]))).toEqual([
      "/b:#4",
      "/a:#1",
      "/a:#2",
      "/b:#5",
      "/b:#6",
      "/a:#3",
    ]);
  });
});

describe("the apply phase under the host's turns", () => {
  it("with the setting off, keeps the repositories' turns", async () => {
    for (const tick of [0, 2]) {
      const state: { hostTurn?: HostTurn } = {};
      const host = slots(1);
      await applyInTurns(
        [
          repository("/a", ["#1"], state, host.launch),
          repository("/b", ["#9"], state, host.launch),
        ],
        tick,
        hostTurns(null, state),
      );
      // Tick 2 turns the repository order: the second repository leads.
      expect(host.attempted).toEqual(
        tick === 0 ? ["/a:#1", "/b:#9"] : ["/b:#9", "/a:#1"],
      );
      expect(host.started).toEqual([host.attempted[0] as string]);
    }
  });

  async function applyCooperatively(
    order: HostStart[],
    build: (
      state: { hostTurn?: HostTurn },
      record: (name: string) => void,
    ) => ReturnType<typeof repository>[],
  ): Promise<string[]> {
    const turns = cooperativeTurns(order);
    const state = { hostTurn: turns.turn };
    const seen: string[] = [];
    const record = (name: string) => seen.push(name);
    await turns.run(
      build(state, record).map((r) => ({
        repo: r.repo as string,
        run: () => r.apply("background"),
      })),
    );
    return seen;
  }

  it("passes a start the host could not make on to the next in the order", async () => {
    const seen = await applyCooperatively(
      [
        { repo: "/a", target: "#1" },
        { repo: "/b", target: "#2" },
        { repo: "/a", target: "#3" },
        { repo: "/b", target: "#4" },
      ],
      (state, record) => [
        repository("/b", ["#2", "#4"], state, record),
        repository("/a", ["#1", "#3"], state, record),
      ],
    );
    expect(seen).toEqual(["/a:#1", "/b:#2", "/a:#3", "/b:#4"]);
  });

  it("never stalls on a repository launching against its own order", async () => {
    const seen = await applyCooperatively(
      [
        { repo: "/a", target: "#1" },
        { repo: "/b", target: "#2" },
        { repo: "/a", target: "#3" },
      ],
      (state, record) => [
        repository("/a", ["#3", "#1"], state, record),
        repository("/b", ["#2"], state, record),
      ],
    );
    expect(seen.sort()).toEqual(["/a:#1", "/a:#3", "/b:#2"]);
  });

  it("does not treat a later request as passing over an earlier start of the same repository", async () => {
    const turns = cooperativeTurns([
      { repo: "/a", target: "#1" },
      { repo: "/b", target: "#2" },
      { repo: "/a", target: "#3" },
    ]);
    const seen: string[] = [];
    // /a asks for #3 before #1, so the later request really is sent first.
    await turns.run([
      {
        repo: "/a",
        run: async () => {
          await turns.turn.wait("/a", "#3");
          seen.push("/a:#3");
          await turns.turn.wait("/a", "#1");
          seen.push("/a:#1");
        },
      },
      {
        repo: "/b",
        run: async () => {
          await turns.turn.wait("/b", "#2");
          seen.push("/b:#2");
        },
      },
    ]);
    // The repository owing the earliest start goes first; #2 never overtakes #1.
    expect(seen.indexOf("/a:#1")).toBeLessThan(seen.indexOf("/b:#2"));
  });

  it("finishes every repository's group before it reports one that failed", async () => {
    const turns = cooperativeTurns([
      { repo: "/a", target: "#1" },
      { repo: "/b", target: "#2" },
    ]);
    const seen: string[] = [];
    const result = turns.run([
      {
        repo: "/a",
        run: async () => {
          await turns.turn.wait("/a", "#1");
          return Promise.reject(new Error("boom"));
        },
      },
      {
        repo: "/b",
        run: async () => {
          await turns.turn.wait("/b", "#2");
          seen.push("/b:#2");
        },
      },
    ]);
    await expect(result).rejects.toThrow("boom");
    expect(seen).toEqual(["/b:#2"]);
  });
});

describe("the tick's ranking hands the host its order", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      closeStateDb(dir);
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const NOW = Date.parse("2026-11-18T08:00:00Z");
  const prepared = (
    dir: string,
    path: string,
    items: SnapshotItem[],
  ): PreparedPriorities => ({
    report: report({
      path,
      slug: `o/${path.slice(1)}`,
      actions: items.map((i) => pickup(i.key)),
    }),
    slug: `o/${path.slice(1)}`,
    read: {
      record: null,
      source: "none",
      blocked: null,
      lastValid: null,
      complete: true,
    },
    trackerComplete: true,
    weights: {
      weights: { ...DEFAULT_WEIGHTS },
      source: "defaults",
      problems: [],
    },
    hostWeights: {
      weights: { ...DEFAULT_WEIGHTS },
      source: "defaults",
      problems: [],
    },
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
    objectiveBugs: false,
    snapshot: { readAt: "2026-11-18T08:00:00.000Z", items },
    records: [],
    allocationBlocked: null,
    stateRoot: dir,
  });
  const both = () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-host-order-"));
    dirs.push(dir);
    return [
      prepared(dir, "/a", [item("#1", { type: "bug" })]),
      prepared(dir, "/b", [item("#9", { priority: 1 })]),
    ];
  };

  it("on, orders the second repository's Urgent pickup before the first repository's weighted one", () => {
    const host = rankPriorities(both(), NOW, true, true);
    expect(host).not.toBeNull();
    expect(targets(hostStartOrder(host as HostRanking, ["/a", "/b"]))).toEqual([
      "/b:#9",
      "/a:#1",
    ]);
    expect(hostTurns(host, {})).toBeDefined();
  });

  it("off, hands the host no order, so the repositories keep their turns", () => {
    expect(rankPriorities(both(), NOW, true, false)).toBeNull();
    expect(hostTurns(null, {})).toBeUndefined();
  });
});
