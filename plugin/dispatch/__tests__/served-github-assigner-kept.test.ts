/**
 * GitHub's definite no-assigner answer kept between served-queue ticks: a
 * complete assignment history naming no user assignment is kept by the item's
 * update time, and transport, rate-limit and malformed reads are read again.
 */
import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { TrackerRateLimited } from "../../shared/outbound/budget.ts";
import type { PickupReads } from "../lib/pickup-reads.ts";
import {
  readServedPickups,
  type ServedOptions,
} from "../lib/sources/served.ts";
import type { ServedPerson } from "../../shared/machine-file/serve-config.ts";
import { GitHubApiError } from "../../skills/do-item/scripts/lib/tracker/github/transport.ts";
import {
  conn,
  gitHub,
  issueNode,
} from "../../skills/do-item/__tests__/github-fixtures.ts";

const PERSON = "dana";
const people: ServedPerson[] = [
  { name: "Dana", forge: [PERSON], tracker: { github: PERSON } },
];
const T0 = Date.parse("2026-11-10T12:00:00.000Z");
const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();
const ASSIGNED_BY = "TrackerAssignedBy";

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

const node = (updatedAt = at(0)) =>
  issueNode({
    number: 1,
    assignee: PERSON,
    labels: ["Todo"],
    updatedAt,
    extra: {
      subIssues: conn([]),
      blockedBy: conn([]),
      blocking: conn([]),
    },
  });

type History = "negative" | "no-actor" | "fail" | "limited" | "malformed";

/** A served GitHub queue whose assignment history answers as `history` says. */
function workspace(initial: History) {
  let history = initial;
  let updatedAt = at(0);
  let changed = false;
  const fake = gitHub((call) => {
    switch (call.op) {
      case "TrackerDispatchQueue":
        return { repository: { issues: conn([node(updatedAt)]) } };
      case "TrackerDispatchChanges":
        return {
          repository: {
            issues: conn(
              changed
                ? [
                    {
                      number: 1,
                      updatedAt,
                      state: "OPEN",
                      stateReason: null,
                      labels: conn([{ name: "Todo" }]),
                      assignees: conn([{ login: PERSON }]),
                      parent: null,
                    },
                  ]
                : [],
            ),
          },
        };
      case ASSIGNED_BY:
        if (history === "no-actor")
          return {
            repository: {
              issue: {
                assignees: conn([{ login: PERSON }]),
                timelineItems: {
                  pageInfo: { hasPreviousPage: false },
                  nodes: [
                    {
                      createdAt: updatedAt,
                      actor: null,
                      assignee: { login: PERSON },
                    },
                  ],
                },
              },
            },
          };
        if (history === "fail") throw new GitHubApiError("history refused");
        if (history === "limited")
          throw new TrackerRateLimited(
            "github",
            T0 + 30 * 60_000,
            "RATELIMITED",
          );
        if (history === "malformed")
          return {
            repository: {
              issue: {
                assignees: conn([{ login: PERSON }]),
                timelineItems: {
                  pageInfo: { hasPreviousPage: false },
                  nodes: [
                    {
                      createdAt: at(0),
                      actor: { login: PERSON },
                      assignee: {},
                    },
                  ],
                },
              },
            },
          };
        return {
          repository: {
            issue: {
              assignees: conn([{ login: PERSON }]),
              timelineItems: {
                pageInfo: { hasPreviousPage: false },
                nodes: [],
              },
            },
          },
        };
      default:
        throw new Error(`unexpected operation ${call.op}`);
    }
  });
  /** The item is updated `minutes` past `T0`, its history now `next`. */
  const change = (next: History, minutes: number) => {
    history = next;
    updatedAt = at(minutes);
    changed = true;
  };
  return { ...fake, change };
}

/** One served tick at `minutes` past `T0`, the clock pinned there. */
function tick(
  tracker: ReturnType<typeof gitHub>["t"],
  cache: PickupReads,
  minutes: number,
) {
  const nowMs = T0 + minutes * 60_000;
  setSystemTime(new Date(nowMs));
  const options: ServedOptions = {
    cache,
    nowMs,
    headroom: true,
    views: new Map(),
  };
  return readServedPickups(tracker, people, options);
}

const historyReads = (calls: Array<{ op: string }>, mark: number) =>
  calls.slice(mark).filter((call) => call.op === ASSIGNED_BY).length;

afterEach(() => setSystemTime());

describe("a GitHub assignedBy kept by the item's update time", () => {
  it("reads no history again for an unchanged negative answer and reports the same reason", async () => {
    const fake = workspace("negative");
    const tracker = fake.t;
    const cache = memoryCache();
    const first = await tick(tracker, cache, 0);
    const row = first.unplaced.find((u) => u.target === "#1");
    expect(row?.reason).toContain("no assignment event names");
    expect(historyReads(fake.calls, 0)).toBe(1);

    const mark = fake.calls.length;
    const second = await tick(tracker, cache, 2);
    expect(historyReads(fake.calls, mark)).toBe(0);
    expect(second.unplaced.find((u) => u.target === "#1")).toEqual(row);
    expect(second.wanted).toEqual([]);
  });

  it("reads the history again once the item changes and replaces the kept reason", async () => {
    const fake = workspace("negative");
    const cache = memoryCache();
    const first = await tick(fake.t, cache, 0);
    expect(first.unplaced.find((u) => u.target === "#1")?.reason).toContain(
      "no assignment event names",
    );

    fake.change("no-actor", 1);
    const mark = fake.calls.length;
    const second = await tick(fake.t, cache, 2);
    expect(historyReads(fake.calls, mark)).toBe(1);
    const reason = second.unplaced.find((u) => u.target === "#1")?.reason;
    expect(reason).toContain("names no actor");
    expect(reason).not.toContain("no assignment event names");
  });

  it("reads failed, rate-limited and malformed histories again on the next tick", async () => {
    for (const history of ["fail", "limited", "malformed"] as const) {
      const fake = workspace(history);
      const cache = memoryCache();
      const first = await tick(fake.t, cache, 0);
      if (history === "limited") expect(first.limitedUntil).toBeDefined();
      else
        expect(first.unplaced.find((u) => u.target === "#1")?.reason).toContain(
          "the queue metadata could not be read",
        );
      expect(historyReads(fake.calls, 0)).toBe(1);
      const mark = fake.calls.length;
      await tick(fake.t, cache, 2);
      expect(historyReads(fake.calls, mark)).toBe(1);
    }
  });
});
