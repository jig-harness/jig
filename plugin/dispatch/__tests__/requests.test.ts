/** The state and assignment guards a dispatcher request uses through the common operation. */
import { describe, expect, it } from "bun:test";
import {
  type StartTracker,
  startForLine,
} from "../../skills/do-item/scripts/lib/tracker/start-for-line.ts";
import type {
  PoolIssue,
  TrackerUser,
} from "../../skills/do-item/scripts/lib/tracker/port.ts";

const BOT: TrackerUser = { id: "U_bot", name: "factory-bot" };
const DANA: TrackerUser = { id: "U_dana", name: "dana" };

/** A tracker holding one item, with an ordered record of writes. */
function tracker(
  opts: {
    holders?: TrackerUser[];
    failMove?: boolean;
    race?: boolean;
    state?: { name: string; type?: string };
    unreadable?: boolean;
    failAssign?: boolean;
  } = {},
) {
  const calls: string[] = [];
  let holders = opts.holders ?? [];
  let state = {
    name: opts.state?.name ?? "Backlog",
    type: opts.state?.type ?? "unstarted",
  };
  const t: StartTracker = {
    user: async () => BOT,
    assignees: async () => holders,
    stateName: ((canonical: string) =>
      canonical === "todo" ? "Todo" : null) as StartTracker["stateName"],
    assignUnassigned: async (_key, user) => {
      calls.push("assign");
      if (opts.failAssign) throw new Error("the tracker is down");
      if (opts.race) return { assigned: false, reason: "race" };
      holders = [user];
      return { assigned: true };
    },
    assignedBy: async () => ({ name: "lead", id: "U_lead", trusted: true }),
    poolIssue: async () =>
      opts.unreadable
        ? null
        : ({
            assignee: holders[0] ?? null,
            state,
          } as PoolIssue),
    transition: async () => {
      calls.push("transition");
      if (opts.failMove) throw new Error("the tracker is down");
      state = { name: "Todo", type: "unstarted" };
    },
  };
  return {
    calls,
    start: (expectedMove?: "todo" | null) =>
      startForLine(t, "#14", BOT.name, {
        states: ["todo"],
        wait: true,
        ...(expectedMove === undefined ? {} : { expectedMove }),
      }),
  };
}

describe("starting a pickup assignment", () => {
  it("moves the item into a dispatch state before publishing the assignment", async () => {
    const { start, calls } = tracker();
    expect(await start("todo")).toMatchObject({
      outcome: "started",
      assigned: true,
      assignedBy: "lead",
      moved: true,
      state: "Todo",
    });
    expect(calls).toEqual(["transition", "assign"]);
  });

  it("never tries the assignment when the move fails", async () => {
    const { start, calls } = tracker({ failMove: true });
    expect(await start("todo")).toMatchObject({
      outcome: "failed",
      assigned: false,
      moved: false,
      state: "Backlog",
    });
    expect(calls).toEqual(["transition"]);
  });

  it("refuses an item another person holds before either write", async () => {
    for (const [name, move] of [
      ["Todo", null],
      ["Backlog", "todo"],
    ] as const) {
      const { start, calls } = tracker({ holders: [DANA], state: { name } });
      expect(await start(move)).toMatchObject({
        outcome: "refused",
        reason: "it is assigned to dana",
      });
      expect(calls).toEqual([]);
    }
  });

  it("refuses started and closed items without writing", async () => {
    for (const type of ["started", "completed", "canceled", "duplicate"]) {
      const { start, calls } = tracker({ state: { name: "Final", type } });
      expect(await start()).toMatchObject({ outcome: "refused" });
      expect(calls).toEqual([]);
    }
  });

  it("reports a possible write when the adapter cannot verify an assignment", async () => {
    const { start, calls } = tracker({ race: true, state: { name: "Todo" } });
    expect(await start(null)).toMatchObject({
      outcome: "refused",
      assigned: false,
      moved: false,
      sent: true,
    });
    expect(calls).toEqual(["assign"]);
  });

  it("refuses when an item's state changed the previewed move", async () => {
    const { start, calls } = tracker();
    expect(await start(null)).toMatchObject({ outcome: "refused" });
    expect(calls).toEqual([]);
  });

  it("fails closed when the item does not read", async () => {
    const { start, calls } = tracker({ unreadable: true });
    expect(await start()).toMatchObject({ outcome: "refused" });
    expect(calls).toEqual([]);
  });

  it("reports a completed move even when the assignment fails", async () => {
    const { start, calls } = tracker({ failAssign: true });
    expect(await start("todo")).toMatchObject({
      outcome: "failed",
      assigned: false,
      moved: true,
      state: "Todo",
    });
    expect(calls).toEqual(["transition", "assign"]);
  });
});
