/**
 * End-to-end tests for the hub's source feed (`/feed`), per-partition
 * projections, viewer grants with audit, multi-host folding, Unix socket
 * isolation and the 5-host / 500-target snapshot p95 latency budget
 * ([issue #1470](https://github.com/jig-harness/jig/issues/1470)).
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { systemClock } from "../../../shared/clock.ts";
import {
  foldHubSnapshot,
  FOLD_VERSION,
  type FeedHostInfo,
  type HostRepoProjection,
} from "../../core/feed-fold.ts";
import { feedRoute } from "../../core/feed-routes.ts";
import {
  readViewerGrants,
  syncViewerGrants,
} from "../../core/feed-operations.ts";
import { evaluateHealth, type HealthReport } from "../../core/health.ts";
import { loadIdentity } from "../../core/host-enrollment.ts";
import {
  approveJoin,
  openJoin,
  redeemJoin,
  writeReport,
} from "../../core/host-operations.ts";
import { metricWindows } from "../../core/metric-windows.ts";
import { DIRECTORY_PARTITION, hostPartition } from "../../core/partitions.ts";
import { runUnit } from "../../core/unit.ts";
import { createStorage } from "../../storage/storage.ts";
import { fakePorts } from "../../core/__tests__/fake-ports.ts";
import { VIEWER_HEADER } from "../listeners.ts";
import { startHub, type RunningHub } from "../serve.ts";
import { parseHubSettings } from "../settings.ts";
import { openHubSqlite, type HubSqlite } from "../sqlite.ts";
import { DATABASE_FILE } from "../backup.ts";

const tempDirs: string[] = [];
const openedDbs: HubSqlite[] = [];
const runningHubs: Array<{ stop: AbortController; hub: RunningHub }> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const entry of runningHubs.splice(0)) {
    entry.stop.abort("test done");
    await entry.hub.stopped;
  }
  for (const db of openedDbs.splice(0)) db.close();
  for (const dir of tempDirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function sampleLineBody(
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

function sampleHealth(nowMs: number, hosts: readonly string[]): HealthReport {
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

async function enrollHost(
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

describe("hub source feed (/feed), projections, grants and performance", () => {
  test("parses feed.grants and rejects invalid grant entries", () => {
    const valid = parseHubSettings(
      [
        "feed:",
        "  grants:",
        "    Alice@Example.com: all",
        "    bob@example.com: [Acme/Widgets, acme/docs]",
      ].join("\n"),
      "/tmp/settings.yaml",
    );
    expect(valid.ok).toBe(true);
    if (!valid.ok) return;
    expect(valid.value.feedGrants).toEqual([
      { viewer: "alice@example.com", repositories: "all" },
      {
        viewer: "bob@example.com",
        repositories: ["acme/docs", "acme/widgets"],
      },
    ]);

    const bad = parseHubSettings(
      ["feed:", "  grants:", "    bob@example.com: [not-a-slug]"].join("\n"),
      "/tmp/settings.yaml",
    );
    expect(bad.ok).toBe(false);
  });

  test("records viewer grant additions, edits and removals in hub_enrollment_audit", async () => {
    const dir = makeTempDir("jig-feed-audit-");
    const opened = openHubSqlite(join(dir, DATABASE_FILE));
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    openedDbs.push(opened.value);
    const storage = createStorage(opened.value.db, opened.value);
    const now = 1_800_000_000_000;
    const ports = { ...fakePorts(), storage, clock: { now: () => now } };

    // First sync: add two grants.
    const r1 = await runUnit(ports, { name: "t1", timeoutMs: 5_000 }, (ctx) =>
      storage.run(ctx, DIRECTORY_PARTITION, syncViewerGrants, {
        grants: [
          { viewer: "alice@example.com", repositories: "all" },
          { viewer: "bob@example.com", repositories: ["acme/a"] },
        ],
        actor: "jig-hub",
        now,
      }),
    );
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    expect(r1.value.changes.map((c) => `${c.viewer}:${c.event}`)).toEqual([
      "alice@example.com:viewer-grant-added",
      "bob@example.com:viewer-grant-added",
    ]);

    // Second sync with identical grants: idempotent, zero new audit rows.
    const r2 = await runUnit(ports, { name: "t2", timeoutMs: 5_000 }, (ctx) =>
      storage.run(ctx, DIRECTORY_PARTITION, syncViewerGrants, {
        grants: [
          { viewer: "alice@example.com", repositories: "all" },
          { viewer: "bob@example.com", repositories: ["acme/a"] },
        ],
        actor: "jig-hub",
        now: now + 1_000,
      }),
    );
    expect(r2.ok && r2.value.changes.length === 0).toBe(true);

    // Third sync: update bob, remove alice.
    const r3 = await runUnit(ports, { name: "t3", timeoutMs: 5_000 }, (ctx) =>
      storage.run(ctx, DIRECTORY_PARTITION, syncViewerGrants, {
        grants: [
          { viewer: "bob@example.com", repositories: ["acme/a", "acme/b"] },
        ],
        actor: "jig-hub",
        now: now + 2_000,
      }),
    );
    expect(r3.ok).toBe(true);
    if (!r3.ok) return;
    expect(r3.value.changes.map((c) => `${c.viewer}:${c.event}`)).toEqual([
      "alice@example.com:viewer-grant-removed",
      "bob@example.com:viewer-grant-updated",
    ]);

    const stored = await runUnit(
      ports,
      { name: "t4", timeoutMs: 5_000 },
      (ctx) => storage.run(ctx, DIRECTORY_PARTITION, readViewerGrants, {}),
    );
    expect(stored.ok).toBe(true);
    if (!stored.ok) return;
    expect(stored.value).toEqual([
      { viewer: "bob@example.com", repositories: ["acme/a", "acme/b"] },
    ]);

    const auditRows = opened.value.client
      .query(
        "SELECT subject, event, actor FROM hub_enrollment_audit ORDER BY occurred_at, subject",
      )
      .all() as Array<{ subject: string; event: string; actor: string }>;
    expect(auditRows).toEqual([
      {
        subject: "alice@example.com",
        event: "viewer-grant-added",
        actor: "jig-hub",
      },
      {
        subject: "bob@example.com",
        event: "viewer-grant-added",
        actor: "jig-hub",
      },
      {
        subject: "alice@example.com",
        event: "viewer-grant-removed",
        actor: "jig-hub",
      },
      {
        subject: "bob@example.com",
        event: "viewer-grant-updated",
        actor: "jig-hub",
      },
    ]);
  });

  test("serves /feed on Unix socket with viewer grant filtering, changes, log.rows, receipt.get, thread.get, and rejects on webhook listener", async () => {
    const dir = makeTempDir("jig-feed-e2e-");
    const dbDir = join(dir, "data");
    const sockPath = join(dir, "feed.sock");
    const settingsPath = join(dir, "settings.yaml");
    mkdirSync(dbDir, { mode: 0o700 });
    writeFileSync(
      settingsPath,
      [
        "user: jig-hub",
        `database: ${dbDir}`,
        "host:",
        "  listen: [127.0.0.1:0]",
        "webhooks:",
        "  listen: 127.0.0.1:0",
        "feed:",
        `  socket: ${sockPath}`,
        "  grants:",
        "    alice@example.com: all",
        "    bob@example.com: [acme/alpha]",
      ].join("\n"),
      { mode: 0o600 },
    );
    chmodSync(settingsPath, 0o600);
    const parsed = parseHubSettings(
      await Bun.file(settingsPath).text(),
      settingsPath,
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    // Seed two hosts into the hub database before starting serve.
    const now = systemClock.now();
    const seed = openHubSqlite(join(dbDir, DATABASE_FILE));
    expect(seed.ok).toBe(true);
    if (!seed.ok) return;
    const storage = createStorage(seed.value.db, seed.value);
    const hostA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const hostB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    await enrollHost(
      storage,
      hostA,
      "alpha-host",
      ["acme/alpha", "acme/secret"],
      now,
    );
    await enrollHost(storage, hostB, "beta-host", ["acme/beta"], now);

    const ports = { ...fakePorts(), storage, clock: { now: () => now } };
    await runUnit(
      ports,
      { name: "seed:reports", timeoutMs: 5_000 },
      async (ctx) => {
        await storage.run(ctx, hostPartition(hostA), writeReport, {
          incarnation: "inc-a",
          now,
          records: [
            {
              repository: "acme/alpha",
              kind: "line",
              key: "latest",
              generation: 0,
              revision: 1,
              body: sampleLineBody(
                "acme/alpha",
                "run-a1",
                1,
                "<script>alert(1)</script> alpha",
              ),
            },
            {
              repository: "acme/secret",
              kind: "line",
              key: "latest",
              generation: 0,
              revision: 2,
              body: sampleLineBody("acme/secret", "run-a1", 1, "Top Secret"),
            },
            {
              repository: "acme/alpha",
              kind: "outcome",
              key: "out-a1",
              generation: 0,
              revision: 3,
              body: {
                kind: "ended",
                key: "out-a1",
                at: "2026-12-09T10:00:05.000Z",
                repo: "acme/alpha",
                stage: "drive",
                target: "PR #1",
                record: "rec-1",
                account: "acct-1",
                model: "sonnet",
                durationMs: 1200,
                rounds: 1,
                class: "converged",
                reason: "all green",
              },
            },
            {
              repository: "acme/secret",
              kind: "outcome",
              key: "out-s1",
              generation: 0,
              revision: 4,
              body: {
                kind: "ended",
                key: "out-s1",
                at: "2026-12-09T10:00:05.000Z",
                repo: "acme/secret",
                stage: "drive",
                target: "PR #9",
                record: "rec-s",
                account: "acct-1",
                model: "sonnet",
                durationMs: 1200,
                rounds: 1,
                class: "converged",
                reason: "secret",
              },
            },
            {
              repository: "acme/alpha",
              kind: "receipt",
              key: "run-a1",
              generation: 0,
              revision: 5,
              body: {
                runId: "run-a1",
                startedAt: "2026-12-09T10:00:00.000Z",
                finishedAt: "2026-12-09T10:00:05.000Z",
                completed: true,
                apply: true,
                exitStatus: 0,
                repo: { slug: "acme/alpha" },
              },
            },
            {
              repository: "acme/secret",
              kind: "receipt",
              key: "run-a1",
              generation: 0,
              revision: 6,
              body: {
                runId: "run-a1",
                startedAt: "2026-12-09T10:00:00.000Z",
                finishedAt: "2026-12-09T10:00:05.000Z",
                completed: true,
                apply: true,
                exitStatus: 0,
                repo: { slug: "acme/secret" },
              },
            },
            {
              repository: "acme/alpha",
              kind: "correspondence",
              key: JSON.stringify([1, 42]),
              generation: 0,
              revision: 7,
              body: {
                pr: 1,
                id: 42,
                body: "<img src=x onerror=alert(1)> hello",
                author: "reviewer",
                association: "MEMBER",
                createdAt: "2026-12-09T10:00:01.000Z",
                updatedAt: "2026-12-09T10:00:01.000Z",
                url: "https://github.com/acme/alpha/pull/1#issuecomment-42",
              },
            },
          ],
        });
        await storage.run(ctx, hostPartition(hostA), writeReport, {
          incarnation: "inc-a",
          now: now + 1,
          records: ["out-s2", "out-s3"].map((key, index) => ({
            repository: "acme/secret",
            kind: "outcome",
            key,
            generation: 0,
            revision: 8 + index,
            body: { kind: "ended", repo: "acme/secret", reason: "secret" },
          })),
        });
        return storage.run(ctx, hostPartition(hostB), writeReport, {
          incarnation: "inc-b",
          now,
          records: [
            {
              repository: "acme/beta",
              kind: "line",
              key: "latest",
              generation: 0,
              revision: 1,
              body: sampleLineBody("acme/beta", "run-b1", 1, "Beta change"),
            },
          ],
        });
      },
    );
    seed.value.close();

    const stop = new AbortController();
    const started = await startHub({
      settings: parsed.value,
      identity: { uid: process.getuid?.() ?? 0 },
      stop: stop.signal,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    runningHubs.push({ stop, hub: started.value });

    const callFeed = async (
      op: string,
      params: Record<string, unknown>,
      headers: Record<string, string>,
    ) => {
      const res = await fetch("http://hub/feed", {
        unix: sockPath,
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ op, params }),
      } as RequestInit);
      return {
        status: res.status,
        body: (await res.json()) as Record<string, unknown>,
      };
    };

    // 1. Missing viewer -> 401; unknown viewer -> 403; conflicting headers -> 403.
    const noViewer = await callFeed("snapshot", {}, {});
    expect(noViewer.status).toBe(401);
    const badViewer = await callFeed(
      "snapshot",
      {},
      { [VIEWER_HEADER]: "mallory@example.com" },
    );
    expect(badViewer.status).toBe(403);
    const conflictViewer = await callFeed(
      "snapshot",
      {},
      {
        "tailscale-user-login": "alice@example.com",
        [VIEWER_HEADER]: "bob@example.com",
      },
    );
    expect(conflictViewer.status).toBe(403);

    // 2. Webhook listener NEVER serves /feed (404).
    const webhookListener = started.value.listeners.find(
      (l) => l.name === "webhook",
    );
    expect(webhookListener).toBeDefined();
    const webhookRes = await fetch(`${webhookListener?.address ?? ""}/feed`, {
      method: "POST",
      headers: { [VIEWER_HEADER]: "alice@example.com" },
      body: JSON.stringify({ op: "snapshot" }),
    });
    expect(webhookRes.status).toBe(404);

    // 3. Alice (`all`) sees BOTH hosts and all 3 repos.
    const aliceSnap = await callFeed(
      "snapshot",
      {},
      { [VIEWER_HEADER]: "alice@example.com" },
    );
    expect(aliceSnap.status).toBe(200);
    expect(aliceSnap.body.ok).toBe(true);
    const aliceVal = aliceSnap.body.value as {
      cursor: string;
      hosts: FeedHostInfo[];
      projections: HostRepoProjection[];
      health: HealthReport;
    };
    expect(aliceVal.hosts.map((h) => h.name).sort()).toEqual([
      "alpha-host",
      "beta-host",
    ]);
    expect(aliceVal.projections.map((p) => p.repository).sort()).toEqual([
      "acme/alpha",
      "acme/beta",
      "acme/secret",
    ]);

    // Folded LineSnapshot stamps every fact with its host and merges Needs you across hosts.
    const folded = foldHubSnapshot({
      hosts: aliceVal.hosts,
      projections: aliceVal.projections,
      health: aliceVal.health,
      nowMs: now,
    });
    expect(folded).not.toBeNull();
    if (folded === null) return;
    expect(folded.needs.length).toBe(3);
    expect(folded.needs.map((n) => `${n.hostName}:${n.repo}`).sort()).toEqual([
      "alpha-host:acme/alpha",
      "alpha-host:acme/secret",
      "beta-host:acme/beta",
    ]);
    expect(folded.hosts?.length).toBe(2);
    expect(folded.hubHealth?.class).toBeDefined();

    // 4. Bob (`[acme/alpha]`) sees ONLY acme/alpha across every operation!
    const bobSnap = await callFeed(
      "snapshot",
      {},
      { [VIEWER_HEADER]: "bob@example.com" },
    );
    expect(bobSnap.status).toBe(200);
    const bobVal = bobSnap.body.value as {
      hosts: FeedHostInfo[];
      projections: HostRepoProjection[];
      health: HealthReport;
    };
    expect(bobVal.hosts.map((h) => h.name)).toEqual(["alpha-host"]);
    expect(bobVal.hosts[0]?.repositories).toEqual(["acme/alpha"]);
    expect(bobVal.projections.map((p) => p.repository)).toEqual(["acme/alpha"]);
    expect(bobVal.health.feeds.some((f) => f.feed === `host:${hostB}`)).toBe(
      false,
    );

    const bobLog = await callFeed(
      "log.rows",
      { fromMs: now - 60_000, toMs: now + 60_000 },
      { [VIEWER_HEADER]: "bob@example.com" },
    );
    expect(bobLog.status).toBe(200);
    const bobRows = (
      bobLog.body.value as { rows: Array<{ repo: string; hostName: string }> }
    ).rows;
    expect(bobRows.map((r) => `${r.hostName}:${r.repo}`)).toEqual([
      "alpha-host:acme/alpha",
    ]);

    // Newer rows of a repository Bob cannot read leave his page whole.
    const newestForBob = await callFeed(
      "log.rows",
      { fromMs: now - 60_000, toMs: now + 60_000, limit: 1 },
      { [VIEWER_HEADER]: "bob@example.com" },
    );
    expect(newestForBob.body.value).toMatchObject({
      rows: [{ repo: "acme/alpha" }],
      total: 1,
      truncated: false,
    });

    const bobReceipt = await callFeed(
      "receipt.get",
      { run: "run-a1" },
      { [VIEWER_HEADER]: "bob@example.com" },
    );
    expect(bobReceipt.status).toBe(200);
    const receiptRepos = (
      bobReceipt.body.value as { repos: Array<{ slug: string }> }
    ).repos;
    expect(receiptRepos.map((r) => r.slug)).toEqual(["acme/alpha"]);

    const bobSecretThread = await callFeed(
      "thread.get",
      { repo: "acme/secret", pr: 1 },
      { [VIEWER_HEADER]: "bob@example.com" },
    );
    expect(bobSecretThread.status).toBe(403);

    const bobAlphaThread = await callFeed(
      "thread.get",
      { repo: "acme/alpha", pr: 1 },
      { [VIEWER_HEADER]: "bob@example.com" },
    );
    expect(bobAlphaThread.status).toBe(200);
    const entries = (
      bobAlphaThread.body.value as {
        entries: Array<{ kind: string; body: string | null }>;
      }
    ).entries;
    expect(
      entries.some(
        (e) => e.kind === "comment" && e.body?.includes("<img src=x"),
      ),
    ).toBe(true);

    // 5. changes(since) returns empty when nothing moved, and reset:true on bogus cursor.
    const unchanged = await callFeed(
      "changes",
      { since: aliceVal.cursor },
      { [VIEWER_HEADER]: "alice@example.com" },
    );
    expect(unchanged.status).toBe(200);
    expect(
      (unchanged.body.value as { reset: boolean; records: unknown[] }).reset,
    ).toBe(false);
    expect(
      (unchanged.body.value as { records: unknown[] }).records.length,
    ).toBe(0);

    // Incremental changes apply the same grant-aware sanitization as snapshot:
    // no ungranted repository, reported-line path, title or account leaks.
    const writer = openHubSqlite(join(dbDir, DATABASE_FILE));
    expect(writer.ok).toBe(true);
    if (writer.ok) {
      openedDbs.push(writer.value);
      const writeStorage = createStorage(writer.value.db, writer.value);
      const writePorts = {
        ...fakePorts(),
        storage: writeStorage,
        clock: { now: () => now },
      };
      await runUnit(
        writePorts,
        { name: "test:changes", timeoutMs: 5_000 },
        async (ctx) => {
          return writeStorage.run(ctx, hostPartition(hostA), writeReport, {
            incarnation: "inc-a",
            now: now + 2,
            records: [
              {
                repository: "acme/alpha",
                kind: "line",
                key: "latest",
                generation: 0,
                revision: 20,
                body: sampleLineBody(
                  "acme/alpha",
                  "run-a2",
                  1,
                  "Changed alpha",
                ),
              },
              {
                repository: "acme/secret",
                kind: "line",
                key: "latest",
                generation: 0,
                revision: 21,
                body: sampleLineBody(
                  "acme/secret",
                  "run-a2",
                  1,
                  "Changed secret",
                ),
              },
              {
                repository: "acme/alpha",
                kind: "outcome",
                key: "out-new",
                generation: 0,
                revision: 22,
                body: {
                  kind: "ended",
                  key: "out-new",
                  at: "2026-12-09T10:02:00.000Z",
                  repo: "acme/alpha",
                  stage: "drive",
                  target: "PR #2",
                  record: "rec-2",
                  account: "acct-1",
                  model: "sonnet",
                  durationMs: 900,
                  rounds: 1,
                  class: "converged",
                  reason: "new",
                },
              },
            ],
          });
        },
      );
      writer.value.close();
    }
    const bobChanged = await callFeed(
      "changes",
      { since: aliceVal.cursor },
      { [VIEWER_HEADER]: "bob@example.com" },
    );
    expect(bobChanged.status).toBe(200);
    const bobChange = bobChanged.body.value as {
      reset: boolean;
      records: Array<{
        repository: string;
        kind: string;
        body: {
          repo?: { slug: string; path: string };
          account?: string | null;
        };
      }>;
      projections: HostRepoProjection[];
    };
    expect(bobChange.reset).toBe(false);
    expect(bobChange.projections.map((p) => p.repository)).toEqual([
      "acme/alpha",
    ]);
    expect(bobChange.projections[0]?.line?.repo.path).toBe("");
    expect(bobChange.records.map((r) => r.repository)).toEqual([
      "acme/alpha",
      "acme/alpha",
    ]);
    const changedText = JSON.stringify(bobChange);
    expect(changedText).not.toContain("acme/secret");
    expect(changedText).not.toContain("Changed secret");
    expect(changedText).not.toContain("/repos/acme/alpha");
    expect(
      bobChange.records.find((r) => r.kind === "line")?.body.repo?.path,
    ).toBe("");
    expect(
      bobChange.records.find((r) => r.kind === "outcome")?.body.account,
    ).toBeNull();

    const badCursor = await callFeed(
      "changes",
      { since: "not-a-cursor" },
      { [VIEWER_HEADER]: "alice@example.com" },
    );
    expect(badCursor.status).toBe(200);
    expect((badCursor.body.value as { reset: boolean }).reset).toBe(true);
  });

  test("rebuilds projections automatically when fold_version is stale and meets <300ms p95 over 5 hosts and 500 targets", async () => {
    const dir = makeTempDir("jig-feed-perf-");
    const opened = openHubSqlite(join(dir, DATABASE_FILE));
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    openedDbs.push(opened.value);
    const storage = createStorage(opened.value.db, opened.value);
    const now = 1_800_000_000_000;
    const ports = { ...fakePorts(), storage, clock: { now: () => now } };

    // Seed 5 hosts × 10 repos × 10 targets = 500 targets!
    const hostIds: string[] = [];
    for (let h = 0; h < 5; h++) {
      const hostId = String(h + 1).repeat(32);
      hostIds.push(hostId);
      const repos = Array.from({ length: 10 }, (_, r) => `org-${h}/repo-${r}`);
      await enrollHost(storage, hostId, `host-${h + 1}`, repos, now);
      await runUnit(
        ports,
        { name: `seed:${h}`, timeoutMs: 10_000 },
        async (ctx) => {
          const records = repos.map((repo, idx) => ({
            repository: repo,
            kind: "line",
            key: "latest",
            generation: 0,
            revision: idx + 1,
            body: sampleLineBody(repo, `run-${h}`, 10),
          }));
          return storage.run(ctx, hostPartition(hostId), writeReport, {
            incarnation: `inc-${h}`,
            now,
            records,
          });
        },
      );
    }

    const handler = feedRoute({
      ports,
      grants: [{ viewer: "alice@example.com", repositories: "all" }],
      version: "0.397.1",
      health: () => sampleHealth(now, hostIds),
    });

    const invokeSnapshot = async () =>
      runUnit(ports, { name: "perf:snapshot", timeoutMs: 5_000 }, (ctx) =>
        handler(ctx, {
          method: "POST",
          path: "/feed",
          query: {},
          credential: null,
          signatureHeaders: {},
          viewer: "alice@example.com",
          body: new TextEncoder().encode(JSON.stringify({ op: "snapshot" })),
          receivedAt: now,
        }),
      );

    // Warm-up call builds the cached per-partition projections.
    const warmup = await invokeSnapshot();
    if (!warmup.ok) console.error("warmup failed:", warmup.failure);
    expect(warmup.ok).toBe(true);
    if (!warmup.ok) return;
    const warmBody = JSON.parse(warmup.value.body) as {
      ok: true;
      value: {
        hosts: FeedHostInfo[];
        projections: HostRepoProjection[];
        health: HealthReport;
      };
    };
    expect(warmBody.value.projections.length).toBe(50);
    const folded = foldHubSnapshot({
      hosts: warmBody.value.hosts,
      projections: warmBody.value.projections,
      health: warmBody.value.health,
      nowMs: now,
    });
    expect(folded?.needs.length).toBe(500);

    // Verify stale fold_version triggers automatic rebuild on next snapshot.
    opened.value.client.run(
      "UPDATE hub_feed_projections SET fold_version = 0 WHERE repository = 'org-0/repo-0'",
    );
    const rebuilt = await invokeSnapshot();
    expect(rebuilt.ok).toBe(true);
    const versionRow = opened.value.client
      .query(
        "SELECT fold_version FROM hub_feed_projections WHERE repository = 'org-0/repo-0'",
      )
      .get() as { fold_version: number };
    expect(versionRow.fold_version).toBe(FOLD_VERSION);

    // Measure 25 consecutive snapshot calls and assert p95 < 300 ms!
    const durations: number[] = [];
    for (let i = 0; i < 25; i++) {
      const start = performance.now();
      const res = await invokeSnapshot();
      const elapsed = performance.now() - start;
      expect(res.ok && res.value.status === 200).toBe(true);
      durations.push(elapsed);
    }
    durations.sort((a, b) => a - b);
    const p95 = durations[Math.ceil(durations.length * 0.95) - 1] ?? Infinity;
    expect(p95).toBeLessThan(300);
  });

  test("filters spend-against-host health thresholds by viewer grant and clears stale projections on new incarnation", async () => {
    const dir = makeTempDir("jig-feed-iso-");
    const opened = openHubSqlite(join(dir, DATABASE_FILE));
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    openedDbs.push(opened.value);
    const storage = createStorage(opened.value.db, opened.value);
    const now = 1_800_000_000_000;
    const ports = { ...fakePorts(), storage, clock: { now: () => now } };

    const hostId = "33333333333333333333333333333333";
    await enrollHost(
      storage,
      hostId,
      "iso-host",
      ["acme/alpha", "acme/secret"],
      now,
    );
    await runUnit(ports, { name: "seed:iso", timeoutMs: 5_000 }, (ctx) =>
      storage.run(ctx, hostPartition(hostId), writeReport, {
        incarnation: "inc-1",
        now,
        records: [
          {
            repository: "acme/alpha",
            kind: "line",
            key: "latest",
            generation: 0,
            revision: 1,
            body: sampleLineBody("acme/alpha", "run-1", 1),
          },
          {
            repository: "acme/secret",
            kind: "line",
            key: "latest",
            generation: 0,
            revision: 2,
            body: sampleLineBody("acme/secret", "run-1", 1),
          },
        ],
      }),
    );

    const healthWithSpend = (): HealthReport => ({
      ...sampleHealth(now, [hostId]),
      class: "red",
      thresholds: [
        {
          signal: "spend-against-host:acme/alpha",
          class: "green",
          value: 0.2,
          unit: "ratio",
          direction: "above",
          degraded: 0.8,
          red: 1,
        },
        {
          signal: "spend-against-host:acme/secret",
          class: "red",
          value: 1.4,
          unit: "ratio",
          direction: "above",
          degraded: 0.8,
          red: 1,
        },
      ],
    });

    const handler = feedRoute({
      ports,
      grants: [
        { viewer: "alice@example.com", repositories: "all" },
        { viewer: "bob@example.com", repositories: ["acme/alpha"] },
      ],
      version: "0.397.1",
      health: healthWithSpend,
    });

    const snapAs = (viewer: string) =>
      runUnit(ports, { name: `snap:${viewer}`, timeoutMs: 5_000 }, (ctx) =>
        handler(ctx, {
          method: "POST",
          path: "/feed",
          query: {},
          credential: null,
          signatureHeaders: {},
          viewer,
          body: new TextEncoder().encode(JSON.stringify({ op: "snapshot" })),
          receivedAt: now,
        }),
      );

    // Bob does not see acme/secret's threshold, and its red state does not turn Bob's hub class red.
    const bobSnap = await snapAs("bob@example.com");
    expect(bobSnap.ok).toBe(true);
    if (!bobSnap.ok) return;
    const bobBody = JSON.parse(bobSnap.value.body) as {
      ok: true;
      value: { health: HealthReport; projections: HostRepoProjection[] };
    };
    expect(bobBody.value.health.thresholds.map((t) => t.signal)).toEqual([
      "spend-against-host:acme/alpha",
    ]);
    expect(bobBody.value.health.class).toBe("green");

    // Alice warms projections for inc-1 (both repos present).
    const aliceInc1 = await snapAs("alice@example.com");
    expect(aliceInc1.ok).toBe(true);

    // Host starts a fresh incarnation reporting ONLY acme/alpha; stale acme/secret line from inc-1 must vanish.
    await runUnit(ports, { name: "seed:inc2", timeoutMs: 5_000 }, (ctx) =>
      storage.run(ctx, hostPartition(hostId), writeReport, {
        incarnation: "inc-2",
        now: now + 1_000,
        records: [
          {
            repository: "acme/alpha",
            kind: "line",
            key: "latest",
            generation: 0,
            revision: 1,
            body: sampleLineBody("acme/alpha", "run-2", 1),
          },
        ],
      }),
    );

    const aliceInc2 = await snapAs("alice@example.com");
    expect(aliceInc2.ok).toBe(true);
    if (!aliceInc2.ok) return;
    const inc2Body = JSON.parse(aliceInc2.value.body) as {
      ok: true;
      value: { projections: HostRepoProjection[] };
    };
    const secretProj = inc2Body.value.projections.find(
      (p) => p.repository === "acme/secret",
    );
    expect(secretProj?.incarnation).toBe("inc-2");
    expect(secretProj?.line).toBeNull();
  });
});
