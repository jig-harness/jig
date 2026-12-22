import { statSync } from "node:fs";
import { expect, test } from "bun:test";
import { drainSourceInvalidations } from "../../packages/hub/src/intake/drain.ts";
import type { ViewerSnapshotReply } from "../../packages/protocol/src/contract/entry.ts";
import { enrollmentScratch, type TestHub } from "./hub-enrollment-fixture.ts";
import { asAlice, ask, frame, refused, terms } from "./hub-viewer-requests.ts";
import {
  FORGE,
  keepIssue,
  MINUTE,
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

async function snapshot(hub: TestHub, query: object) {
  const answer = await ask(
    hub,
    "feed",
    "/feed/snapshot",
    asAlice,
    frame("viewer.snapshot", query),
  );
  expect(answer.status).toBe(200);
  return answer.payload as unknown as ViewerSnapshotReply["payload"];
}

test("stopping the Hub cancels a held poll while it is reading", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { cursor } = await snapshot(hub, { views: ["work", "merge", "inbox"] });
  const original = hub.hub.readViewer;
  const entered = Promise.withResolvers<void>();
  let cancelled = false;
  hub.hub.readViewer = async (now, run, signal) => {
    const stop = Promise.withResolvers<void>();
    const cancel = () => {
      cancelled = true;
      stop.resolve();
    };
    signal?.addEventListener("abort", cancel, { once: true });
    entered.resolve();
    try {
      await Promise.race([stop.promise, Bun.sleep(150)]);
      return await original(now, run, signal);
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  };
  const poll = ask(
    hub,
    "feed",
    "/feed/changes",
    asAlice,
    frame("viewer.changes", { cursor, waitMs: 30_000 }),
  );
  await entered.promise;
  hub.feed[Symbol.dispose]();
  expect(await poll).toEqual(refused(503, "recovery-paused"));
  expect(cancelled).toBe(true);
});

for (const limit of [1, 200]) {
  test(`the first snapshot page retains its health summary across a decision with limit ${limit}`, async () => {
    using scratch = enrollmentScratch();
    await using hub = await openWork(scratch);
    await hub.admin.allowViewer({
      ...terms,
      capabilities: ["work.read", "health.read"],
    });
    const original = hub.hub.readViewer;
    hub.hub.readViewer = (now, run, signal) =>
      original(
        now,
        (view, turn) => {
          storeWork(hub, (db) => {
            db.run("UPDATE instance_root SET quarantine_until=?", [
              scratch.clock.now() + MINUTE,
            ]);
          });
          return run(view, turn);
        },
        signal,
      );
    const query = { views: ["work", "health"], limit };
    expect((await snapshot(hub, query)).health.quarantineActive).toBe(false);
    expect((await snapshot(hub, query)).health.quarantineActive).toBe(true);
  });
}

test("dashboard readers take turns, and a full log is folded between two of them", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const now = scratch.clock.now();
  const logBytes = () => statSync(`${hub.config.databasePath}-wal`).size;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const order: string[] = [];
  const first = hub.hub.readViewer(now, async () => {
    order.push("first");
    entered.resolve();
    await release.promise;
    order.push("first ends");
  });
  await entered.promise;
  const abort = new AbortController();
  const left = hub.hub.readViewer(
    now,
    async () => order.push("left"),
    abort.signal,
  );
  const second = hub.hub.readViewer(now, async () => {
    order.push("second");
    return logBytes();
  });
  abort.abort(new Error("gone"));
  // The caller that gave up hears of it while the first reader still reads.
  await expect(left).rejects.toThrow("gone");
  const kept = await hub.hub.keepSnapshot(
    {
      principalId: "viewer",
      grantRevision: 1,
      scopeDigest: "scope",
      audience: "browser",
      queryDigest: "query",
    },
    now,
    () => ({
      position: hub.hub.feedPosition(now, []),
      repositoryIds: [],
      rows: [{ sort: "1", workId: "work", body: "x".repeat(5 * 1024 * 1024) }],
    }),
  );
  expect(kept.ok).toBe(true);
  expect(logBytes()).toBeGreaterThan(4 * 1024 * 1024);
  expect(order).toEqual(["first"]);
  release.resolve();
  await first;
  expect(await second).toBeLessThan(1024 * 1024);
  expect(order).toEqual(["first", "first ends", "second"]);
});

test("a snapshot that waited for another reader tells health and rows of one moment", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  await hub.admin.allowViewer({
    ...terms,
    capabilities: ["work.read", "health.read"],
  });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const ahead = hub.hub.readViewer(scratch.clock.now(), async () => {
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  const original = hub.hub.readViewer;
  const queued = Promise.withResolvers<void>();
  hub.hub.readViewer = (at, run, signal) => {
    const reading = original(at, run, signal);
    queued.resolve();
    return reading;
  };
  const waiting = snapshot(hub, { views: ["work", "health"] });
  await queued.promise;
  storeWork(hub, (db) => {
    db.run("UPDATE instance_root SET quarantine_until=?", [
      scratch.clock.now() + MINUTE,
    ]);
  });
  release.resolve();
  await ahead;
  expect((await waiting).health.quarantineActive).toBe(true);
});
