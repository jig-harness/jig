/**
 * Who assigned a Linear item to the factory identity, kept between ticks:
 * the assigned lane reads every item's assigner each tick, and an item
 * whose update time has not moved is answered from what an earlier tick
 * read of its assignment history. The read just before a launch asks
 * Linear again.
 */
import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import type { PickupReads } from "../lib/pickup-reads.ts";
import { poolScope } from "../lib/sources/served-reads.ts";
import { freshPickup, readPickups } from "../lib/sources/tracker.ts";
import { readTrackerAnswers } from "../lib/tracker-answers.ts";
import type { DispatchSection } from "../lib/types.ts";
import { parseTrackerConfig } from "../../skills/do-item/scripts/lib/tracker/config.ts";
import { linearTracker } from "../../skills/do-item/scripts/lib/tracker/linear.ts";
import type { Tracker } from "../../skills/do-item/scripts/lib/tracker/port.ts";
import { type FakeIssue, FakeLinear } from "./served-linear-fake.ts";

const FACTORY = "factory@example.com";
const section = { identity: FACTORY, states: ["todo"] } as DispatchSection;
const T0 = Date.parse("2026-11-10T12:00:00.000Z");
const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();
const HISTORY = "TrackerAssignmentHistory";

function memoryCache(): PickupReads {
  const store = new Map<string, string>();
  return {
    get: <T>(k: string) => {
      const v = store.get(k);
      return v === undefined ? null : (JSON.parse(v) as T);
    },
    set: (k, v) => {
      store.set(k, JSON.stringify(v));
    },
  };
}

/** Five items assigned to the factory, and one more with `history`. */
function workspace(history?: FakeIssue["history"]): FakeLinear {
  const fake = new FakeLinear();
  for (let n = 1; n <= 5; n++)
    fake.add({ identifier: `ENG-${n}`, assignee: FACTORY });
  if (history !== undefined)
    fake.add({ identifier: "ENG-9", assignee: FACTORY, history });
  return fake;
}

/** One tick at `minutes` past `T0`, the clock pinned there. */
function tick(tracker: Tracker, cache: PickupReads, minutes: number) {
  const nowMs = T0 + minutes * 60_000;
  setSystemTime(new Date(nowMs));
  return readPickups(() => tracker, section, undefined, {
    people: [],
    cache,
    nowMs,
    headroom: true,
    views: new Map(),
  });
}

afterEach(() => setSystemTime());

/** The items whose history a run of `fake` read since `mark`. */
const historyReads = (fake: FakeLinear, mark: number) =>
  fake.requests.slice(mark).filter((r) => r === HISTORY).length;

describe("a Linear assigner kept by the item's update time", () => {
  it("reads no history for unchanged items when the whole queue is read again", async () => {
    const fake = workspace();
    const tracker = fake.tracker();
    const cache = memoryCache();
    const first = await tick(tracker, cache, 0);
    expect(first.wanted).toHaveLength(5);
    expect(historyReads(fake, 0)).toBe(5);

    const mark = fake.count();
    const whole = await tick(tracker, cache, 16);
    expect(fake.requests.slice(mark)).toContain("TrackerNativeQueue");
    expect(historyReads(fake, mark)).toBe(0);
    // The assigner's standing has outlived its window: one read for all five.
    expect(
      fake.requests.slice(mark).filter((r) => r === "TrackerTeamMember"),
    ).toHaveLength(1);
    expect(whole.wanted.map((w) => w.key)).toEqual(
      first.wanted.map((w) => w.key),
    );
  });

  it("reads the history of the one item whose update time moved", async () => {
    const fake = workspace();
    const tracker = fake.tracker();
    const cache = memoryCache();
    await tick(tracker, cache, 0);
    fake.touch("ENG-3", at(10));
    const mark = fake.count();
    const whole = await tick(tracker, cache, 16);
    expect(historyReads(fake, mark)).toBe(1);
    expect(whole.wanted.map((w) => w.key)).toContain("ENG-3");
  });

  it("keeps a definite no-user assignment and reports it with the same reason", async () => {
    const fake = workspace("no-user");
    const tracker = fake.tracker();
    const cache = memoryCache();
    const first = await tick(tracker, cache, 0);
    const row = first.unplaced.find((u) => u.target === "ENG-9");
    expect(row?.reason).toContain("its assignment was made by no user");
    const mark = fake.count();
    const whole = await tick(tracker, cache, 16);
    expect(historyReads(fake, mark)).toBe(0);
    expect(whole.unplaced.find((u) => u.target === "ENG-9")).toEqual(row);
  });

  it("keeps an item assigned by a guest out of wanted and reports who cannot write", async () => {
    const fake = workspace();
    fake.add({
      identifier: "ENG-7",
      assignee: FACTORY,
      assigner: {
        id: "u-guest",
        name: "guest",
        guest: true,
        teams: { nodes: [{ key: "ENG" }] },
      },
    });
    const tracker = fake.tracker();
    const cache = memoryCache();
    const first = await tick(tracker, cache, 0);
    expect(first.wanted.map((w) => w.key)).not.toContain("ENG-7");
    const row = first.unplaced.find((u) => u.target === "ENG-7");
    expect(row?.cause).toBe("assigner-cannot-write");
    expect(row?.reason).toContain("guest");
    expect(row?.reason).toContain("cannot be verified as able to write");

    // Once the history read's standing has expired, the person is read
    // alone, and the item still does not start.
    const mark = fake.count();
    const later = await tick(tracker, cache, 16);
    expect(later.wanted.map((w) => w.key)).not.toContain("ENG-7");
    expect(later.unplaced.find((u) => u.target === "ENG-7")?.cause).toBe(
      "assigner-cannot-write",
    );
    expect(fake.requests.slice(mark)).toContain("TrackerTeamMember");
  });

  it("reads a failed history again when the whole queue is read again", async () => {
    const fake = workspace("fail");
    const tracker = fake.tracker();
    const cache = memoryCache();
    const first = await tick(tracker, cache, 0);
    expect(first.unplaced).toContainEqual(
      expect.objectContaining({
        target: "ENG-9",
        reason: expect.stringContaining("cannot be read"),
      }),
    );
    const mark = fake.count();
    await tick(tracker, cache, 16);
    expect(historyReads(fake, mark)).toBe(1);
  });

  it("reads the assignment again just before a launch, whatever is kept", async () => {
    const fake = workspace();
    const tracker = fake.tracker();
    const cache = memoryCache();
    await tick(tracker, cache, 0);
    const mark = fake.count();
    const fresh = await freshPickup(tracker, section, "ENG-1");
    expect(typeof fresh === "string" ? fresh : fresh.identifier).toBe("ENG-1");
    expect(historyReads(fake, mark)).toBe(1);
  });
});

describe("per-item answers kept with a dispatcher reading", () => {
  it("watches items outside the assigned queue and refreshes only changed items until the full read", async () => {
    const fake = workspace();
    fake.add({ identifier: "ENG-10" });
    fake.add({ identifier: "ENG-11" });
    let dependency = "unstarted";
    const tracker = linearTracker({
      team: "ENG",
      states: parseTrackerConfig({}).states,
      transport(query, variables, signal) {
        const id = String(variables.id);
        if (query.includes("query TrackerComments(")) {
          fake.requests.push("TrackerComments");
          return Promise.resolve({
            issue: {
              id,
              comments: { nodes: [], pageInfo: { hasNextPage: false } },
            },
          });
        }
        if (query.includes("query TrackerDependencyState(")) {
          fake.requests.push("TrackerDependencyState");
          return Promise.resolve({
            issue: {
              state: { type: id === "ENG-10" ? dependency : "unstarted" },
            },
          });
        }
        return fake.transport(query, variables, signal);
      },
    });
    const cache = memoryCache();
    const dependencyState = tracker.dependencyState;
    if (dependencyState === undefined)
      throw new Error("expected Linear to read dependency state");
    const operations = [
      "TrackerComments",
      "TrackerDependencyState",
      "TrackerPoolIssue",
    ];
    const read = async (minutes: number) => {
      const reading = await tick(tracker, cache, minutes);
      const view = reading.factoryView;
      if (view?.itemFact === undefined)
        throw new Error("expected a native queue view");
      const mark = fake.count();
      const states = await Promise.all(
        ["ENG-10", "ENG-11"].map(async (key) => {
          await view.itemFact?.(key, "need-comments", () =>
            tracker.issueComments(key),
          );
          await view.itemFact?.(key, `pool:${poolScope(tracker)}`, () =>
            tracker.poolIssue(key),
          );
          return view.itemFact?.(key, "dependency-state", () =>
            dependencyState(key),
          );
        }),
      );
      return {
        states,
        requests: fake.requests
          .slice(mark)
          .filter((op) => operations.includes(op))
          .sort(),
      };
    };
    expect((await read(0)).requests).toEqual(
      [...operations, ...operations].sort(),
    );
    expect(await read(5)).toEqual({ states: ["open", "open"], requests: [] });

    dependency = "completed";
    fake.touch("ENG-10", at(6), { state: { name: "Done", type: "completed" } });
    expect(await read(10)).toEqual({
      states: ["closed", "open"],
      requests: operations,
    });

    expect(await read(15)).toEqual({
      states: ["closed", "open"],
      requests: [...operations, ...operations].sort(),
    });
  });

  it("answers an item's comments through the production answers read, kept until the item changes", async () => {
    const fake = workspace();
    const tracker = linearTracker({
      team: "ENG",
      states: parseTrackerConfig({}).states,
      transport(query, variables, signal) {
        if (query.includes("query TrackerComments(")) {
          fake.requests.push("TrackerComments");
          return Promise.resolve({
            issue: {
              id: String(variables.id),
              comments: { nodes: [], pageInfo: { hasNextPage: false } },
            },
          });
        }
        return fake.transport(query, variables, signal);
      },
    });
    const cache = memoryCache();
    const self = async () => ({ id: "u-lead", name: "lead" });
    const answers = async (minutes: number) => {
      const reading = await tick(tracker, cache, minutes);
      const view = reading.factoryView;
      if (view === undefined) throw new Error("expected a native queue view");
      const mark = fake.count();
      const answer = await readTrackerAnswers(tracker, "ENG-1", self, view);
      if (!answer.ok) throw new Error(answer.failure.reason);
      return fake.requests
        .slice(mark)
        .filter((operation) => operation === "TrackerComments");
    };
    expect(await answers(0)).toEqual(["TrackerComments"]);
    expect(await answers(5)).toEqual([]);
    fake.touch("ENG-1", at(6));
    expect(await answers(10)).toEqual(["TrackerComments"]);
  });
});
