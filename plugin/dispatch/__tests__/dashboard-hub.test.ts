/**
 * Integration tests for a hub-sourced dispatch dashboard:
 * `dashboard.hub` config validation, `readerSettings` stability, and an
 * end-to-end hub -> `/feed` Unix socket -> `serveDashboard({ hub })` flow
 * with per-viewer grant enforcement and multi-host stamping.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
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
import { APPLY_JOB } from "../../hub/core/webhooks.ts";
import { createStorage } from "../../hub/storage/storage.ts";
import { serveDashboard, type Dashboard } from "../dashboard.ts";
import { readerSettings } from "../dashboard-reader.ts";
import { dashboardSettings } from "../lib/dashboard-config.ts";
import { hubDashboardSource } from "../lib/dashboard-hub-source.ts";
import type {
  Answer,
  LineHealth,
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
    capacity: { busy: 70_707, slots: 80_808 },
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

    // Local dashboard.grants validate viewers, repository lists and fleet visibility.
    const withGrants = dashboardSettings({
      listen: "127.0.0.1:8765",
      grants: {
        "Alice@Example.com": "all",
        "bob@example.com": ["Acme/Core"],
        "carol@example.com": { repositories: "all", fleet: false },
      },
    });
    expect(withGrants.ok).toBe(true);
    if (!withGrants.ok) return;
    expect(withGrants.value.dashboardViewerGrants).toEqual([
      { viewer: "alice@example.com", repositories: "all" },
      { viewer: "bob@example.com", repositories: ["acme/core"] },
      {
        viewer: "carol@example.com",
        repositories: "all",
        fleetResources: false,
      },
    ]);
    expect(
      dashboardSettings({
        listen: "127.0.0.1:8765",
        grants: {
          "bob@example.com": { repositories: ["acme/core"], fleet: true },
        },
      }).ok,
    ).toBe(false);
    expect(
      dashboardSettings({
        listen: "127.0.0.1:8765",
        grants: { "bob@example.com": "all" },
        hub: { socket: "/tmp/hub-feed.sock" },
      }).ok,
    ).toBe(false);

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
    // A report the hub made, with its own jobs, not an empty default.
    expect(state.value.line?.hubHealth?.jobs.length).toBeGreaterThan(0);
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

    // Nothing of the other repository, its host or this host's machine is in
    // any answer Bob reads, as it was sent.
    const bobReads = await Promise.all(
      ["/state", "/rows?window=7d", "/scoreboard", "/health"].map((path) =>
        fetch(`http://dashboard${path}`, {
          unix: dashSock,
          headers: { "tailscale-user-login": "bob@example.com" },
        } as RequestInit).then(async (res) => {
          // The scoreboard is by the releases the hosts ran, which are theirs.
          expect(res.status).toBe(path === "/scoreboard" ? 403 : 200);
          return res.text();
        }),
      ),
    );
    for (const secret of [
      "acme/two",
      "worker-west",
      host2,
      "/repos/",
      "acct",
      "needs a decision",
      "70707",
      "80808",
    ])
      expect(bobReads.join("\n")).not.toContain(secret);
    expect(bobReads[0]).toContain("acme/one");
    const bobReceiptRes = await fetch(
      `http://dashboard/receipt?run=${host1}:run-1`,
      {
        unix: dashSock,
        headers: { "tailscale-user-login": "bob@example.com" },
      } as RequestInit,
    );
    expect(bobReceiptRes.status).toBe(403);

    const aliceHealth = (await (
      await fetch(
        `${dashUrl.origin}/health?token=${encodeURIComponent(token ?? "")}`,
      )
    ).json()) as Answer<LineHealth>;
    expect(aliceHealth.ok && aliceHealth.value).toMatchObject({
      busy: 2 * 70_707,
      slots: 2 * 80_808,
      staleHosts: [],
    });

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

interface Asked {
  readonly path: string;
  readonly secret: string | null;
  readonly params: Record<string, unknown>;
}

/** A loopback stand-in for the hub's feed that records what it was asked. */
function stubFeed(value: unknown): {
  origin: string;
  asked: Asked[];
  stop: () => void;
} {
  const asked: Asked[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = (await request.json()) as {
        params: Record<string, unknown>;
      };
      asked.push({
        path: new URL(request.url).pathname,
        secret: request.headers.get("x-jig-front-secret"),
        params: body.params,
      });
      return Response.json({ ok: true, value });
    },
  });
  return {
    origin: `http://127.0.0.1:${server.port}`,
    asked,
    stop: () => void server.stop(true),
  };
}

const NOW = Date.parse("2026-12-09T12:00:00.000Z");
const DAY = 86_400_000;

function endedRow(target: string, ageDays: number) {
  return {
    kind: "ended",
    key: target,
    at: isoFromMs(NOW - ageDays * DAY),
    repo: "acme/one",
    stage: "drive",
    target,
    record: target,
    account: "acct",
    model: "sonnet",
    durationMs: 900,
    rounds: 1,
    class: "merged",
    reason: "ok",
  };
}

describe("hub dashboard source requests", () => {
  test("posts to /feed once, whichever way the url is spelled", async () => {
    const stub = stubFeed({ rows: [], total: 0, truncated: false });
    try {
      for (const suffix of ["", "/", "/feed", "/feed/"]) {
        const source = hubDashboardSource({ url: `${stub.origin}${suffix}` });
        const answer = await source.rows(new URLSearchParams(), NOW, "a@x.com");
        expect(answer.ok).toBe(true);
      }
      expect(stub.asked.map((a) => a.path)).toEqual(
        Array.from({ length: 4 }, () => "/feed"),
      );
    } finally {
      stub.stop();
    }
  });

  test("reads the 14 days before the window and counts only the window", async () => {
    const stub = stubFeed({
      viewer: { id: "a@x.com", repositories: "all" },
      rows: [endedRow("PR #1", 1), endedRow("PR #2", 10)],
      total: 2,
      truncated: false,
    });
    try {
      const source = hubDashboardSource({ url: stub.origin });
      const answer = await source.scoreboard(
        new URLSearchParams({ window: "7d" }),
        NOW,
        "a@x.com",
      );
      expect(stub.asked[0]?.params.fromMs).toBe(NOW - 21 * DAY);
      expect(answer.ok && answer.value.from).toBe(isoFromMs(NOW - 7 * DAY));
      expect(answer.ok && answer.value.rows.map((r) => r.runs)).toEqual([1]);
    } finally {
      stub.stop();
    }
  });

  test("refuses the scoreboard to a viewer whose rows name no release, instead of showing one with no answers", async () => {
    const read = async (repositories: "all" | string[]) => {
      const stub = stubFeed({
        viewer: { id: "a@x.com", repositories },
        rows: [endedRow("PR #1", 1)],
        total: 1,
        truncated: false,
      });
      try {
        return await hubDashboardSource({ url: stub.origin }).scoreboard(
          new URLSearchParams(),
          NOW,
          "a@x.com",
        );
      } finally {
        stub.stop();
      }
    };
    expect((await read("all")).ok).toBe(true);
    const refused = await read(["acme/one"]);
    expect(refused.ok ? null : refused.failure.code).toBe("scoreboard-refused");
  });

  test.skipIf(process.platform === "win32")(
    "sends a private secret file and refuses a shared, empty or linked one",
    async () => {
      const dir = makeTempDir("jig-dash-secret-");
      const good = join(dir, "good");
      const shared = join(dir, "shared");
      const empty = join(dir, "empty");
      const link = join(dir, "link");
      writeFileSync(good, "s3cret\n", { mode: 0o600 });
      writeFileSync(shared, "s3cret\n", { mode: 0o600 });
      chmodSync(shared, 0o644);
      writeFileSync(empty, "", { mode: 0o600 });
      symlinkSync(good, link);
      const stub = stubFeed({ rows: [], total: 0, truncated: false });
      try {
        const read = async (secretFile: string) => {
          const answer = await hubDashboardSource({
            url: stub.origin,
            secretFile,
          }).rows(new URLSearchParams(), NOW, "a@x.com");
          return answer.ok ? "ok" : answer.failure.code;
        };
        expect(await read(good)).toBe("ok");
        expect(await read(shared)).toBe("hub-secret-permissions");
        expect(await read(empty)).toBe("hub-secret-empty");
        expect(await read(link)).toBe("hub-secret-permissions");
        expect(stub.asked.map((a) => a.secret)).toEqual(["s3cret"]);
      } finally {
        stub.stop();
      }
    },
  );
});

describe("hub dashboard live webhook world overlay and change-driven refresh", () => {
  test("removes a merged PR from Merge tab and wakes GET /changes as soon as GitHub webhook applies without any dispatcher tick", async () => {
    const dir = makeTempDir("jig-dash-live-");
    const dbDir = join(dir, "hub-data");
    const secretsDir = join(dir, "secrets");
    const hubSock = join(dir, "hub-feed.sock");
    const emptyStateDir = join(dir, "no-local-dispatch");
    const settingsPath = join(dir, "settings.yaml");
    mkdirSync(dbDir, { mode: 0o700 });
    mkdirSync(secretsDir, { mode: 0o700 });
    mkdirSync(emptyStateDir, { mode: 0o700 });
    writeFileSync(
      join(secretsDir, "webhook-github"),
      "test-github-webhook-secret\n",
      {
        mode: 0o600,
      },
    );
    writeFileSync(
      settingsPath,
      [
        "user: jig-hub",
        `database: ${dbDir}`,
        "host:",
        "  listen: [127.0.0.1:0]",
        "webhooks:",
        "  listen: 127.0.0.1:0",
        "  github: {}",
        "feed:",
        `  socket: ${hubSock}`,
        "  grants:",
        "    alice@example.com: all",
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
    const headSha = "c".repeat(40);
    const sqlite = openHubSqlite(join(dbDir, DATABASE_FILE));
    expect(sqlite.ok).toBe(true);
    if (!sqlite.ok) return;
    const storage = createStorage(sqlite.value.db, sqlite.value);
    const ports = { ...fakePorts(), storage, clock: { now: () => now } };
    const host1 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    await runUnit(
      ports,
      { name: "seed:live", timeoutMs: 5_000 },
      async (ctx) => {
        const id = await loadIdentity(storage, ctx);
        if (!id.ok) return id;
        const req = {
          name: "worker-live",
          user: "runner",
          machineId: "m-live",
          version: "0.437.0",
          releaseAt: now,
          publicKey: "pk-live",
          repositories: ["acme/one"],
          queues: [],
        };
        await storage.run(ctx, DIRECTORY_PARTITION, openJoin, {
          code: "LIV12345",
          pollHash: "poll-live",
          address: "127.0.0.1",
          request: req,
          expiresAt: now + 600_000,
        });
        await storage.run(ctx, DIRECTORY_PARTITION, approveJoin, {
          code: "LIV12345",
          now,
          actor: "admin",
          grant: "g-live",
          refused: false,
          scope: { repositories: ["acme/one"], queues: [] },
          fingerprint: id.value.fingerprint,
        });
        await storage.run(ctx, DIRECTORY_PARTITION, redeemJoin, {
          code: "LIV12345",
          now,
          grant: "g-live",
          host: host1,
          request: req,
          scope: { repositories: ["acme/one"], queues: [] },
          credentialHash: "c-live",
          watchHash: "w-live",
          expiresAt: now + 90 * 86_400_000,
        });
        return storage.run(ctx, hostPartition(host1), writeReport, {
          incarnation: "inc-live",
          now,
          records: [
            {
              repository: "acme/one",
              kind: "line",
              key: "latest",
              generation: 0,
              revision: 1,
              body: {
                ...linePayload("acme/one", "run-live", 11, "Mergeable PR"),
                startedAt: isoFromMs(now - 5_000),
                finishedAt: isoFromMs(now - 1_000),
                ready: [
                  {
                    repo: "acme/one",
                    pr: 11,
                    url: "https://github.com/acme/one/pull/11",
                    title: "Mergeable PR",
                    head: headSha,
                    place: "ready",
                    route: "drive",
                    held: false,
                    lane: "merge-now",
                    says: "converged, witnessed and mergeable at the verified head",
                    act: "merge",
                    waitingFor: null,
                    command: `gh pr merge 11 --repo acme/one --match-head-commit ${headSha} --squash`,
                    withheld: null,
                    requested: [],
                    failing: [],
                    failingOmitted: 0,
                    conditions: [],
                    unblocks: [],
                    since: isoFromMs(now - 60_000),
                  },
                ],
              },
            },
          ],
        });
      },
    );
    sqlite.value.close();

    const stop = new AbortController();
    const started = await startHub({
      settings: { ...settings.value, secrets: secretsDir },
      identity: { uid: process.getuid?.() ?? 0 },
      stop: stop.signal,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    hubs.push({ stop, hub: started.value });

    const dash = serveDashboard({
      listen: { host: "127.0.0.1", port: 0 },
      root: emptyStateDir,
      hub: { socket: hubSock, viewer: "alice@example.com" },
    });
    dashboards.push(dash);
    const dashUrl = new URL(dash.url);
    const token = dashUrl.searchParams.get("token") ?? "";

    // 1. Initial GET /state shows PR #11 in Merge tab and supplies a feed cursor.
    const initialRes = await fetch(
      `${dashUrl.origin}/state?token=${encodeURIComponent(token)}`,
    );
    expect(initialRes.status).toBe(200);
    const initial = (await initialRes.json()) as Answer<StateAnswer>;
    expect(initial.ok).toBe(true);
    if (!initial.ok) return;
    expect(initial.value.line?.ready?.map((r) => r.pr)).toEqual([11]);
    expect(typeof initial.value.cursor).toBe("string");
    const cursor = initial.value.cursor ?? "";

    // 2. Start long-poll GET /changes before delivering the GitHub merge webhook.
    const waitPromise = fetch(
      `${dashUrl.origin}/changes?token=${encodeURIComponent(token)}&since=${encodeURIComponent(cursor)}&waitMs=5000`,
    );

    // 3. Deliver a signed GitHub `pull_request` `closed` (`merged: true`) webhook.
    const webhookListener = started.value.listeners.find(
      (l) => l.name === "webhook",
    );
    expect(webhookListener).toBeDefined();
    const mergedIso = isoFromMs(systemClock.now() + 2_000);
    const payload = JSON.stringify({
      action: "closed",
      number: 11,
      repository: { full_name: "acme/one" },
      pull_request: {
        number: 11,
        title: "Mergeable PR",
        state: "closed",
        merged: true,
        merged_at: mergedIso,
        updated_at: mergedIso,
        html_url: "https://github.com/acme/one/pull/11",
        head: { sha: headSha },
        labels: [],
      },
    });
    const sig = `sha256=${createHmac("sha256", "test-github-webhook-secret").update(payload).digest("hex")}`;
    const hookRes = await fetch(
      `${webhookListener?.address ?? ""}/webhooks/github`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "pull_request",
          "x-github-delivery": "delivery-merge-11",
          "x-hub-signature-256": sig,
        },
        body: payload,
      },
    );
    expect(hookRes.status).toBe(202);

    // Trigger immediate apply (normally scheduled right after intake).
    await started.value.scheduling.runSoon(
      {
        unit: "test:apply",
        signal: stop.signal,
        deadlineAt: systemClock.now() + 5_000,
      },
      APPLY_JOB,
    );

    // 4. GET /changes wakes promptly with changed: true.
    const changeRes = await waitPromise;
    expect(changeRes.status).toBe(200);
    const changeBody = (await changeRes.json()) as Answer<{
      changed: boolean;
      reset: boolean;
      cursor: string;
    }>;
    expect(changeBody.ok && changeBody.value.changed).toBe(true);

    // 5. Immediately refetching GET /state removes PR #11 from Merge tab with zero dispatcher tick!
    const afterRes = await fetch(
      `${dashUrl.origin}/state?token=${encodeURIComponent(token)}`,
    );
    expect(afterRes.status).toBe(200);
    const after = (await afterRes.json()) as Answer<StateAnswer>;
    expect(after.ok).toBe(true);
    if (!after.ok) return;
    expect(after.value.line?.ready).toEqual([]);
    expect(after.value.line?.needs).toEqual([]);
    expect(after.value.line?.worldObservedAt).toBe(mergedIso);
  });
});
