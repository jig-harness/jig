// Scope: the page a Hub reads for nobody when it starts, so that the first
// viewer after a start finds its statements prepared: what it keeps, what a
// viewer sees after it, and that a viewer who asks first ends it.
import { expect, test } from "bun:test";
import type { RecoveredHubStorage } from "../../packages/hub/src/storage/index.ts";
import type { HubRequest } from "../../packages/hub/src/server/types.ts";
import { feedReads } from "../../packages/hub/src/viewer/feed-reads.ts";
import { enrollmentScratch, type TestHub } from "./hub-enrollment-fixture.ts";
import { asAlice, ask, frame, terms } from "./hub-viewer-requests.ts";
import { openWork, storeWork, WIDGETS } from "./hub-work-fixture.ts";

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

test("a start reads a page of every repository for nobody, keeps nothing and shows a viewer only her own", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch, { warmUp: true });
  // Alice may read one of the two repositories; the other holds a secret.
  expect<readonly string[]>(terms.repositories).toEqual([WIDGETS.repoId]);
  const before = await firstPage(hub);
  expect(before).not.toContain("A secret");

  await hub.restart();
  expect(await hub.feed.warmed).toBe(true);
  expect(keptCopies(hub)).toEqual([{ snapshots: 0, rows: 0 }]);
  expect(await firstPage(hub)).toBe(before);
});

/** A feed whose warm-up reads until something ends it. */
function heldWarmUp() {
  const held: { reading?: AbortSignal } = {};
  const hub = {
    fence: { recoveryEpoch: 1 },
    readViewer: (_at: unknown, _run: unknown, signal: AbortSignal) =>
      new Promise((_done, refuse) => {
        held.reading = signal;
        signal.addEventListener("abort", () => refuse(signal.reason));
      }),
  } as unknown as RecoveredHubStorage;
  const feed = feedReads({
    hub,
    viewers: {
      feedKey: new Uint8Array(32),
      verifyAccess: () => ({ ok: false }),
      accessNow: () => Promise.reject(new Error("not asked here")),
    } as unknown as Parameters<typeof feedReads>[0]["viewers"],
    repositories: [],
    now: () => 0,
    warmUp: true,
  });
  return { feed, held };
}

test("a viewer who asks before the warm-up has read its page ends it", async () => {
  const { feed, held } = heldWarmUp();
  using _feed = feed;
  await Promise.resolve();
  expect(held.reading?.aborted).toBe(false);

  const request = {
    principal: { session: { access: { principalId: "viewer" } } },
    message: frame("viewer.snapshot", { views: ["work"] }),
    signal: new AbortController().signal,
  } as unknown as HubRequest;
  await Promise.resolve()
    .then(() => feed.handlers["viewer.snapshot"](request))
    .catch(() => undefined);
  expect(held.reading?.aborted).toBe(true);
  expect(await feed.warmed).toBe(false);
});

test("a stop ends a warm-up that is still reading", async () => {
  const { feed, held } = heldWarmUp();
  await Promise.resolve();
  expect(held.reading?.aborted).toBe(false);

  feed[Symbol.dispose]();
  expect(held.reading?.aborted).toBe(true);
  expect(await feed.warmed).toBe(false);
});

test("a feed made without the warm-up reads nothing for nobody", async () => {
  let reads = 0;
  const hub = {
    fence: { recoveryEpoch: 1 },
    readViewer: () => {
      reads += 1;
      return Promise.resolve(undefined);
    },
  } as unknown as RecoveredHubStorage;
  using feed = feedReads({
    hub,
    viewers: {
      feedKey: new Uint8Array(32),
    } as unknown as Parameters<typeof feedReads>[0]["viewers"],
    repositories: [],
    now: () => 0,
  });
  expect(await feed.warmed).toBe(false);
  expect(reads).toBe(0);
});
