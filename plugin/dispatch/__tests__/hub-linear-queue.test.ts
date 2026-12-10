/**
 * dispatch: an enrolled host's Linear queue read through the hub's copy
 * (`lib/hub-tracker.ts`). Over one fake Linear workspace, the pickups the
 * served walk plans are the same whether the queue is read on Linear or
 * from a hub whose application sees the same teams; a hub that stops, sees
 * other teams, or answers a queue that is not whole and current is read
 * around, on Linear, with the reason logged.
 */
import { OutboundError } from "../../shared/outbound/failure.ts";
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { log } from "../../shared/log.ts";
import { currentMs } from "../../shared/time.ts";
import { parseTrackerConfig } from "../../skills/do-item/scripts/lib/tracker/config.ts";
import { linearTracker } from "../../skills/do-item/scripts/lib/tracker/linear.ts";
import type { Tracker } from "../../skills/do-item/scripts/lib/tracker/port.ts";
import { READ_OVERSIZED } from "../../hub/core/host-read-size.ts";
import { directTrackerOf } from "../lib/hub-github-tracker.ts";
import type { HubHeld, HubReadSlot, HubReadTarget } from "../lib/hub-tick.ts";
import {
  linearHub,
  scopeTeams,
  serveLinearQueues,
} from "../lib/hub-tracker.ts";
import type { TickContext } from "../lib/tick-context.ts";
import type { OpenedRepo } from "../lib/tick-observe.ts";
import type { PickupReads } from "../lib/pickup-reads.ts";
import { readPickups } from "../lib/sources/tracker.ts";
import type { DispatchSection } from "../lib/types.ts";
import { FakeLinear } from "./served-linear-fake.ts";

const person = "person@example.invalid";
const people = [{ name: "Person", forge: [], tracker: { linear: person } }];
const QUEUE_READS = ["TrackerNativeQueue", "TrackerQueue", "TrackerChanges"];

function memory(): PickupReads {
  const saved = new Map<string, unknown>();
  return {
    get: <T>(key: string) => (saved.get(key) as T | undefined) ?? null,
    set: (key, value) => {
      saved.set(key, structuredClone(value));
    },
  };
}

/** An epic with a child assigned and one not, an item its unassigned blocker holds, work in progress, and another person's item. */
function workspace(): FakeLinear {
  const fake = new FakeLinear();
  fake.add({ identifier: "ENG-1", assignee: person, labels: ["epic"] });
  fake.add({ identifier: "ENG-2", parent: "ENG-1", assignee: person });
  fake.add({ identifier: "ENG-3", parent: "ENG-1" });
  fake.add({ identifier: "ENG-4", assignee: person, blockedBy: ["ENG-5"] });
  fake.add({ identifier: "ENG-5" });
  fake.add({
    identifier: "ENG-6",
    assignee: person,
    state: { name: "In Progress", type: "started" },
  });
  fake.add({ identifier: "ENG-7", assignee: "other@example.invalid" });
  fake.add({ identifier: "ENG-8", assignee: person });
  return fake;
}

const heldOf = (target: string, facts: Record<string, unknown>): HubHeld => ({
  target,
  open: true,
  confirmedAt: currentMs(),
  facts: Object.fromEntries(
    Object.entries(facts).map(([name, value]) => [
      name,
      { value, confirmedAt: currentMs() },
    ]),
  ),
});

interface HubShape {
  teams?: string[] | null;
  /** What the queue read answers, from the rows the copy would hold. */
  rows?: (rows: Record<string, unknown>[]) => HubReadSlot | null;
}

/** A hub whose copy is the fake workspace's. */
function hubOver(fake: FakeLinear, shape: HubShape = {}) {
  const asked: HubReadTarget[] = [];
  return {
    asked,
    read: async (targets: readonly HubReadTarget[]) =>
      targets.map((target) => {
        asked.push(target);
        if (target.kind === "teams")
          return heldOf("linear-teams", {
            teams: shape.teams === undefined ? fake.teams : shape.teams,
            served: ["ENG"],
          });
        if (target.kind !== "queue-rows") return null;
        const rows = fake.queueRows(target.assignees, target.states);
        return shape.rows !== undefined
          ? shape.rows(rows)
          : heldOf(`rows:${target.queue}`, {
              rows,
              capped: false,
              behind: false,
              closedStates: [],
              foreign: false,
            });
      }),
  };
}

function walk(tracker: Tracker, cache: PickupReads, nowMs: number) {
  return readPickups(
    () => tracker,
    { identity: null } as DispatchSection,
    undefined,
    { people, cache, nowMs, headroom: true },
  );
}

/** What a tick plans from its tracker part: the pickups wanted and claimed, and what it left unplaced. */
const plan = (reading: Awaited<ReturnType<typeof walk>>) => ({
  read: reading.read,
  wanted: reading.wanted,
  claimed: reading.claimed,
  unplaced: reading.unplaced,
});

async function served(
  fake: FakeLinear,
  hub: ReturnType<typeof hubOver>,
  tracker: Tracker = fake.tracker(),
) {
  return linearHub(hub, { teams: ["ENG"], kept: memory() }).serve(tracker);
}

let spies: Array<{ mockRestore(): void }> = [];
afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  spies = [];
});

function logged() {
  const debug = spyOn(log, "debug").mockImplementation(() => undefined);
  const warn = spyOn(log, "warn").mockImplementation(() => undefined);
  spies.push(debug, warn);
  const reasons = (spy: typeof debug) =>
    spy.mock.calls.map(
      ([, fields]) => (fields as { reason?: string } | undefined)?.reason ?? "",
    );
  return { debug: () => reasons(debug), warn: () => reasons(warn) };
}

describe("an enrolled host's Linear queue read through the hub", () => {
  it("plans the same pickups over two ticks as read on Linear, and sends no queue or probe read of its own", async () => {
    const direct = workspace();
    const copy = workspace();
    const hub = hubOver(copy);
    const tracker = await served(copy, hub);
    expect(tracker).not.toBeNull();
    const directCache = memory();
    const hubCache = memory();

    const before = copy.count();
    expect(plan(await walk(tracker as Tracker, hubCache, 1))).toEqual(
      plan(await walk(direct.tracker(), directCache, 1)),
    );
    // A second tick after the other person's item moves to this person.
    for (const fake of [direct, copy])
      fake.touch("ENG-7", "2026-11-05T00:00:00.000Z", { assignee: person });
    const directTracker = direct.tracker();
    const second = plan(await walk(directTracker, directCache, 2));
    expect(plan(await walk(tracker as Tracker, hubCache, 2))).toEqual(second);
    expect(second.wanted.map((item) => item.key)).toContain("ENG-7");

    const hubRequests = copy.requests.slice(before);
    expect(hubRequests.filter((op) => QUEUE_READS.includes(op))).toEqual([]);
    expect(direct.requests).toContain("TrackerChanges");
    expect(
      hub.asked.filter((target) => target.kind === "queue-rows"),
    ).toHaveLength(2);
  });

  it("keeps its change probe on Linear, not a whole read every tick, when the copy cannot serve the queue", async () => {
    logged();
    const direct = workspace();
    const copy = workspace();
    const hub = hubOver(copy, {
      rows: (rows) =>
        heldOf("rows:ENG", {
          rows,
          capped: false,
          behind: false,
          closedStates: [],
          foreign: true,
        }),
    });
    const tracker = (await served(copy, hub)) as Tracker;
    const hubCache = memory();
    const directCache = memory();
    expect(plan(await walk(tracker, hubCache, 1))).toEqual(
      plan(await walk(direct.tracker(), directCache, 1)),
    );
    const before = copy.count();
    const directBefore = direct.count();
    expect(plan(await walk(tracker, hubCache, 2))).toEqual(
      plan(await walk(direct.tracker(), directCache, 2)),
    );
    // The same requests a tick with no hub sends, its probe among them.
    const second = copy.requests.slice(before);
    expect(second).toContain("TrackerChanges");
    expect(second).toEqual(direct.requests.slice(directBefore));
  });

  it("plans the same pickups whatever order the copy's rows come in", async () => {
    const direct = workspace();
    const copy = workspace();
    const hub = hubOver(copy, {
      rows: (rows) =>
        heldOf("rows:ENG", {
          rows: [...rows].reverse(),
          capped: false,
          behind: false,
          closedStates: [],
          foreign: false,
        }),
    });
    const tracker = (await served(copy, hub)) as Tracker;
    expect(plan(await walk(tracker, memory(), 1))).toEqual(
      plan(await walk(direct.tracker(), memory(), 1)),
    );
  });

  it("reads on Linear, with the same plan, when the hub stops after its teams answered", async () => {
    const reasons = logged();
    const direct = workspace();
    const copy = workspace();
    const tracker = (await served(
      copy,
      hubOver(copy, { rows: () => null }),
    )) as Tracker;
    expect(plan(await walk(tracker, memory(), 1))).toEqual(
      plan(await walk(direct.tracker(), memory(), 1)),
    );
    expect(copy.requests).toContain("TrackerNativeQueue");
    expect(reasons.debug().join("\n")).toContain("the hub did not answer");
  });

  it("reads directly when the hub's application sees other teams, or does not know its teams whole", async () => {
    const reasons = logged();
    const copy = workspace();
    expect(
      await served(copy, hubOver(copy, { teams: ["team-eng", "team-ops"] })),
    ).toBeNull();
    expect(await served(copy, hubOver(copy, { teams: null }))).toBeNull();
    expect(reasons.debug()).toEqual([
      "the hub's application and the host's key do not see the same teams",
      "the teams the hub's application sees are not known whole",
    ]);
    copy.teams = ["team-eng", "team-ops"];
    expect(
      await served(copy, hubOver(copy, { teams: ["team-ops", "team-eng"] })),
    ).not.toBeNull();
  });

  it("reads directly the queue of a display-name identity, which another user may come to match within the day", async () => {
    const reasons = logged();
    const copy = workspace();
    const hub = hubOver(copy);
    const tracker = (await served(copy, hub)) as Tracker;
    await tracker.dispatchSource?.queue("Person Name");
    expect(hub.asked.filter((target) => target.kind === "queue-rows")).toEqual(
      [],
    );
    expect(copy.requests).toContain("TrackerNativeQueue");
    expect(reasons.debug()).toContain(
      "the queue's identity is a display name, which another user may come to match",
    );
  });

  it("warns when the host's own teams read does not read or is refused, and only notes one that may clear by waiting", async () => {
    const reasons = logged();
    const copy = workspace();
    const answering = (answer: () => unknown) =>
      linearTracker({
        team: "ENG",
        states: parseTrackerConfig({}).states,
        transport: async (query, variables, signal) =>
          query.includes("query TrackerTeams")
            ? answer()
            : copy.transport(query, variables, signal),
      });
    // A shape the adapter cannot read.
    expect(
      await served(
        copy,
        hubOver(copy),
        answering(() => ({ teams: 7 })),
      ),
    ).toBeNull();
    expect(reasons.warn().join("\n")).not.toBe("");
    const warned = reasons.warn().length;
    // A call that times out may clear by waiting.
    expect(
      await served(
        copy,
        hubOver(copy),
        answering(() => {
          throw new OutboundError("unreachable", "timed out");
        }),
      ),
    ).toBeNull();
    expect(reasons.warn()).toHaveLength(warned);
    expect(reasons.debug().join("\n")).toContain("timed out");
  });

  it("warns when the hub's teams answer does not read", async () => {
    const reasons = logged();
    const copy = workspace();
    const hub = {
      asked: [] as HubReadTarget[],
      read: async (targets: readonly HubReadTarget[]) =>
        targets.map(() => heldOf("linear-teams", { teams: "eng", served: 1 })),
    };
    expect(await served(copy, hub)).toBeNull();
    expect(reasons.warn()).toContain("the hub's teams answer does not read");
  });

  it("reads directly a queue whose identity does not resolve", async () => {
    const reasons = logged();
    const copy = workspace();
    const tracker = linearTracker({
      team: "ENG",
      states: parseTrackerConfig({}).states,
      transport: async (query, variables, signal) =>
        query.includes("query TrackerAssignees")
          ? { users: { pageInfo: { hasNextPage: true }, nodes: [] } }
          : copy.transport(query, variables, signal),
    });
    const hub = hubOver(copy);
    const wrapped = (await served(copy, hub, tracker)) as Tracker;
    const direct = workspace();
    expect(plan(await walk(wrapped, memory(), 1))).toEqual(
      plan(await walk(direct.tracker(), memory(), 1)),
    );
    expect(hub.asked.filter((target) => target.kind === "queue-rows")).toEqual(
      [],
    );
    expect(reasons.debug()).toContain(
      "the queue's identity or states do not resolve",
    );
  });

  const gaps: Array<
    [string, NonNullable<HubShape["rows"]>, "debug" | "warn", string]
  > = [
    [
      "a row behind a delivery",
      (rows) =>
        heldOf("rows:ENG", {
          rows,
          capped: false,
          behind: true,
          closedStates: [],
          foreign: false,
        }),
      "debug",
      "an issue the queue depends on is owed a read or holds a newer delivery",
    ],
    [
      "a capped answer",
      (rows) =>
        heldOf("rows:ENG", {
          rows,
          capped: true,
          behind: false,
          closedStates: [],
          foreign: false,
        }),
      "debug",
      "the queue has more rows than one answer holds",
    ],
    [
      "a finished state",
      (rows) =>
        heldOf("rows:ENG", {
          rows,
          capped: false,
          behind: false,
          closedStates: ["Todo"],
          foreign: false,
        }),
      "debug",
      "a state the queue reads is a finished one, which the copy does not hold",
    ],
    [
      "a row carrying an issue of a team the hub does not serve",
      (rows) =>
        heldOf("rows:ENG", {
          rows,
          capped: false,
          behind: false,
          closedStates: [],
          foreign: true,
        }),
      "debug",
      "a row carries an issue of a team the hub does not serve",
    ],
    [
      "a row missing a field",
      (rows) =>
        heldOf("rows:ENG", {
          rows: rows.map(({ labels: _labels, ...row }) => row),
          capped: false,
          behind: false,
          closedStates: [],
          foreign: false,
        }),
      "warn",
      "labels",
    ],
    [
      "an answer that does not read",
      () => heldOf("rows:ENG", { rows: "none" }),
      "warn",
      "the hub's queue answer does not read",
    ],
  ];
  for (const [name, rows, level, reason] of gaps)
    it(`reads on Linear, with the same plan, past ${name}`, async () => {
      const reasons = logged();
      const direct = workspace();
      const copy = workspace();
      const tracker = (await served(copy, hubOver(copy, { rows }))) as Tracker;
      expect(plan(await walk(tracker, memory(), 1))).toEqual(
        plan(await walk(direct.tracker(), memory(), 1)),
      );
      expect(copy.requests).toContain("TrackerNativeQueue");
      expect(reasons[level]().join("\n")).toContain(reason);
    });
});

describe("an enrolled tick's gathering of its queues", () => {
  it("serves through the hub the Linear queue of a repository that picks up for the machine's people", async () => {
    const copy = workspace();
    const tracker = copy.tracker();
    const repo = {
      stages: new Set(["pickup"]),
      section: { identity: null },
      tracker,
    } as unknown as OpenedRepo;
    const idle = {
      stages: new Set(["followup"]),
      section: { identity: null },
      tracker: copy.tracker(),
    } as unknown as OpenedRepo;
    const context = {
      bound: {
        deadline: currentMs() + 60_000,
        signal: new AbortController().signal,
      },
      options: {
        machine: { serveDefaults: { "linear:eng": "/a" }, serve: people },
      },
    } as unknown as TickContext;
    await serveLinearQueues(hubOver(copy), [repo, idle], context, memory());
    expect(repo.tracker).not.toBe(tracker);
    // Launch-time checks unwrap the hub wrapper to the direct Linear tracker.
    expect(directTrackerOf(repo.tracker as Tracker)).toBe(tracker);
    // Its probe answers from the hub where the copy serves the queue.
    expect(repo.tracker?.changedSince).toBeDefined();
    expect(repo.tracker?.changedSince).not.toBe(tracker.changedSince);
    expect(idle.tracker?.changedSince).toBeDefined();
  });

  it("records hubNotServed notes on fallback, including oversized queue answers", async () => {
    const copy = workspace();
    const tracker = copy.tracker();
    const repo = {
      repo: { path: "/a", slug: "owner/repo", defaultBranch: "main" },
      stages: new Set(["pickup"]),
      section: { identity: null },
      tracker,
    } as unknown as OpenedRepo;
    const context = {
      bound: {
        deadline: currentMs() + 60_000,
        signal: new AbortController().signal,
      },
      options: {
        machine: { serveDefaults: { "linear:eng": "/a" }, serve: people },
      },
    } as unknown as TickContext;
    const sessions = await serveLinearQueues(
      hubOver(copy, { rows: () => READ_OVERSIZED }),
      [repo],
      context,
      memory(),
    );
    expect(repo.tracker).not.toBe(tracker);
    await walk(repo.tracker as Tracker, memory(), 1);
    expect(copy.requests).toContain("TrackerNativeQueue");
    expect(sessions.get("/a")?.()).toEqual([
      {
        part: "tracker",
        code: "not-held",
        reason: "the hub's queue answer is too large for one read",
      },
    ]);
  });

  it("skips non-Linear repositories so their GitHub tracker hubNotServed notes are not overwritten", async () => {
    const copy = workspace();
    const githubTracker = {
      adapter: "github",
      team: "owner/gh-repo",
    } as unknown as Tracker;
    const ghRepo = {
      repo: { path: "/gh", slug: "owner/gh-repo", defaultBranch: "main" },
      stages: new Set(["pickup"]),
      section: { identity: null },
      tracker: githubTracker,
    } as unknown as OpenedRepo;
    const linearRepo = {
      repo: { path: "/lin", slug: "owner/lin-repo", defaultBranch: "main" },
      stages: new Set(["pickup"]),
      section: { identity: null },
      tracker: copy.tracker(),
    } as unknown as OpenedRepo;
    const context = {
      bound: {
        deadline: currentMs() + 60_000,
        signal: new AbortController().signal,
      },
      options: {
        machine: { serveDefaults: { "linear:eng": "/lin" }, serve: people },
      },
    } as unknown as TickContext;
    const sessions = await serveLinearQueues(
      hubOver(copy),
      [ghRepo, linearRepo],
      context,
      memory(),
    );
    expect(ghRepo.tracker).toBe(githubTracker);
    expect(sessions.has("/gh")).toBe(false);
    expect(sessions.has("/lin")).toBe(true);
  });
});

describe("the Linear teams of a host's hub scope", () => {
  it("are its serve_defaults' Linear namespaces, by key", () => {
    expect(
      scopeTeams({
        repositories: [],
        serveDefaults: { "linear:eng": "/a", "jira:https://x.net:ops": "/b" },
      } as never),
    ).toEqual(["ENG"]);
  });
});
