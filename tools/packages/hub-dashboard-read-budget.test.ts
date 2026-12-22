import { expect, test } from "bun:test";
import { drainSourceInvalidations } from "../../packages/hub/src/intake/drain.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import { asAlice, ask, frame, terms } from "./hub-viewer-requests.ts";
import {
  FORGE,
  keepIssue,
  openWork,
  SECRETS,
  storeWork,
  WIDGETS,
} from "./hub-work-fixture.ts";
import { seedWorkList } from "./hub-work-list-scale-fixture.ts";

const wall = process.env.JIG_HUB_SCALE_WALL_TIME === "1";
function clock() {
  if (wall) return performance.now();
  const { user, system } = process.threadCpuUsage();
  return (user + system) / 1000;
}

async function measured<T>(run: () => Promise<T>) {
  let longest = 0;
  let last = clock();
  const sample = () => {
    const now = clock();
    longest = Math.max(longest, now - last);
    last = now;
  };
  const timer = setInterval(sample, 1);
  const value = await run().finally(() => {
    sample();
    clearInterval(timer);
  });
  if (wall) console.log({ longest });
  return { value, longest };
}

for (const [name, path, kind, payload] of [
  [
    "Work by assignee",
    "/feed/work/list",
    "work.list",
    { filter: { unassigned: true } },
  ],
  [
    "Work by epic",
    "/feed/work/list",
    "work.list",
    { filter: { epicIds: ["EPIC-1"] } },
  ],
  [
    "Work by state",
    "/feed/work/list",
    "work.list",
    { filter: { driveStates: ["held"] } },
  ],
  ["Merge", "/feed/snapshot", "viewer.snapshot", { views: ["merge"] }],
  [
    "Work by merge readiness",
    "/feed/work/list",
    "work.list",
    { filter: { mergeReadiness: ["checking", "blocked", "ready"] } },
  ],
  ["Inbox", "/feed/snapshot", "viewer.snapshot", { views: ["inbox"] }],
  [
    "kept snapshot",
    "/feed/snapshot",
    "viewer.snapshot",
    { views: ["work", "merge"] },
  ],
] as const) {
  test(`${name} stays within one 100 ms turn at 5,000 open items and 1,000 pulls`, async () => {
    using scratch = enrollmentScratch();
    await using hub = await openWork(scratch);
    seedWorkList(hub, true);
    await hub.admin.allowViewer({
      ...terms,
      repositories: [WIDGETS.repoId, SECRETS.repoId],
    });
    const { value, longest } = await measured(() =>
      ask(hub, "feed", path, asAlice, frame(kind, payload)),
    );
    expect(value.status).toBe(200);
    expect(longest).toBeLessThanOrEqual(100);
  }, 30_000);
}

test("the connector recovery drain stays within one turn while carrying 200 invalidations", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  seedWorkList(hub, true);
  for (let i = 1; i <= 198; i++) {
    const at = scratch.clock.now() + i;
    await keepIssue(hub, `issue:${FORGE}:1001:${6000 + i}`, at, {
      state: "closed",
      closedAtMs: at,
    });
  }
  const { value, longest } = await measured(() =>
    drainSourceInvalidations(hub.hub, `tracker:${FORGE}`, {
      nowMs: scratch.clock.now,
      limit: 201,
    }),
  );
  expect(value).toMatchObject({ end: "drained", confirmed: 200 });
  expect(longest).toBeLessThanOrEqual(100);
}, 30_000);

test("an Inbox wake with 1,000 candidate pulls stays within one 100 ms turn", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  seedWorkList(hub, true);
  const first = await ask(
    hub,
    "feed",
    "/feed/snapshot",
    asAlice,
    frame("viewer.snapshot", { views: ["inbox"] }),
  );
  expect(first.status).toBe(200);
  storeWork(hub, (db) => {
    db.run(
      "UPDATE source_item SET readiness_expires=? WHERE source_kind='pull'",
      [scratch.clock.now() + 60_000],
    );
  });
  const { value, longest } = await measured(() =>
    ask(
      hub,
      "feed",
      "/feed/changes",
      asAlice,
      frame("viewer.changes", {
        cursor: (first.payload as unknown as { cursor: string }).cursor,
        waitMs: 2000,
      }),
    ),
  );
  expect(value).toMatchObject({ status: 200 });
  expect(longest).toBeLessThanOrEqual(100);
}, 30_000);
