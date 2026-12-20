import { expect, it } from "bun:test";
import assert from "node:assert/strict";
import {
  jira,
  jqlOf,
  MEMBER,
  page,
  routes,
} from "../../skills/do-item/__tests__/jira-fixtures.ts";
import type { Tracker } from "../../skills/do-item/scripts/lib/tracker/port.ts";
import { readServedPickups } from "../lib/sources/served.ts";
import type { OpenedRepo } from "../lib/tick-observe.ts";
import { queueRequirements } from "../lib/tick-trackers.ts";
import { FakeLinear } from "./served-linear-fake.ts";

const repo = {
  section: { identity: "factory", states: ["todo"] },
} as OpenedRepo;

/** Ask the tracker's native queue for what a tick asks for. */
function configured(tracker: Tracker, served: boolean): Tracker {
  const source = tracker.dispatchSource;
  assert(source);
  source.configure?.([
    ...(source.requirements ?? []),
    ...queueRequirements(repo, tracker, served),
  ]);
  return tracker;
}

it.each([true, false])(
  "asks Linear for the epics parked in review and keeps other issues there out of the pickups (served: %s)",
  async (served) => {
    const fake = new FakeLinear();
    const review = { name: "In Review", type: "started" };
    fake.add({
      identifier: "ENG-1",
      assignee: "alex",
      labels: ["epic"],
      state: review,
    });
    fake.add({
      identifier: "ENG-2",
      parent: "ENG-1",
      state: { name: "Done", type: "completed" },
    });
    fake.add({ identifier: "ENG-3", assignee: "alex", state: review });
    const saved = new Map<string, unknown>();
    const reading = await readServedPickups(
      configured(fake.tracker(), served),
      [{ name: "Alex", forge: [], tracker: { linear: "alex" } }],
      {
        nowMs: 1,
        headroom: true,
        cache: {
          get: <T>(key: string) => (saved.get(key) as T | undefined) ?? null,
          set: (key: string, value: unknown) => void saved.set(key, value),
        },
      },
    );
    expect(reading.finishedEpics.map(({ issue }) => issue.identifier)).toEqual([
      "ENG-1",
    ]);
    expect(reading.wanted).toEqual([]);
    expect(reading.claimed).toEqual([]);
  },
);

it.each([true, false])(
  "asks Jira for the review status an epic is parked in (served: %s)",
  async (served) => {
    const { t, calls } = jira(
      routes({ "GET user": MEMBER, "POST search/jql": page() }),
    );
    await configured(t, served).dispatchSource?.queue(MEMBER.accountId);
    const query = calls.find(({ route }) => route === "POST search/jql");
    assert(query);
    const review = t.stateName("in_review");
    assert(review);
    expect(jqlOf(query)).toContain(`"${review}"`);
  },
);
