// Scope: the page a Hub reads for nobody when it starts, so that the first
// viewer after a start finds its statements prepared: what it reads and keeps,
// what a viewer sees after it, and what ends it.
import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { warmFeed } from "../../packages/hub/src/adapters/viewer/feed-warm-up.ts";
import type { RecoveredHubStorage } from "../../packages/hub/src/storage/index.ts";
import { readerQueue } from "../../packages/hub/src/storage/viewer-read.ts";
import { feedReads } from "../../packages/hub/src/viewer/feed-reads.ts";
import { heldPolls } from "../../packages/hub/src/viewer/limit.ts";
import { enrollmentScratch, type TestHub } from "./hub-enrollment-fixture.ts";
import { withProgram } from "./hub-program-install.ts";
import { asAlice, ask, frame, terms } from "./hub-viewer-requests.ts";
import {
  keepPull,
  MINUTE,
  openWork,
  PULL,
  SECRETS,
  storeWork,
  WIDGETS,
} from "./hub-work-fixture.ts";

const firstPage = async (hub: TestHub) => {
  const reply = await ask(
    hub,
    "feed",
    "/feed/snapshot",
    { ...asAlice, "x-jig-active-work": "1", "x-jig-work-rounds": "1" },
    frame("viewer.snapshot", {
      views: ["work", "merge", "inbox", "health"],
      limit: 200,
    }),
  );
  expect(reply.status).toBe(200);
  // A cursor and the time of the reply differ from one read to the next.
  return JSON.stringify(reply.payload, (key, value) =>
    key === "cursor" || key === "serverTimeMs" ? undefined : value,
  );
};

/** The copies of snapshots that the feed keeps for later pages. */
function keptCopies(hub: TestHub) {
  let rows: unknown[] = [];
  storeWork(hub, (db) => {
    rows = db
      .query(
        "SELECT (SELECT count(*) FROM query_snapshot) snapshots, (SELECT count(*) FROM query_row) rows",
      )
      .all();
  });
  return rows;
}

const warmUpOf = (hub: TestHub, maxRows = 10_000) =>
  warmFeed(
    {
      storage: hub.hub,
      repositories: [WIDGETS, SECRETS],
      pickupLabels: [],
      recoveryEpoch: hub.hub.fence.recoveryEpoch,
      maxRows,
      moment: () => Date.now(),
    },
    new AbortController().signal,
  );

test("the warm-up reads the work of every bound repository, keeps nothing and shows a viewer only her own", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  // Alice may read one of the two repositories; the other has a pull request
  // of its own, which she must not see.
  expect<readonly string[]>(terms.repositories).toEqual([WIDGETS.repoId]);
  await keepPull(hub, scratch.clock.now() - MINUTE, undefined, {
    repository: SECRETS,
  });
  const hidden = `pull:github.com:${SECRETS.repositoryId}:7`;
  const before = await firstPage(hub);
  expect(before).toContain(PULL);
  expect(before).not.toContain(hidden);

  await hub.restart();
  expect(await warmUpOf(hub)).toEqual(expect.arrayContaining([PULL, hidden]));
  // More rows than the Hub reads at once: it warms with the first part.
  expect(await warmUpOf(hub, 1)).toHaveLength(1);
  expect(await hub.feed.warmUp()).toBe(true);
  expect(keptCopies(hub)).toEqual([{ snapshots: 0, rows: 0 }]);
  expect(await firstPage(hub)).toBe(before);
});

test("any reader who comes ends the warm-up, and is read", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const warming = warmUpOf(hub);
  const read = hub.hub.readViewer(Date.now(), async () => "read");
  await expect(warming).rejects.toThrow();
  expect(await read).toBe("read");
});

test("a stop ends a reader who gives way in the storage itself, and the next one is read", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const stop = new AbortController();
  let readOn = false;
  const reading = hub.hub.readViewer(
    Date.now(),
    async (_view, turn) => {
      stop.abort(new Error("the Hub stops"));
      await turn(true);
      readOn = true;
    },
    stop.signal,
    true,
  );
  await expect(reading).rejects.toThrow("the Hub stops");
  expect(readOn).toBe(false);
  expect(await hub.hub.readViewer(Date.now(), async () => "read")).toBe("read");
});

test("a reader who gives way is ended by the next one to arrive, waiting or reading", async () => {
  const admitted = readerQueue();
  const first = new AbortController();
  const leave = await admitted(first.signal, first);
  const waiting = new AbortController();
  const queued = admitted(waiting.signal, waiting);
  expect(first.signal.aborted).toBe(true);
  const next = admitted();
  expect(waiting.signal.aborted).toBe(true);
  await expect(queued).rejects.toBeDefined();
  leave();
  (await next)();
});

/** A feed whose warm-up reads until something ends it. */
function heldFeed() {
  const held: { reading?: AbortSignal; reads: number } = { reads: 0 };
  const hub = {
    fence: { recoveryEpoch: 1 },
    readViewer: (_at: unknown, _run: unknown, signal: AbortSignal) =>
      new Promise((_done, refuse) => {
        held.reads += 1;
        held.reading = signal;
        signal.addEventListener("abort", () => refuse(signal.reason));
      }),
  } as unknown as RecoveredHubStorage;
  const feed = feedReads({
    hub,
    viewers: {
      feedKey: new Uint8Array(32),
      polls: heldPolls(() => 0),
    } as unknown as Parameters<typeof feedReads>[0]["viewers"],
    repositories: [],
    now: () => 0,
    positions: { of: () => 0 },
  });
  return { feed, held };
}

test("a stop ends a warm-up that is still reading", async () => {
  const { feed, held } = heldFeed();
  const warmed = feed.warmUp();
  expect(feed.warmUp()).toBe(warmed);
  expect(held.reading?.aborted).toBe(false);

  feed[Symbol.dispose]();
  expect(held.reading?.aborted).toBe(true);
  expect(await warmed).toBe(false);
  expect(held.reads).toBe(1);
});

test("a feed reads nothing for nobody until it is asked to warm up", () => {
  const { feed, held } = heldFeed();
  using _feed = feed;
  expect(held.reads).toBe(0);
});

test("an installed Hub that starts reads a page although nobody asks", async () => {
  await withProgram(async ({ config, run, serve }) => {
    const directory = dirname(config.databasePath);
    const overrides = {
      recoveryLogPath: join(directory, "recovery-log.sqlite"),
      recoveryUrlFile: undefined,
      recoveryOperatorUrlFile: undefined,
    };
    // Only a viewer read opens a transaction that does not write.
    const seen = join(directory, "viewer-read");
    const preload = join(directory, "watch-reads.js");
    writeFileSync(
      preload,
      `
        import { Database } from "bun:sqlite";
        import { writeFileSync } from "node:fs";
        const { prepare } = Database.prototype;
        Database.prototype.prepare = function (sql, ...rest) {
          if (sql === "BEGIN") writeFileSync(${JSON.stringify(seen)}, "");
          return prepare.call(this, sql, ...rest);
        };
      `,
    );
    run("provision", overrides);
    await serve(
      async () => {
        for (let tries = 0; !existsSync(seen) && tries < 500; tries++)
          await Bun.sleep(10);
        expect(existsSync(seen)).toBe(true);
      },
      { overrides, preload },
    );
  });
}, 90_000);
