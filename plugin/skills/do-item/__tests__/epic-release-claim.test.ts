/** A served or factory claim accepts a not-started child its epic released, and keeps today's claim_from refusal otherwise. */
import { describe, expect, test } from "bun:test";
import {
  claimFactoryIssue,
  claimServedIssue,
} from "../../../shared/pickup/served-claim.ts";
import type { Tracker, TrackerUser } from "../../../shared/tracker/port.ts";

const person: TrackerUser = { id: "person", name: "dana" };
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
  "Needs spec": "backlog",
} as const;
type Named = keyof typeof TYPES;
const S = (name: Named) => ({ name, type: TYPES[name] });

/**
 * `#1` is the claimed child, under the epics `parents` names; the last of
 * them is the epic assigned to the person, the ancestor of the claim.
 */
function fake(states: Record<string, Named>, parents: Record<string, string>) {
  const live = Object.fromEntries(
    Object.entries(states).map(([key, name]) => [key, S(name)]),
  );
  const holders = new Map<string, TrackerUser[]>();
  const writes: string[] = [];
  const epic = (key: string) => key !== "#1";
  const tracker = {
    adapter: "github",
    user: async () => person,
    viewer: async () => person,
    listRelations: async () => [],
    stateName: (s: string) => NAMES[s] ?? null,
    getIssue: async (key: string) => ({
      identifier: key,
      parent: parents[key] ? { identifier: parents[key] } : null,
      labels: epic(key) ? ["epic"] : [],
      isEpic: epic(key),
      description: "",
      nativeType: null,
      updatedAt: "2026-12-09T00:00:00.000Z",
      state: live[key],
    }),
    poolIssue: async (key: string) => ({
      identifier: key,
      labels: epic(key) ? ["epic"] : [],
      isEpic: epic(key),
      hasOpenChildren: epic(key),
      truncated: [],
      nativeType: null,
      state: live[key],
    }),
    assignees: async (key: string) =>
      holders.get(key) ??
      (Object.values(parents).includes(key) && !(key in parents)
        ? [person]
        : []),
    assignedBy: async () => ({ id: "writer", name: "writer", trusted: true }),
    assignUnassigned: async (key: string, user: TrackerUser) => {
      writes.push("assign");
      holders.set(key, [user]);
      return { assigned: true };
    },
    transition: async (key: string) => {
      writes.push("start");
      live[key] = S("In Progress");
    },
  } as unknown as Tracker;
  return { tracker, writes };
}

const options = {
  person: "dana",
  ancestor: "#3",
  claimFrom: ["todo"],
} as const;
const under = (epic: Named, child: Named = "Backlog") =>
  fake({ "#1": child, "#3": epic }, { "#1": "#3" });

describe("a served claim of a child its epic released", () => {
  test.each(["Todo", "In Progress"] as const)(
    "is claimed under an epic in %s",
    async (state) => {
      const w = under(state);
      expect(await claimServedIssue(w.tracker, "#1", options)).toMatchObject({
        outcome: "claimed",
        issue: "#1",
      });
      expect(w.writes).toEqual(["assign", "start"]);
    },
  );

  test("is refused with today's claim_from reason under an epic still in Backlog", async () => {
    const w = under("Backlog");
    expect(await claimServedIssue(w.tracker, "#1", options)).toMatchObject({
      outcome: "refused",
      why: "state",
      reason:
        "#1 is in Backlog (backlog); do_item.claim_from lets work start only from todo (Todo)",
    });
    expect(w.writes).toEqual([]);
  });

  test("is released through a not-started child epic", async () => {
    const w = fake(
      { "#1": "Triage", "#2": "Backlog", "#3": "Todo" },
      { "#1": "#2", "#2": "#3" },
    );
    expect(await claimServedIssue(w.tracker, "#1", options)).toMatchObject({
      outcome: "claimed",
    });
  });

  test("does not release a blocked child: it keeps today's claim_from refusal", async () => {
    const w = under("Todo", "Blocked");
    expect(await claimServedIssue(w.tracker, "#1", options)).toMatchObject({
      outcome: "refused",
      why: "state",
      reason: expect.stringContaining("#1 is in Blocked (blocked)"),
    });
    expect(w.writes).toEqual([]);
  });

  test("is refused through an intermediate epic in a side state that maps to no canonical state", async () => {
    const w = fake(
      { "#1": "Triage", "#2": "Needs spec", "#3": "Todo" },
      { "#1": "#2", "#2": "#3" },
    );
    expect(await claimServedIssue(w.tracker, "#1", options)).toMatchObject({
      outcome: "refused",
      why: "state",
      reason: expect.stringContaining(
        "do_item.claim_from lets work start only from todo",
      ),
    });
    expect(w.writes).toEqual([]);
  });

  test("is refused, not merely caught by the authority walk, when the ancestry is cyclic", async () => {
    const w = fake(
      { "#1": "Triage", "#2": "Todo", "#3": "Backlog" },
      { "#1": "#2", "#2": "#2" },
    );
    expect(await claimServedIssue(w.tracker, "#1", options)).toMatchObject({
      outcome: "refused",
      why: "state",
    });
    expect(w.writes).toEqual([]);
  });

  test("is refused when the live ancestry never reaches the claim's ancestor", async () => {
    const w = fake(
      { "#1": "Triage", "#9": "Todo", "#3": "Todo" },
      { "#1": "#9" },
    );
    expect(await claimServedIssue(w.tracker, "#1", options)).toMatchObject({
      outcome: "refused",
      why: "state",
    });
    expect(w.writes).toEqual([]);
  });

  test("refuses before any write when the epic leaves its start state during the claim", async () => {
    const w = under("Todo");
    const read = w.tracker.poolIssue.bind(w.tracker);
    let epicReads = 0;
    w.tracker.poolIssue = async (key) => {
      const item = await read(key);
      if (key !== "#3" || item === null) return item;
      epicReads += 1;
      return epicReads > 1
        ? { ...item, state: { id: "b", name: "Backlog", type: "backlog" } }
        : item;
    };
    expect(await claimServedIssue(w.tracker, "#1", options)).toMatchObject({
      outcome: "refused",
      why: "state",
    });
    expect(w.writes).toEqual([]);
  });

  test("stands down after its assignment when the epic leaves its start state before the start write", async () => {
    const w = under("Todo");
    const read = w.tracker.poolIssue.bind(w.tracker);
    w.tracker.poolIssue = async (key) => {
      const item = await read(key);
      if (key !== "#3" || item === null) return item;
      return w.writes.includes("assign")
        ? { ...item, state: { id: "b", name: "Backlog", type: "backlog" } }
        : item;
    };
    expect(await claimServedIssue(w.tracker, "#1", options)).toMatchObject({
      outcome: "stood_down",
      issue: "#1",
      reason: expect.stringContaining(
        "#1 changed before it could be started: #1 is in Backlog",
      ),
    });
    expect(w.writes).toEqual(["assign"]);
  });

  test("applies to the factory identity's inherited claim", async () => {
    const released = under("Todo");
    expect(
      await claimFactoryIssue(released.tracker, "#1", {
        ...options,
        claimFrom: ["todo"],
      }),
    ).toMatchObject({ outcome: "claimed" });
    const held = under("Backlog");
    expect(
      await claimFactoryIssue(held.tracker, "#1", {
        ...options,
        claimFrom: ["todo"],
      }),
    ).toMatchObject({ outcome: "refused", why: "state" });
  });
});
