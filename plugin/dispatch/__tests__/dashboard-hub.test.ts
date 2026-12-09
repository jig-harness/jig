/**
 * Integration tests for a hub-sourced dispatch dashboard:
 * `dashboard.hub` config validation, `readerSettings` stability, and an
 * end-to-end hub -> `/feed` Unix socket -> `serveDashboard({ hub })` flow
 * with per-viewer grant enforcement and multi-host stamping.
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
import { systemClock } from "../../shared/clock.ts";
import { isoFromMs } from "../../shared/time.ts";
import { loadIdentity } from "../../hub/core/host-enrollment.ts";
import {
  approveJoin,
  openJoin,
  redeemJoin,
  writeReport,
} from "../../hub/core/host-operations.ts";
import {
  DIRECTORY_PARTITION,
  hostPartition,
} from "../../hub/core/partitions.ts";
import { runUnit } from "../../hub/core/unit.ts";
import { fakePorts } from "../../hub/core/__tests__/fake-ports.ts";
import { DATABASE_FILE } from "../../hub/process/backup.ts";
import { startHub, type RunningHub } from "../../hub/process/serve.ts";
import { parseHubSettings } from "../../hub/process/settings.ts";
import { openHubSqlite } from "../../hub/process/sqlite.ts";
import { createStorage } from "../../hub/storage/storage.ts";
import { serveDashboard, type Dashboard } from "../dashboard.ts";
import { readerSettings } from "../dashboard-reader.ts";
import { dashboardSettings } from "../lib/dashboard-config.ts";
import type {
  Answer,
  RowsAnswer,
  StateAnswer,
} from "../lib/dashboard-contract.ts";

const tempDirs: string[] = [];
const dashboards: Dashboard[] = [];
const hubs: Array<{ stop: AbortController; hub: RunningHub }> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dash of dashboards.splice(0)) dash.stop();
  for (const entry of hubs.splice(0)) {
    entry.stop.abort("test done");
    await entry.hub.stopped;
  }
  for (const dir of tempDirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function linePayload(repo: string, runId: string, pr: number, title: string) {
  return {
    runId,
    startedAt: "2026-12-09T12:00:00.000Z",
    finishedAt: "2026-12-09T12:00:04.000Z",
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
    sessions: [],
    needs: [
      {
        cause: "parked",
        stage: "rearm",
        repo,
        target: `PR #${pr}`,
        pr,
        item: null,
        url: `https://github.com/${repo}/pull/${pr}`,
        title,
        since: "2026-12-09T12:00:00.000Z",
        reason: "needs a decision",
        decisions: [],
        notified: null,
        workspaces: [],
      },
    ],
    queue: [],
    ready: [],
    carried: [],
    parks: [],
    settled: [],
    answeredHolds: [],
  };
}

describe("dashboard.hub config and hub-sourced dashboard server", () => {
  test("validates dashboard.hub settings and preserves readerSettings fingerprint when absent", () => {
    const goodSock = dashboardSettings({
      listen: "127.0.0.1:8765",
      hub: { socket: "/tmp/hub-feed.sock", viewer: "Alice@Example.com" },
    });
    expect(goodSock.ok).toBe(true);
    if (!goodSock.ok) return;
    expect(goodSock.value.dashboardHub).toEqual({
      socket: "/tmp/hub-feed.sock",
      viewer: "alice@example.com",
    });

    const goodHttps = dashboardSettings({
      listen: "127.0.0.1:8765",
      hub: { url: "https://hub.tailnet.ts.net/feed" },
    });
    expect(goodHttps.ok).toBe(true);

    // Plain http to non-loopback is refused.
    const badHttp = dashboardSettings({
      listen: "127.0.0.1:8765",
      hub: { url: "http://10.0.0.5:7463/feed" },
    });
    expect(badHttp.ok).toBe(false);

    // Trailing query or fragment marker is refused.
    const badQuery = dashboardSettings({
      listen: "127.0.0.1:8765",
      hub: { url: "https://hub.tailnet.ts.net/feed?" },
    });
    expect(badQuery.ok).toBe(false);

    // Static dashboard.hub.viewer cannot be combined with require_token: false.
    const badTokenlessViewer = dashboardSettings({
      listen: "127.0.0.1:8765",
      require_token: false,
      hub: { socket: "/tmp/hub-feed.sock", viewer: "alice@example.com" },
    });
    expect(badTokenlessViewer.ok).toBe(false);

    // Combining dashboard.acts with dashboard.hub is refused.
    const badActs = dashboardSettings({
      listen: "127.0.0.1:8765",
      socket: "/tmp/dash.sock",
      front: "https://hub.tailnet.ts.net/",
      acts: { logins: ["alice@example.com"] },
      hub: { socket: "/tmp/hub-feed.sock" },
    });
    expect(badActs.ok).toBe(false);

    const listen = { host: "127.0.0.1", port: 8765 };
    const withoutHub = readerSettings(listen, true, [], null, null);
    expect(readerSettings(listen, true, [], null, null, null)).toBe(withoutHub);
    expect(
      readerSettings(listen, true, [], null, null, {
        socket: "/tmp/hub-feed.sock",
      }),
    ).not.toBe(withoutHub);
  });

  test("serves two hosts through the hub with per-viewer grant filtering on the front socket and zero local state DB", async () => {
    const dir = makeTempDir("jig-dash-hub-");
    const dbDir = join(dir, "hub-data");
    const hubSock = join(dir, "hub-feed.sock");
    const dashSock = join(dir, "dash.sock");
    const emptyStateDir = join(dir, "no-local-dispatch");
    const settingsPath = join(dir, "settings.yaml");
    mkdirSync(dbDir, { mode: 0o700 });
    mkdirSync(emptyStateDir, { mode: 0o700 });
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
        `  socket: ${hubSock}`,
        "  grants:",
        "    alice@example.com: all",
        "    bob@example.com: [acme/one]",
      ].join("\n"),
      { mode: 0o600 },
    );
    chmodSync(settingsPath, 0o600);
    const settings = parseHubSettings(
      await Bun.file(settingsPath).text(),
      settingsPath,
    );
    expect(settings.ok).toBe(true);
    if (!settings.ok) return;

    const now = systemClock.now();
    const sqlite = openHubSqlite(join(dbDir, DATABASE_FILE));
    expect(sqlite.ok).toBe(true);
    if (!sqlite.ok) return;
    const storage = createStorage(sqlite.value.db, sqlite.value);
    const ports = { ...fakePorts(), storage, clock: { now: () => now } };

    const host1 = "11111111111111111111111111111111";
    const host2 = "22222222222222222222222222222222";
    await runUnit(ports, { name: "seed", timeoutMs: 5_000 }, async (ctx) => {
      const id = await loadIdentity(storage, ctx);
      if (!id.ok) return id;
      for (const [host, name, repos, code] of [
        [host1, "worker-east", ["acme/one"], "AAA22222"],
        [host2, "worker-west", ["acme/two"], "BBB33333"],
      ] as const) {
        const req = {
          name,
          user: "runner",
          machineId: `m-${host}`,
          version: "0.397.1",
          releaseAt: now,
          publicKey: `pk-${host}`,
          repositories: [...repos],
          queues: [],
        };
        await storage.run(ctx, DIRECTORY_PARTITION, openJoin, {
          code,
          pollHash: `poll-${host}`,
          address: "127.0.0.1",
          request: req,
          expiresAt: now + 600_000,
        });
        await storage.run(ctx, DIRECTORY_PARTITION, approveJoin, {
          code,
          now,
          actor: "admin",
          grant: `g-${host}`,
          refused: false,
          scope: { repositories: [...repos], queues: [] },
          fingerprint: id.value.fingerprint,
        });
        await storage.run(ctx, DIRECTORY_PARTITION, redeemJoin, {
          code,
          now,
          grant: `g-${host}`,
          host,
          request: req,
          scope: { repositories: [...repos], queues: [] },
          credentialHash: `c-${host}`,
          watchHash: `w-${host}`,
          expiresAt: now + 90 * 86_400_000,
        });
      }
      await storage.run(ctx, hostPartition(host1), writeReport, {
        incarnation: "inc-1",
        now,
        records: [
          {
            repository: "acme/one",
            kind: "line",
            key: "latest",
            generation: 0,
            revision: 1,
            body: linePayload("acme/one", "run-1", 11, "East PR"),
          },
          {
            repository: "acme/one",
            kind: "outcome",
            key: "out-1",
            generation: 0,
            revision: 2,
            body: {
              kind: "ended",
              key: "out-1",
              at: isoFromMs(now - 60_000),
              repo: "acme/one",
              stage: "drive",
              target: "PR #11",
              record: "rec-1",
              account: "acct",
              model: "sonnet",
              durationMs: 900,
              rounds: 1,
              class: "converged",
              reason: "ok",
            },
          },
          {
            repository: "acme/one",
            kind: "receipt",
            key: "run-1",
            generation: 0,
            revision: 3,
            body: {
              runId: "run-1",
              startedAt: "2026-12-09T12:00:00.000Z",
              finishedAt: "2026-12-09T12:00:04.000Z",
              completed: true,
              apply: true,
              exitStatus: 0,
              repo: { slug: "acme/one" },
            },
          },
        ],
      });
      return storage.run(ctx, hostPartition(host2), writeReport, {
        incarnation: "inc-2",
        now,
        records: [
          {
            repository: "acme/two",
            kind: "line",
            key: "latest",
            generation: 0,
            revision: 1,
            body: linePayload("acme/two", "run-2", 22, "West PR"),
          },
        ],
      });
    });
    sqlite.value.close();

    const stop = new AbortController();
    const started = await startHub({
      settings: settings.value,
      identity: { uid: process.getuid?.() ?? 0 },
      stop: stop.signal,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    hubs.push({ stop, hub: started.value });

    // Static viewer with token: null is refused at startup too.
    expect(() =>
      serveDashboard({
        listen: { host: "127.0.0.1", port: 0 },
        token: null,
        root: emptyStateDir,
        hub: { socket: hubSock, viewer: "alice@example.com" },
        now: () => now,
      }),
    ).toThrow(/require_token|token protection/u);

    const dash = serveDashboard({
      listen: { host: "127.0.0.1", port: 0 },
      root: emptyStateDir,
      socket: dashSock,
      hub: { socket: hubSock, viewer: "alice@example.com" },
      now: () => now,
    });
    dashboards.push(dash);

    // 1. Token-protected loopback TCP uses configured viewer (`alice@example.com`) and sees both hosts.
    const dashUrl = new URL(dash.url);
    const token = dashUrl.searchParams.get("token");
    expect(token).toBeTruthy();
    const stateRes = await fetch(
      `${dashUrl.origin}/state?token=${encodeURIComponent(token ?? "")}`,
    );
    expect(stateRes.status).toBe(200);
    const state = (await stateRes.json()) as Answer<StateAnswer>;
    expect(state.ok).toBe(true);
    if (!state.ok) return;
    expect(state.value.line?.hosts?.map((h) => h.name).sort()).toEqual([
      "worker-east",
      "worker-west",
    ]);
    expect(state.value.line?.hubHealth?.class).toBeDefined();
    expect(
      state.value.line?.needs
        .map((n) => `${n.hostName}:${n.repo}:${n.target}`)
        .sort(),
    ).toEqual(["worker-east:acme/one:PR #11", "worker-west:acme/two:PR #22"]);

    // 2. Private Unix socket forwards per-request Tailscale-User-Login:
    //    Bob sees ONLY acme/one and worker-east; missing header -> 401; mallory -> 403.
    const bobRes = await fetch("http://dashboard/state", {
      unix: dashSock,
      headers: { "tailscale-user-login": "bob@example.com" },
    } as RequestInit);
    expect(bobRes.status).toBe(200);
    const bobState = (await bobRes.json()) as Answer<StateAnswer>;
    expect(bobState.ok).toBe(true);
    if (!bobState.ok) return;
    expect(bobState.value.line?.needs.map((n) => n.repo)).toEqual(["acme/one"]);
    expect(bobState.value.line?.hosts?.map((h) => h.name)).toEqual([
      "worker-east",
    ]);

    const noViewerRes = await fetch("http://dashboard/state", {
      unix: dashSock,
    } as RequestInit);
    expect(noViewerRes.status).toBe(401);

    const malloryRes = await fetch("http://dashboard/state", {
      unix: dashSock,
      headers: { "tailscale-user-login": "mallory@example.com" },
    } as RequestInit);
    expect(malloryRes.status).toBe(403);

    // 3. /rows and /receipt work through the hub source with host stamps.
    const rowsRes = await fetch(
      `${dashUrl.origin}/rows?window=7d&token=${encodeURIComponent(token ?? "")}`,
    );
    expect(rowsRes.status).toBe(200);
    const rows = (await rowsRes.json()) as Answer<RowsAnswer>;
    expect(rows.ok).toBe(true);
    if (!rows.ok) return;
    expect(rows.value.rows.length).toBe(1);
    expect(rows.value.rows[0]?.hostName).toBe("worker-east");

    const receiptRes = await fetch(
      `${dashUrl.origin}/receipt?run=${host1}:run-1&token=${encodeURIComponent(token ?? "")}`,
    );
    expect(receiptRes.status).toBe(200);
    const receipt = (await receiptRes.json()) as {
      runId: string;
      hostName: string;
    };
    expect(receipt.runId).toBe("run-1");
    expect(receipt.hostName).toBe("worker-east");
  });
});
