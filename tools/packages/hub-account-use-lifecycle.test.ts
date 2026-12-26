// Scope: indexed host-status paging plans, same-millisecond and out-of-order
// paging, launch-pass piece yielding, reader-queue/WAL coordination, and
// cleanup of recovered storage handles on initialization failure and stop.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readdirSync, readlinkSync } from "node:fs";
import { drizzle } from "drizzle-orm/bun-sqlite";
import type { SQL } from "drizzle-orm/sql";
import {
  accountUseOperations,
  type Launch,
  modelsOf,
  periodOf,
  STATUS_PIECE,
} from "../../packages/hub/src/storage/account-use.ts";
import {
  statusFirstPageQuery,
  statusNextMsQuery,
  statusSameMsQuery,
  statusWarmPageQuery,
} from "../../packages/hub/src/storage/account-use-history.ts";
import { recoverHubStorage } from "../../packages/hub/src/storage/index.ts";
import { migrateHub } from "../../packages/hub/src/storage/schema.ts";
import { initial } from "../design/hub-storage-recovery-fixture.ts";
import { attemptOnHub } from "./hub-effects-fixture.ts";
import { openFixture } from "./hub-viewer-fixture.ts";
import { DAY, HOUR } from "./hub-viewer-requests.ts";

const SECOND = 1_000;
const MINUTE = 60_000;

function planOf(db: Database, reader: ReturnType<typeof drizzle>, query: SQL) {
  const { sql: text, params } = (
    reader as unknown as {
      dialect: { sqlToQuery(q: SQL): { sql: string; params: unknown[] } };
    }
  ).dialect.sqlToQuery(query);
  return db
    .query<{ detail: string }, never[]>(`EXPLAIN QUERY PLAN ${text}`)
    .all(...(params as never[]))
    .map(({ detail }) => detail);
}

function openFdsFor(path: string): string[] {
  if (process.platform !== "linux") return [];
  return readdirSync("/proc/self/fd").flatMap((fd) => {
    try {
      const target = readlinkSync(`/proc/self/fd/${fd}`);
      return target === path ? [fd] : [];
    } catch {
      return [];
    }
  });
}

function insertStatusRows(
  db: Database,
  hostId: string,
  boot: string,
  count: number,
  atMs: (index: number) => number,
  startRevision = 1,
) {
  const insert = db.prepare(`INSERT INTO observation
    (p,source,event_id,revision,binding,occurred_ms,observed_ms,coverage,host_id,details)
    VALUES (?,'host-status',?,?,?,?,?,'complete',?,?)`);
  db.transaction(() => {
    for (let index = 0; index < count; index++) {
      const at = atMs(index);
      insert.run(
        `host:${hostId}`,
        boot,
        startRevision + index,
        boot,
        at,
        at,
        hostId,
        JSON.stringify({
          payload: { totalSlots: 4, activeAttempts: 1, availableSlots: 3 },
        }),
      );
    }
  })();
}

test("host-status paging queries use indexed order without sorting", () => {
  using db = new Database(":memory:");
  migrateHub(db);
  const reader = drizzle(db);
  const first = planOf(db, reader, statusFirstPageQuery("host-1", 1000));
  const same = planOf(db, reader, statusSameMsQuery("host-1", 2000, 50));
  const next = planOf(db, reader, statusNextMsQuery("host-1", 2000));
  const warm = planOf(db, reader, statusWarmPageQuery("host-1", 1000, 10, 100));
  for (const plan of [first, same, next, warm])
    expect(plan.some((step) => step.includes("TEMP B-TREE"))).toBe(false);
  expect(first[0]).toContain("host_status_observed");
  expect(same[0]).toContain(
    "host_status_observed (p=? AND observed_ms=? AND rowid>?)",
  );
  expect(next[0]).toContain("host_status_observed (p=? AND observed_ms>?)");
  expect(warm[0]).toContain("INTEGER PRIMARY KEY (rowid>? AND rowid<?)");
});

test("same-millisecond status reports page cleanly across both cold and warm reads", async () => {
  await using setup = await attemptOnHub();
  const { hub, enrollment, scratch } = setup;
  const nowMs = scratch.clock.now();
  const total = 2 * STATUS_PIECE + 50;
  const sameAt = nowMs - HOUR;
  using db = new Database(hub.config.databasePath, { readwrite: true });
  insertStatusRows(
    db,
    enrollment.hostId,
    enrollment.incarnation,
    total,
    () => sameAt,
  );
  const reader = drizzle(new Database(hub.config.databasePath));
  const seen = new Set<number>();
  let totalRead = 0;
  const text = (query: SQL) =>
    (
      reader as unknown as { dialect: { sqlToQuery(q: SQL): { sql: string } } }
    ).dialect.sqlToQuery(query).sql;
  const counted = {
    all<T>(query: SQL): T[] {
      const found = reader.all<T>(query);
      if (
        text(query).includes("'host-status'") &&
        text(query).includes("AS sequence")
      ) {
        expect(found.length).toBeLessThanOrEqual(STATUS_PIECE);
        totalRead += found.length;
        for (const row of found as { sequence: bigint }[])
          seen.add(Number(row.sequence));
      }
      return found;
    },
    run: reader.run.bind(reader),
  } as Parameters<typeof accountUseOperations>[0];
  const warm = accountUseOperations(counted);
  warm.accountUse(nowMs);
  expect(totalRead).toBe(total);
  expect(seen.size).toBe(total);
  insertStatusRows(
    db,
    enrollment.hostId,
    enrollment.incarnation,
    5,
    () => sameAt,
    total + 1,
  );
  totalRead = 0;
  warm.accountUse(nowMs);
  expect(totalRead).toBe(5);
  expect(seen.size).toBe(total + 5);
});

test("a warm status read rebuilds from the index when a backdated report arrives", async () => {
  await using setup = await attemptOnHub();
  const { hub, enrollment, scratch } = setup;
  const nowMs = scratch.clock.now();
  using db = new Database(hub.config.databasePath, { readwrite: true });
  insertStatusRows(
    db,
    enrollment.hostId,
    enrollment.incarnation,
    10,
    (index) => nowMs - HOUR + index * MINUTE,
  );
  const reader = drizzle(new Database(hub.config.databasePath));
  const warm = accountUseOperations(reader);
  warm.accountUse(nowMs);
  insertStatusRows(
    db,
    enrollment.hostId,
    enrollment.incarnation,
    1,
    () => nowMs - 2 * HOUR,
    11,
  );
  expect(warm.accountUse(nowMs)).toEqual(
    accountUseOperations(reader).accountUse(nowMs),
  );
});

test("a silent host never scans the same unrelated observations twice", async () => {
  await using setup = await attemptOnHub();
  const { hub, enrollment, scratch } = setup;
  const nowMs = scratch.clock.now();
  const atMs = () => nowMs - HOUR;
  const unrelated = 3 * STATUS_PIECE;
  using db = new Database(hub.config.databasePath, { readwrite: true });
  insertStatusRows(db, enrollment.hostId, enrollment.incarnation, 1, atMs);
  insertStatusRows(db, "other-host", "other-boot", unrelated, atMs);
  let pages = 0;
  using readDb = new Database(hub.config.databasePath, { safeIntegers: true });
  const reader = drizzle(readDb, {
    logger: {
      logQuery(query) {
        if (query.includes("observation o NOT INDEXED")) pages += 1;
      },
    },
  });
  const use = accountUseOperations(reader);
  const expected = use.accountUse(nowMs);
  const refresh = () => {
    pages = 0;
    expect(use.accountUse(nowMs)).toEqual(expected);
    return pages;
  };
  const afterCold = refresh();
  insertStatusRows(
    db,
    "other-host",
    "other-boot",
    unrelated,
    atMs,
    unrelated + 1,
  );
  expect([afterCold, refresh(), refresh()]).toEqual([0, 3, 0]);
});

test("a report that takes the rowid of a removed observation is still read", async () => {
  await using setup = await attemptOnHub();
  const { hub, enrollment, scratch } = setup;
  // From the host's enrollment on: earlier reports count for no slots.
  const nowMs = scratch.clock.now();
  const readMs = nowMs + 10 * SECOND;
  const { hostId, incarnation } = enrollment;
  using db = new Database(hub.config.databasePath, { readwrite: true });
  insertStatusRows(
    db,
    hostId,
    incarnation,
    3,
    (index) => nowMs + index * SECOND,
  );
  insertStatusRows(db, "other-host", "other-boot", 1, () => nowMs);
  const top = () => db.query("SELECT max(rowid) FROM observation").values()[0];
  const before = top();
  const reader = drizzle(new Database(hub.config.databasePath));
  const warm = accountUseOperations(reader);
  const { slotMs } = warm.accountUse(readMs).hosts[0]?.day ?? {};
  db.run("DELETE FROM observation WHERE p='host:other-host'");
  insertStatusRows(db, hostId, incarnation, 1, () => nowMs + 3 * SECOND, 4);
  expect(top()).toEqual(before);
  const after = warm.accountUse(readMs);
  expect(after).toEqual(accountUseOperations(reader).accountUse(readMs));
  expect(after.hosts[0]?.day.slotMs).toBeGreaterThan(Number(slotMs));
});

test("launch, grouping, and tally loops yield every STATUS_PIECE steps even without capacity spans", async () => {
  await using setup = await attemptOnHub();
  const { hub, lease, scratch } = setup;
  const nowMs = scratch.clock.now();
  const total = STATUS_PIECE + 250;
  using db = new Database(hub.config.databasePath, { readwrite: true });
  const insert = db.prepare(`INSERT INTO effect
    (p,reservation,work_id,attempt_no,invocation,effect_kind,target_body,digest,expires_ms,status,evidence,consumed_ms)
    VALUES ('work',?,?,?,?,'launch','{}','digest',?,'settled',?,?)`);
  db.transaction(() => {
    for (let index = 0; index < total; index++)
      insert.run(
        `yield-launch-${index}`,
        lease.workId,
        lease.attempt,
        index.toString(16).padStart(32, "0"),
        nowMs + HOUR,
        JSON.stringify({
          startedAtMs: nowMs - DAY + (index % 600) * 1000,
          appliedProof: {
            exitedAtMs: nowMs - DAY + (index % 600) * 1000 + 500,
          },
        }),
        nowMs - DAY + (index % 600) * 1000,
      );
  })();
  const reader = drizzle(new Database(hub.config.databasePath));
  const pieces = accountUseOperations(reader).accountUsePieces(nowMs);
  let yields = 0;
  let step = pieces.next();
  while (!step.done) {
    yields += 1;
    step = pieces.next();
  }
  // 2 effect pieces + grouping + host/model launch & tally loops exceed naive 4 yields.
  expect(yields).toBeGreaterThanOrEqual(8);
  expect(step.value.hosts[0]?.week.launches).toBe(total);
  const launches: Launch[] = Array.from({ length: 10 }, (_, index) => ({
    hostId: "h",
    model: `m-${index % 2}`,
    kind: "pickup",
    result: "completed",
    startMs: nowMs - 10_000,
    endMs: nowMs - 5_000,
    tokens: 100,
  }));
  expect(periodOf(launches, 2, nowMs - DAY, nowMs).launches).toBe(10);
  expect(
    modelsOf(
      launches,
      2,
      { dayMs: nowMs - DAY, weekMs: nowMs - 7 * DAY },
      nowMs,
    )[0]?.tokens,
  ).toBe(500);
});

test("readAccountUse shares the viewer reader queue, lets WAL checkpoint finish, and closes on stop", async () => {
  const fx = await openFixture();
  try {
    const nowMs = 1_700_000_000_000;
    const hub = fx.hub();
    const order: string[] = [];
    const viewerStarted = Promise.withResolvers<void>();
    const releaseViewer = Promise.withResolvers<void>();
    const viewerTask = hub.readViewer(nowMs, async () => {
      order.push("viewer-start");
      viewerStarted.resolve();
      await releaseViewer.promise;
      order.push("viewer-end");
    });
    await viewerStarted.promise;
    const useTask = hub.readAccountUse(nowMs).then((result) => {
      order.push("use-end");
      return result;
    });
    // More turns than a read of this empty Hub takes when nothing holds it.
    for (let turn = 0; turn < 100; turn++)
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
    expect(order).toEqual(["viewer-start"]);
    releaseViewer.resolve();
    await Promise.all([viewerTask, useTask]);
    expect(order).toEqual(["viewer-start", "viewer-end", "use-end"]);
    const [busy] = fx.db
      .query("PRAGMA wal_checkpoint(TRUNCATE)")
      .values()[0] ?? [1];
    expect(Number(busy)).toBe(0);
    await hub.stop();
    Bun.gc(true);
    const baseline = openFdsFor(fx.config.databasePath).length;
    await fx.reopen();
    await fx.hub().readAccountUse(nowMs);
    await fx.hub().stop();
    if (process.platform === "linux") {
      Bun.gc(true);
      expect(openFdsFor(fx.config.databasePath).length).toBe(baseline);
    }
  } finally {
    fx.close();
  }
});

test("stop aborts an in-flight readAccountUse and releases its snapshot handle", async () => {
  const fx = await openFixture();
  try {
    const nowMs = 1_700_000_000_000;
    await fx.hub().stop();
    Bun.gc(true);
    const baseline = openFdsFor(fx.config.databasePath).length;
    await fx.reopen();
    const hub = fx.hub();
    const refused = expect(hub.readAccountUse(nowMs)).rejects.toThrow();
    await hub.stop();
    await refused;
    const [busy] = fx.db
      .query("PRAGMA wal_checkpoint(TRUNCATE)")
      .values()[0] ?? [1];
    expect(Number(busy)).toBe(0);
    if (process.platform === "linux") {
      Bun.gc(true);
      expect(openFdsFor(fx.config.databasePath).length).toBe(baseline);
    }
  } finally {
    fx.close();
  }
});

test("a caller's signal takes a waiting readAccountUse out of the viewer queue", async () => {
  const fx = await openFixture();
  try {
    const nowMs = 1_700_000_000_000;
    const hub = fx.hub();
    const started = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    const viewer = hub.readViewer(nowMs, async () => {
      started.resolve();
      await held.promise;
    });
    await started.promise;
    const abort = new AbortController();
    const pending = hub.readAccountUse(nowMs, abort.signal);
    await new Promise<void>((resolve) => setImmediate(resolve));
    abort.abort(new Error("request ended"));
    await expect(pending).rejects.toThrow("request ended");
    held.resolve();
    await viewer;
  } finally {
    fx.close();
  }
});

test("a caller's signal aborts a running readAccountUse and releases its snapshot", async () => {
  const fx = await openFixture();
  try {
    const nowMs = 1_700_000_000_000;
    await fx.reopen();
    const hub = fx.hub();
    const abort = new AbortController();
    const pending = hub.readAccountUse(nowMs, abort.signal);
    await new Promise<void>((resolve) => setImmediate(resolve));
    abort.abort(new Error("request ended"));
    await expect(pending).rejects.toThrow("request ended");
    const [busy] = fx.db
      .query("PRAGMA wal_checkpoint(TRUNCATE)")
      .values()[0] ?? [1];
    expect(Number(busy)).toBe(0);
  } finally {
    fx.close();
  }
});

test("recoverHubStorage disposes the recovered connection if initialization fails after recoverDatabase", async () => {
  const fx = await openFixture();
  try {
    fx.hub()[Symbol.dispose]();
    Bun.gc(true);
    const baseline = openFdsFor(fx.config.databasePath).length;
    const current = await fx.anchor.readCoordinator(initial.instanceId);
    if (!current.ok) throw new Error(current.code);
    const throwingConfig = { ...fx.config };
    Object.defineProperty(throwingConfig, "registrySources", {
      enumerable: true,
      get() {
        throw new Error("boom after recoverDatabase");
      },
    });
    await expect(
      recoverHubStorage(throwingConfig, {
        log: fx.anchor,
        coordinator: fx.anchor,
        expectedFence: current.value,
        reason: "reconcile",
      }),
    ).rejects.toThrow("boom after recoverDatabase");
    if (process.platform === "linux") {
      Bun.gc(true);
      expect(openFdsFor(fx.config.databasePath).length).toBe(baseline);
    }
  } finally {
    fx.close();
  }
});
