// Scope: what a Web Push pass reads. Its cost follows the work that is due, not
// the readiness records and effects a Hub has kept, and a pass without a
// device keeps what a device that subscribes later must not be told.
import { Database } from "bun:sqlite";
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { type SQL, sql } from "drizzle-orm/sql";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { pushStorePath } from "../../packages/hub/src/push/store.ts";
import type { Queries } from "../../packages/hub/src/storage/connection.ts";
import { feedOperations } from "../../packages/hub/src/storage/feed.ts";
import {
  repoPartition,
  sourceItemOf,
} from "../../packages/hub/src/storage/index.ts";
import { readinessDeadlinesAfter } from "../../packages/hub/src/storage/readiness-attempt.ts";
import { repairWaitDeadlinesAfter } from "../../packages/hub/src/storage/round-waits.ts";
import { workItemOperations } from "../../packages/hub/src/storage/work-items.ts";
import type { PushNotificationPayload } from "../../packages/protocol/src/web-push.ts";
import { enrollmentScratch, type TestHub } from "./hub-enrollment-fixture.ts";
import {
  OPEN_POLICY,
  readyPullFacts,
  takeOver,
} from "./hub-viewer-inbox-fixture.ts";
import { asAlice, ask, browser, frame, terms } from "./hub-viewer-requests.ts";
import {
  decryptPush,
  keepReadyPull,
  makeDevice,
  makeVapid,
  PUBLIC_DNS,
  pushOf,
} from "./hub-web-push-fixture.ts";
import {
  FORGE,
  keepPull,
  MINUTE,
  openWork,
  storeWork,
  WIDGETS,
} from "./hub-work-fixture.ts";

const PARTITION = repoPartition(FORGE, WIDGETS.repositoryId);
const HEAD = "c".repeat(40);
const OPEN = 4;
const CLOSED = 4;
const SUPERSEDED = 500;

async function openPushHub(scratch: ReturnType<typeof enrollmentScratch>) {
  const device = makeDevice();
  const sent: PushNotificationPayload[] = [];
  const hub = await openWork(scratch, {
    push: {
      vapid: makeVapid(scratch.directory),
      lookup: PUBLIC_DNS,
      coalesceMs: 60_000,
      sendRaw: async (req) => {
        sent.push(decryptPush(req.body, device));
        return { status: 201, retryAfterHeader: null };
      },
    },
  });
  await hub.admin.allowViewer({ ...terms, fleetScope: "all" });
  await pushOf(hub).flush();
  await pushOf(hub).flush();
  const subscribe = async () => {
    const answer = await ask(
      hub,
      "feed",
      "/feed/push/subscribe",
      await browser(hub, asAlice),
      frame("push.subscribe", {
        endpoint: "https://fcm.googleapis.com/alice/cost",
        keys: device.keys,
        eventKinds: ["pr-ready"],
      }),
    );
    expect(answer.status).toBe(200);
  };
  return { hub, sent, subscribe };
}

/** Thousands of readiness records that a newer one replaced, and those of
 * closed pulls. None is JSON, so a statement that reads the body of a single
 * one fails, and the pass then ends before it moves its cursor. */
function keepOldRecords(hub: TestHub, nowMs: number): number {
  let unreadable = 0;
  storeWork(hub, (db) => {
    db.run("PRAGMA wal_autocheckpoint=0");
    const item = db.prepare(
      `INSERT INTO source_item (p,item,source_kind,source_state,repo,pr_number,
        family_revision,evidence_rev,presence,head_sha,closed_ms)
       VALUES (?,?,'pull',?,?,?,'{}',1,'{}',?,?)`,
    );
    const event = db.prepare(
      "INSERT INTO event_record VALUES (?,?,?,?,'',?,?)",
    );
    const body = JSON.stringify({
      version: 1,
      headSha: HEAD,
      since: 0,
      roundWait: { reason: "checks", since: nowMs, evidence: "e" },
    });
    db.transaction(() => {
      for (let index = 0; index < OPEN + CLOSED; index += 1) {
        const open = index < OPEN;
        const number = 500 + index;
        const entity = `["pull",${number}]`;
        item.run(
          PARTITION,
          entity,
          open ? "open" : "merged",
          WIDGETS.repositoryId,
          number,
          HEAD,
          open ? null : 1,
        );
        for (const family of ["pull-readiness", "readiness-attempt"])
          for (let revision = 1; revision <= SUPERSEDED; revision += 1) {
            const newest = open && revision === SUPERSEDED;
            if (!newest) unreadable += 1;
            event.run(
              PARTITION,
              family,
              entity,
              revision,
              nowMs,
              newest ? body : "replaced",
            );
          }
      }
    })();
  });
  return unreadable;
}

test("a pass without a device reads no replaced readiness record and no changed work", async () => {
  using scratch = enrollmentScratch();
  const { hub } = await openPushHub(scratch);
  await using _hub = hub;
  const { store, flush } = pushOf(hub);
  expect(keepOldRecords(hub, scratch.clock.now())).toBeGreaterThan(7_000);

  const storage = hub.hub;
  const original = {
    workItem: storage.workItem,
    openedPullsIn: storage.openedPullsIn,
  };
  let reads = 0;
  Object.assign(storage, {
    workItem: (...args: Parameters<typeof original.workItem>) => {
      reads += 1;
      return original.workItem(...args);
    },
    openedPullsIn: (...args: Parameters<typeof original.openedPullsIn>) => {
      reads += 1;
      return original.openedPullsIn(...args);
    },
  });
  try {
    for (const prNumber of [21, 22, 23]) {
      scratch.advance(1_000);
      await keepReadyPull(hub, scratch.clock.now(), { prNumber });
      await flush();
      expect(store.lastSerial()).toBe(
        storage.feedPosition(scratch.clock.now()).serial,
      );
    }
  } finally {
    Object.assign(storage, original);
  }
  expect(reads).toBe(0);
});

test("a device is told what changed after it subscribed and nothing older, with the full badge", async () => {
  using scratch = enrollmentScratch();
  const { hub, sent, subscribe } = await openPushHub(scratch);
  await using _hub = hub;
  const { flush } = pushOf(hub);
  const old = { prNumber: 21, headSha: "1".repeat(40) };
  scratch.advance(1_000);
  await keepReadyPull(hub, scratch.clock.now(), old);
  // Nothing reads this one again, so only the rebuilt badge can count it.
  await keepReadyPull(hub, scratch.clock.now(), {
    prNumber: 23,
    headSha: "3".repeat(40),
  });
  await flush();
  keepOldRecords(hub, scratch.clock.now());
  await subscribe();

  // The pull that was ready before is read again, which is no news.
  scratch.advance(1_000);
  await keepReadyPull(hub, scratch.clock.now(), { ...old, title: "Renamed" });
  await flush();
  expect(sent).toEqual([]);

  scratch.advance(1_000);
  await keepReadyPull(hub, scratch.clock.now(), {
    prNumber: 22,
    headSha: "2".repeat(40),
  });
  await flush();
  await flush();
  expect(sent).toEqual([
    expect.objectContaining({ kind: "pr-ready", readyCount: 3 }),
  ]);
});

const firstSerials = (hub: TestHub) => {
  using db = new Database(pushStorePath(hub.config.databasePath), {
    readonly: true,
  });
  return new Map(
    db
      .query<{ dedup_key: string; first_serial: number }, []>(
        "SELECT dedup_key,first_serial FROM push_transition",
      )
      .all()
      .map((row) => [row.dedup_key, row.first_serial]),
  );
};

test("a pass without a device keeps many transitions with their first decision", async () => {
  using scratch = enrollmentScratch();
  const { hub } = await openPushHub(scratch);
  await using _hub = hub;
  const { store, flush } = pushOf(hub);
  scratch.advance(1_000);
  await keepReadyPull(hub, scratch.clock.now(), { prNumber: 21 });
  const { serial } = hub.hub.feedPosition(scratch.clock.now());
  const keys = Array.from(
    { length: 300 },
    (_, index) => `need-parked:${index}`,
  );
  storeWork(hub, (db) => {
    db.run("PRAGMA wal_autocheckpoint=0");
    db.run(
      "UPDATE stream_delta SET delta=? WHERE audience='push' AND stream_seq=?",
      [JSON.stringify(keys), serial],
    );
  });
  await flush();
  const kept = firstSerials(hub);
  expect(keys.map((key) => kept.get(key))).toEqual(keys.map(() => serial));
  expect(store.lastSerial()).toBe(serial);
});

test("a pass without a device still finds a wait that ends by time alone", async () => {
  using scratch = enrollmentScratch();
  const { hub } = await openPushHub(scratch);
  await using _hub = hub;
  const { flush } = pushOf(hub);
  const { facts, readiness } = readyPullFacts({ unresolvedThreadCount: 1 });
  const read = () =>
    keepPull(hub, scratch.clock.now(), undefined, {
      facts,
      readiness: {
        ...readiness,
        earlierLine: {},
        policy: { ...OPEN_POLICY, requiredChecks: ["gates"] },
        points: [{ id: "thread-1", revision: 1 }],
      },
    });
  await read();
  await takeOver(hub, 7);
  scratch.advance(59 * MINUTE);
  await read();
  await flush();
  const waits = () =>
    [...firstSerials(hub).keys()].filter((key) =>
      key.startsWith("need-parked:repair:"),
    );
  expect(waits()).toEqual([]);

  scratch.advance(MINUTE);
  await flush();
  expect(waits()).toHaveLength(1);
});

test("the first pass after a start reads work whose decisions kept no transitions", async () => {
  using scratch = enrollmentScratch();
  const { hub } = await openPushHub(scratch);
  await using _hub = hub;
  const headSha = "4".repeat(40);
  scratch.advance(1_000);
  await keepReadyPull(hub, scratch.clock.now(), { prNumber: 24, headSha });
  // A Hub that ran without Web Push leaves decisions like this one.
  storeWork(hub, (db) => {
    db.run("PRAGMA wal_autocheckpoint=0");
    db.run("DELETE FROM stream_delta WHERE audience='push'");
  });
  const key = `pr-ready:pull:${FORGE}:${WIDGETS.repositoryId}:24:${headSha}`;
  expect(firstSerials(hub).has(key)).toBe(false);
  await hub.restart();
  await pushOf(hub).flush();
  await pushOf(hub).flush();
  expect(firstSerials(hub).has(key)).toBe(true);
});

test("one work item's escalated effects are found through its own index", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  using sqlite = new Database(hub.config.databasePath, { readonly: true });
  const db = drizzle(sqlite);
  const plans: string[] = [];
  const queries: Queries = {
    run: db.run.bind(db),
    all<T>(query: SQL): T[] {
      plans.push(
        ...db
          .all<{ detail: string }>(sql`EXPLAIN QUERY PLAN ${query}`)
          .map(({ detail }) => detail),
      );
      return db.all<T>(query);
    },
  };
  const { escalatedEffectsOf } = feedOperations(queries, () => {
    throw new Error("a read writes nothing");
  });
  expect(escalatedEffectsOf("issue:x")).toEqual([]);
  expect(plans[0]).toContain("(p=? AND work_id=?");
});

test("the deadline reads seek one record of each open pull", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  using sqlite = new Database(hub.config.databasePath, { readonly: true });
  const db = drizzle(sqlite);
  for (const query of [
    readinessDeadlinesAfter(1),
    repairWaitDeadlinesAfter(1),
  ]) {
    const seeks = db
      .all<{ detail: string }>(sql`EXPLAIN QUERY PLAN ${query}`)
      .map(({ detail }) => detail)
      .filter((line) => /^(SEARCH|SCAN) (e|r|newer) /.test(line));
    expect(seeks.length).toBeGreaterThan(0);
    for (const line of seeks)
      expect(line).toContain("(p=? AND family=? AND entity=?");
  }
});

test("a pull request read with its shared openings searches no effects for them again", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const prNumber = 31;
  await keepReadyPull(hub, scratch.clock.now(), { prNumber });
  const workId = `pull:${FORGE}:${WIDGETS.repositoryId}:${prNumber}`;
  assert(sourceItemOf(workId));
  using sqlite = new Database(hub.config.databasePath, {
    readonly: true,
    safeIntegers: true,
  });
  const db = drizzle(sqlite);
  const dialect = new SQLiteSyncDialect();
  let searches = 0;
  const queries: Queries = {
    run: db.run.bind(db),
    all<T>(query: SQL): T[] {
      const text = dialect.sqlToQuery(query).sql;
      // The holds in force look up the effects of their own targets by index.
      if (text.includes("'pr-open'") && !text.includes("control_request"))
        searches += 1;
      return db.all<T>(query);
    },
  };
  const { workItem, openedPullsIn } = workItemOperations(queries, () =>
    scratch.clock.now(),
  );
  const openings = openedPullsIn(FORGE, WIDGETS.repositoryId);
  expect(searches).toBe(1);
  expect(
    workItem(
      workId,
      [WIDGETS.repositoryId],
      openings.get(workId) ?? { pulls: [], bases: [], rounds: [] },
    ),
  ).toBeDefined();
  expect(searches).toBe(1);
});
