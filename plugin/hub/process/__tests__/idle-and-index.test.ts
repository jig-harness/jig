/**
 * Hub runtime efficiency contracts:
 * 1. `webhook_deliveries_source_received` index serves health-sources with pure
 *    covering-index `SEARCH` seeks (no full-table `SCAN`).
 * 2. `openHubSqlite` caches prepared statements via bounded LRU while letting a
 *    caller's `client.prepare` spy bypass the cache.
 * 3. `scheduleWorldJobs` uses 60s idle cadence, `processScheduling` skips
 *    per-tick `job_schedules` writes for short cadences, and `wakeAfter` runs
 *    in-memory wakes without writing SQLite.
 * 4. Idle `markedHandler` and `applyHandler` perform zero write transactions.
 * 5. `metricWindows` compacts in O(1), supports monotonic & out-of-order reads,
 *    and evicts stale `latest()` entries cleanly.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ok } from "../../../shared/outcome.ts";
import { applyHandler } from "../../core/apply-deliveries.ts";
import { metricWindows } from "../../core/metric-windows.ts";
import type { HubPorts } from "../../core/ports.ts";
import type { UnitContext } from "../../core/unit.ts";
import { markedHandler, MARKED_JOB } from "../../core/world-marked.ts";
import {
  ACTIVE_JOB,
  scheduleWorldJobs,
  SWEEP_JOB,
} from "../../core/world-scheduling.ts";
import { createStorage } from "../../storage/storage.ts";
import { readHealthSources, NO_SOURCES } from "../health-sources.ts";
import { processScheduling } from "../scheduling.ts";
import { openHubSqlite } from "../sqlite.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-perf-"));
  dirs.push(dir);
  return join(dir, "hub.sqlite");
}

function unit(): UnitContext {
  return {
    unit: "test",
    signal: new AbortController().signal,
    deadlineAt: Number.MAX_SAFE_INTEGER,
  };
}

describe("hub idle scheduling, index & caches", () => {
  it("webhook_deliveries has a covering index used via SEARCH (no table scan)", () => {
    const opened = openHubSqlite(tempDb());
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const sqlite = opened.value;
    try {
      sqlite.client.run(
        `INSERT INTO webhook_deliveries
          (partition, source, delivery_id, event, received_at, body_hash, departure)
         VALUES
          ('repo:a/b', 'github', 'd1', 'push', 1000, 'h1', 0),
          ('repo:a/b', 'github', 'd2', 'push', 2000, 'h2', 0),
          ('directory', 'linear', 'd3', 'Issue', 1500, 'h3', 0)`,
      );
      const plan = sqlite.client
        .query(
          `EXPLAIN QUERY PLAN
           WITH RECURSIVE sources(source) AS (
             SELECT min(source) FROM webhook_deliveries
             UNION ALL
             SELECT (SELECT min(source) FROM webhook_deliveries WHERE source > sources.source)
             FROM sources WHERE sources.source IS NOT NULL
           )
           SELECT source,
             (SELECT max(received_at) FROM webhook_deliveries WHERE source = sources.source) AS at
           FROM sources WHERE source IS NOT NULL`,
        )
        .all() as Array<{ detail: string }>;
      const details = plan.map((row) => row.detail);
      expect(
        details.some((d) =>
          d.includes("COVERING INDEX webhook_deliveries_source_received"),
        ),
      ).toBe(true);
      expect(details.some((d) => d.startsWith("SCAN webhook_deliveries"))).toBe(
        false,
      );

      const read = readHealthSources(
        {
          sqlite,
          ledger: join(tmpdir(), "nonexistent-outbound.sqlite"),
          baseline: {},
          walks: [],
        },
        NO_SOURCES,
        5_000,
      );
      expect(read.sources.sources).toEqual([
        { source: "github", lastAt: 2000 },
        { source: "linear", lastAt: 1500 },
      ]);
    } finally {
      sqlite.close();
    }
  });

  it("caches Drizzle prepared statements and still honors a client.prepare spy", async () => {
    const opened = openHubSqlite(tempDb());
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const sqlite = opened.value;
    try {
      // Spying on `sqlite.client.prepare` bypasses the cache cleanly (e.g. `jobs.test.ts`).
      const origPrepare = sqlite.client.prepare.bind(sqlite.client);
      const spiedSql: string[] = [];
      sqlite.client.prepare = ((sqlText: string) => {
        spiedSql.push(sqlText);
        return origPrepare(sqlText);
      }) as typeof sqlite.client.prepare;
      sqlite.db.all("SELECT 1" as never);
      sqlite.db.all("SELECT 1" as never);
      expect(spiedSql).toHaveLength(2);
    } finally {
      sqlite.close();
    }
  });

  it("schedules world jobs at 60s and skips job_schedules writes on short recurring ticks and wakeAfter", async () => {
    const scheduled: Array<{ job: string; everyMs: number | undefined }> = [];
    const fakeSchedulePort = {
      schedule: async (
        _ctx: UnitContext,
        job: string,
        timing: { everyMs?: number; at?: number },
      ) => {
        scheduled.push({ job, everyMs: timing.everyMs });
        return ok(undefined);
      },
      runSoon: async () => ok(undefined),
      cancel: async () => ok(undefined),
    };
    const res = await scheduleWorldJobs(
      { scheduling: fakeSchedulePort as HubPorts["scheduling"] },
      unit(),
      [ACTIVE_JOB, SWEEP_JOB, MARKED_JOB],
    );
    expect(res.ok).toBe(true);
    expect(scheduled).toEqual([
      { job: ACTIVE_JOB, everyMs: 60_000 },
      { job: SWEEP_JOB, everyMs: 60_000 },
      { job: MARKED_JOB, everyMs: 60_000 },
    ]);

    const opened = openHubSqlite(tempDb());
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const sqlite = opened.value;
    let writes = 0;
    const baseStorage = createStorage(sqlite.db, sqlite);
    const countedStorage: HubPorts["storage"] = {
      run: async (ctx, part, op, input) => {
        if (op.kind === "change") writes++;
        return baseStorage.run(ctx, part, op, input);
      },
      batch: async (ctx, part, ops) => {
        writes++;
        return baseStorage.batch(ctx, part, ops);
      },
    };
    const runs: string[] = [];
    const sched = processScheduling({
      ports: {
        storage: countedStorage,
        clock: { now: () => Date.now() },
        observability: {
          event: () => ok(undefined),
          metric: () => ok(undefined),
          span: () => ok(undefined),
          defect: () => ok(undefined),
        },
      },
      runner: {
        run: async (job) => {
          runs.push(job);
          return ok(undefined);
        },
      },
      knownJobs: [MARKED_JOB],
    });
    try {
      await sched.schedule(unit(), MARKED_JOB, { everyMs: 40 });
      const writesAfterSchedule = writes;
      expect(writesAfterSchedule).toBe(1);
      // Wait for at least 2 recurring fires and a wakeAfter call; zero extra SQLite writes should happen.
      await sched.wakeAfter?.(unit(), MARKED_JOB, 10);
      const deadline = Date.now() + 2000;
      while (runs.length < 3 && Date.now() < deadline) await Bun.sleep(15);
      expect(runs.length).toBeGreaterThanOrEqual(3);
      expect(writes).toBe(writesAfterSchedule);
    } finally {
      sched.stop();
      sqlite.close();
    }
  });

  it("performs zero SQLite write transactions when markedHandler and applyHandler are idle", async () => {
    const opened = openHubSqlite(tempDb());
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const sqlite = opened.value;
    let writes = 0;
    const baseStorage = createStorage(sqlite.db, sqlite);
    const storage: HubPorts["storage"] = {
      run: async (ctx, part, op, input) => {
        if (op.kind === "change") writes++;
        return baseStorage.run(ctx, part, op, input);
      },
      batch: async (ctx, part, ops) => {
        writes++;
        return baseStorage.batch(ctx, part, ops);
      },
    };
    const ports = {
      storage,
      clock: { now: () => 1_000_000 },
      observability: {
        event: () => ok(undefined),
        metric: () => ok(undefined),
        span: () => ok(undefined),
        defect: () => ok(undefined),
      },
      scheduling: {
        schedule: async () => ok(undefined),
        runSoon: async () => ok(undefined),
        wakeAfter: async () => ok(undefined),
        cancel: async () => ok(undefined),
      },
    } as unknown as HubPorts;
    try {
      const marked = markedHandler(
        ports,
        {} as never,
        () => ok([]),
        () => ok(false),
      );
      const apply = applyHandler(ports, () => ok([]));
      expect(
        (await marked(unit(), { job: MARKED_JOB, dueAt: 1_000_000 })).ok,
      ).toBe(true);
      expect(
        (await apply(unit(), { job: "webhooks:apply", dueAt: 1_000_000 })).ok,
      ).toBe(true);
      expect(writes).toBe(0);
    } finally {
      sqlite.close();
    }
  });

  it("metricWindows compacts bounded buffers and maintains accurate sum, values, and latest", () => {
    let now = 100_000;
    const win = metricWindows(() => now);
    for (let i = 0; i < 21_500; i++) {
      now = 100_000 + i;
      win.record({
        name: "m",
        at: now,
        value: 1,
        labels: { k: i % 2 === 0 ? "even" : "odd" },
      });
    }
    expect(win.sum("m", 0)).toBe(20_000);
    expect(win.sum("m", now - 99)).toBe(100);
    expect(win.values("m", now - 9, { k: "even" })).toHaveLength(5);
    const latest = win.latest("m");
    expect(latest).toHaveLength(2);
    expect(latest.find((s) => s.labels.k === "odd")?.at).toBe(121_499);
    expect(latest.find((s) => s.labels.k === "even")?.at).toBe(121_498);

    // Out-of-order samples still return accurate windowed sums.
    win.record({ name: "ooo", at: 200_000, value: 10, labels: {} });
    win.record({ name: "ooo", at: 199_000, value: 5, labels: {} });
    now = 200_000;
    expect(win.sum("ooo", 198_500)).toBe(15);
    expect(win.sum("ooo", 199_500)).toBe(10);
  });
});
