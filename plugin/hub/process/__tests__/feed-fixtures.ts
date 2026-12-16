/**
 * Shared fixtures for the hub source feed tests: temp directories, open
 * databases and running hubs to clean up, sample line bodies and health
 * reports, and host enrollment into a throwaway hub database.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateHealth, type HealthReport } from "../../core/health.ts";
import { loadIdentity } from "../../core/host-enrollment.ts";
import {
  approveJoin,
  openJoin,
  redeemJoin,
} from "../../core/host-operations.ts";
import { metricWindows } from "../../core/metric-windows.ts";
import { DIRECTORY_PARTITION } from "../../core/partitions.ts";
import { runUnit } from "../../core/unit.ts";
import type { createStorage } from "../../storage/storage.ts";
import { fakePorts } from "../../core/__tests__/fake-ports.ts";
import type { RunningHub } from "../serve.ts";
import type { HubSqlite } from "../sqlite.ts";

const tempDirs: string[] = [];
const openedDbs: HubSqlite[] = [];
const runningHubs: Array<{ stop: AbortController; hub: RunningHub }> = [];

/** Create a temp directory this test file removes after each test. */
export function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Have the test file close this database after the current test. */
export function trackDb(db: HubSqlite): void {
  openedDbs.push(db);
}

/** Have the test file stop this hub after the current test. */
export function trackHub(stop: AbortController, hub: RunningHub): void {
  runningHubs.push({ stop, hub });
}

/** Stop tracked hubs, close tracked databases and remove temp directories. */
export async function cleanupFeedFixtures(): Promise<void> {
  for (const entry of runningHubs.splice(0)) {
    entry.stop.abort("test done");
    await entry.hub.stopped;
  }
  for (const db of openedDbs.splice(0)) db.close();
  for (const dir of tempDirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
}

export function sampleLineBody(
  repo: string,
  runId: string,
  targetCount: number,
  extraTitle = "Fix widget rendering",
) {
  const needs = [];
  const queue: unknown[] = [];
  const ready: unknown[] = [];
  const sessions: unknown[] = [];
  for (let i = 1; i <= targetCount; i++) {
    const pr = i;
    needs.push({
      cause: "parked",
      stage: "rearm",
      repo,
      target: `PR #${pr}`,
      pr,
      item: null,
      url: `https://github.com/${repo}/pull/${pr}`,
      title: `${extraTitle} #${pr}`,
      since: "2026-12-09T10:00:00.000Z",
      reason: `parked on decision ${pr}`,
      decisions: [],
      notified: null,
      workspaces: [],
    });
  }
  return {
    runId,
    startedAt: "2026-12-09T10:00:00.000Z",
    finishedAt: "2026-12-09T10:00:05.000Z",
    plugin: "0.397.1",
    exitStatus: 0,
    repo: {
      slug: repo,
      path: `/repos/${repo}`,
      stages: ["drive", "pickup"],
      refused: null,
      failedReads: [],
      notes: [],
    },
    sessions,
    needs,
    queue,
    ready,
    carried: [],
    parks: [],
    settled: [],
    answeredHolds: [],
  };
}

export function sampleHealth(
  nowMs: number,
  hosts: readonly string[],
): HealthReport {
  return evaluateHealth({
    now: nowMs,
    since: nowMs - 60_000,
    jobs: [],
    hosts: hosts.map((host) => ({
      host,
      lastReportAt: nowMs - 5_000,
      cadenceMs: 120_000,
      graceMs: 60_000,
    })),
    sources: [{ source: "github", lastAt: nowMs - 2_000 }],
    sinks: [],
    windows: metricWindows(() => nowMs),
    budgets: [],
    spend: [],
    walks: [],
  });
}

export async function enrollHost(
  storage: ReturnType<typeof createStorage>,
  host: string,
  name: string,
  repositories: string[],
  now: number,
) {
  const ports = { ...fakePorts(), storage, clock: { now: () => now } };
  const code = `AB${host.slice(0, 6).toUpperCase()}`
    .replace(/[^A-Z2-9]/g, "A")
    .slice(0, 8);
  await runUnit(
    ports,
    { name: "test:enroll", timeoutMs: 5_000 },
    async (ctx) => {
      const id = await loadIdentity(storage, ctx);
      if (!id.ok) return id;
      const req = {
        name,
        user: "runner",
        machineId: `m-${host}`,
        version: "0.397.1",
        releaseAt: now,
        publicKey: `pk-${host}`,
        repositories,
        queues: [],
      };
      const opened = await storage.run(ctx, DIRECTORY_PARTITION, openJoin, {
        code,
        pollHash: `poll-${host}`,
        address: "127.0.0.1",
        request: req,
        expiresAt: now + 600_000,
      });
      if (!opened.ok) return opened;
      const grantToken = `grant-${host}`;
      const approved = await storage.run(
        ctx,
        DIRECTORY_PARTITION,
        approveJoin,
        {
          code,
          now,
          actor: "admin",
          grant: grantToken,
          refused: false,
          scope: { repositories, queues: [] },
          fingerprint: id.value.fingerprint,
        },
      );
      if (!approved.ok) return approved;
      return storage.run(ctx, DIRECTORY_PARTITION, redeemJoin, {
        code,
        now,
        grant: grantToken,
        host,
        request: req,
        scope: { repositories, queues: [] },
        credentialHash: `cred-${host}`,
        watchHash: `watch-${host}`,
        expiresAt: now + 90 * 86_400_000,
      });
    },
  );
}
