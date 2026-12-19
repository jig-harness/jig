/**
 * Jira's definite no-assigner answer kept between served-queue ticks: a
 * complete assignment changelog naming no assignment of the account is kept
 * by the item's update time, and transport, rate-limit and malformed reads
 * are read again.
 */
import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { TrackerRateLimited } from "../../shared/outbound/budget.ts";
import type { PickupReads } from "../lib/pickup-reads.ts";
import {
  readServedPickups,
  type ServedOptions,
} from "../lib/sources/served.ts";
import type { ServedPerson } from "../../shared/machine-file/serve-config.ts";
import { JiraApiError } from "../../skills/do-item/scripts/lib/tracker/jira/transport.ts";
import {
  FACTORY,
  MEMBER,
  type Call,
  issue,
  jira,
  page,
  routes,
} from "../../skills/do-item/__tests__/jira-fixtures.ts";

const people: ServedPerson[] = [
  { name: "Factory", forge: [], tracker: { jira: FACTORY.accountId } },
];
const T0 = Date.parse("2026-11-10T12:00:00.000Z");
const UPDATED = "2026-11-10T12:00:00.000+0000";
const HISTORY = "GET issue/ENG-1/changelog";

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

const LINKS = {
  issueLinkTypes: [
    { name: "Blocks", inward: "is blocked by", outward: "blocks" },
    { name: "Relates", inward: "relates to", outward: "relates to" },
    { name: "Duplicate", inward: "is duplicated by", outward: "duplicates" },
  ],
};

type History = "negative" | "fail" | "limited" | "malformed";

/** A complete changelog whose one assignment of the account names no author. */
const AUTHORLESS = {
  values: [
    {
      id: "2",
      created: "2026-11-10T12:01:00.000+0000",
      author: null,
      items: [{ fieldId: "assignee", from: null, to: FACTORY.accountId }],
    },
  ],
  startAt: 0,
  maxResults: 100,
  total: 1,
  isLast: true,
};

/** A served Jira queue whose changelog answers as `history` says. */
function workspace(history: History) {
  let updated = UPDATED;
  const current = () =>
    issue({
      key: "ENG-1",
      status: "Todo",
      category: "new",
      assignee: FACTORY,
      updated,
    });
  const table: Record<string, unknown> = {
    "GET myself": { ...MEMBER, timeZone: "UTC" },
    "GET user": (c: Call) => ({
      accountId: c.query.accountId,
      displayName: "Jira Factory",
      accountType: "atlassian",
    }),
    "GET issueLinkType": LINKS,
    "GET issue/ENG-1": current,
    "POST search/jql": (c: Call) =>
      String(c.body.jql).startsWith("parent in") ? page() : page(current()),
  };
  table[HISTORY] =
    history === "fail"
      ? new JiraApiError("history refused", { status: 403 })
      : history === "limited"
        ? new TrackerRateLimited("jira", T0 + 30 * 60_000, "RATELIMITED")
        : history === "malformed"
          ? {
              values: [
                {
                  id: "1",
                  created: UPDATED,
                  author: MEMBER,
                  items: [{ fieldId: "assignee", to: FACTORY.accountId }],
                },
              ],
              startAt: 0,
              maxResults: 100,
              total: 1,
              isLast: true,
            }
          : { values: [], startAt: 0, maxResults: 100, total: 0, isLast: true };
  const fake = jira(routes(table));
  /** The item is updated a minute past `T0`, its changelog now `next`. */
  const change = (next: unknown) => {
    updated = "2026-11-10T12:01:00.000+0000";
    table[HISTORY] = next;
  };
  return { tracker: fake.t, calls: fake.calls, change };
}

/** One served tick at `minutes` past `T0`, the clock pinned there. */
function tick(
  tracker: ReturnType<typeof jira>["t"],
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

const historyReads = (calls: Call[], mark: number) =>
  calls.slice(mark).filter((call) => call.route === HISTORY).length;

afterEach(() => setSystemTime());

describe("a Jira assignedBy kept by the item's update time", () => {
  it("reads no history again for an unchanged negative answer and reports the same reason", async () => {
    const fake = workspace("negative");
    const cache = memoryCache();
    const first = await tick(fake.tracker, cache, 0);
    const row = first.unplaced.find((u) => u.target === "ENG-1");
    expect(row?.reason).toContain("its changelog holds no assignment of");
    expect(historyReads(fake.calls, 0)).toBe(1);

    const mark = fake.calls.length;
    const second = await tick(fake.tracker, cache, 2);
    expect(historyReads(fake.calls, mark)).toBe(0);
    expect(second.unplaced.find((u) => u.target === "ENG-1")).toEqual(row);
    expect(second.wanted).toEqual([]);
  });

  it("reads the changelog again once the item changes and replaces the kept reason", async () => {
    const fake = workspace("negative");
    const cache = memoryCache();
    const first = await tick(fake.tracker, cache, 0);
    expect(first.unplaced.find((u) => u.target === "ENG-1")?.reason).toContain(
      "its changelog holds no assignment of",
    );

    fake.change(AUTHORLESS);
    const mark = fake.calls.length;
    const second = await tick(fake.tracker, cache, 2);
    expect(historyReads(fake.calls, mark)).toBe(1);
    const reason = second.unplaced.find((u) => u.target === "ENG-1")?.reason;
    expect(reason).toContain("was not made by a repository writer");
    expect(reason).not.toContain("its changelog holds no assignment of");
  });

  it("reads failed, rate-limited and malformed changelogs again on the next tick", async () => {
    for (const history of ["fail", "limited", "malformed"] as const) {
      const fake = workspace(history);
      const cache = memoryCache();
      const first = await tick(fake.tracker, cache, 0);
      if (history === "limited") expect(first.limitedUntil).toBeDefined();
      else
        expect(
          first.unplaced.find((u) => u.target === "ENG-1")?.reason,
        ).toContain("the queue metadata could not be read");
      expect(historyReads(fake.calls, 0)).toBe(1);
      const mark = fake.calls.length;
      await tick(fake.tracker, cache, 2);
      expect(historyReads(fake.calls, mark)).toBe(1);
    }
  });
});
