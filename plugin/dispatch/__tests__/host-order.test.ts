/**
 * The host-wide start order under `priorities.enforce`: every owned
 * repository's ranking in one order (`host-order.ts`), and the apply phase
 * starting the pickups in it across repositories (`apply-order.ts`).
 */
import { describe, expect, it } from "bun:test";
import type { Lane } from "../../shared/priorities/lanes.ts";
import {
  applyInTurns,
  cooperativeTurns,
  type HostStart,
  type PendingRepository,
  type StartTurn,
} from "../lib/apply-order.ts";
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

/** A repository whose background group launches its pickups in its own order through the host's turn, starting each while the host has a slot. */
function repository(
  repo: string,
  pickups: readonly string[],
  state: { startTurn?: StartTurn },
  launch: (name: string) => void,
): PendingRepository {
  return {
    repo,
    apply: async (group) => {
      if (group !== "background") return;
      for (const target of pickups) {
        await state.startTurn?.(repo, target);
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
    const state: { startTurn?: StartTurn } = {};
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
    expect(state.startTurn).toBeUndefined();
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
      const state: { startTurn?: StartTurn } = {};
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

  it("passes a start the host could not make on to the next in the order", async () => {
    const order: HostStart[] = [
      { repo: "/a", target: "#1" },
      { repo: "/b", target: "#2" },
      { repo: "/a", target: "#3" },
      { repo: "/b", target: "#4" },
    ];
    const turns = cooperativeTurns(order);
    const state = { startTurn: turns.turn };
    const seen: string[] = [];
    const record = (name: string) => seen.push(name);
    await turns.run(
      [
        repository("/b", ["#2", "#4"], state, record),
        repository("/a", ["#1", "#3"], state, record),
      ].map((r) => ({
        repo: r.repo as string,
        run: () => r.apply("background"),
      })),
    );
    expect(seen).toEqual(["/a:#1", "/b:#2", "/a:#3", "/b:#4"]);
  });

  it("never stalls on a repository launching against its own order", async () => {
    const order: HostStart[] = [
      { repo: "/a", target: "#1" },
      { repo: "/b", target: "#2" },
      { repo: "/a", target: "#3" },
    ];
    const turns = cooperativeTurns(order);
    const state = { startTurn: turns.turn };
    const seen: string[] = [];
    const record = (name: string) => seen.push(name);
    await turns.run(
      [
        repository("/a", ["#3", "#1"], state, record),
        repository("/b", ["#2"], state, record),
      ].map((r) => ({
        repo: r.repo as string,
        run: () => r.apply("background"),
      })),
    );
    expect(seen.sort()).toEqual(["/a:#1", "/a:#3", "/b:#2"]);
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
          await turns.turn("/a", "#1");
          return Promise.reject(new Error("boom"));
        },
      },
      {
        repo: "/b",
        run: async () => {
          await turns.turn("/b", "#2");
          seen.push("/b:#2");
        },
      },
    ]);
    await expect(result).rejects.toThrow("boom");
    expect(seen).toEqual(["/b:#2"]);
  });
});
