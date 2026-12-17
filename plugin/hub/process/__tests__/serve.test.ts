/**
 * `jig hub serve`'s process on real listeners: the webhook listener
 * answers only `/webhooks/<source>`, each listener answers from its own
 * table, a slow job in the worker thread leaves webhook acknowledgements
 * under a second, and the hub refuses settings another user can read.
 */
import { afterAll, afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { userInfo } from "node:os";
import { createHash } from "node:crypto";
import { callHub } from "../../host/client.ts";
import { dropped, reportDroppedWith } from "../../../shared/dropped.ts";
import { ok } from "../../../shared/outcome.ts";
import { currentMs } from "../../../shared/time.ts";
import { hashText, randomToken } from "../../core/host-crypto.ts";
import {
  approveJoin,
  openJoin,
  redeemJoin,
} from "../../core/host-operations.ts";
import {
  KEY_HEADER,
  NONCE_HEADER,
  SIGNATURE_HEADER,
} from "../../core/host-wire.ts";
import {
  DIRECTORY_PARTITION,
  repositoryPartition,
} from "../../core/partitions.ts";
import { writeWorld } from "../../core/world-operations.ts";
import { createStorage } from "../../storage/storage.ts";
import { DATABASE_FILE } from "../backup.ts";
import type { HubEvent } from "../../core/observability.ts";
import type { HubRoutes } from "../../core/routes.ts";
import { emptyRoutes } from "../../core/routes.ts";
import type { RequestHandler } from "../../core/serving.ts";
import { FRONT_SECRET_HEADER, startListener } from "../listeners.ts";
import { openHubSqlite } from "../sqlite.ts";
import { HUB_JOBS } from "../runner.ts";
import { readHealthRecord } from "../health-record.ts";
import { readServeRecord, type RunningHub, startHub } from "../serve.ts";
import { type HubSettings, parseHubSettings } from "../settings.ts";
import { fakePorts } from "../../core/__tests__/fake-ports.ts";
import * as hubJobs from "../jobs.ts";
import { signBody } from "../../core/webhook-signature.ts";
import { rotateWebhookSecret } from "../webhook-secrets.ts";
import {
  endedMarker,
  JOB_NAMES,
  jobHandlers,
  SLOW_MS,
  startedMarker,
} from "./slow-jobs.ts";

const scratch = mkdtempSync(join(tmpdir(), "hub-serve-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const identity = { uid: userInfo().uid };
let stops: AbortController[] = [];
/** The drop reporter before any hub started, put back after each test so no stopped hub's reporter outlives it. */
const startingReporter = reportDroppedWith(null);
reportDroppedWith(startingReporter);
afterEach(async () => {
  for (const stop of stops) stop.abort();
  stops = [];
  reportDroppedWith(startingReporter);
});

let made = 0;
/** Settings on ephemeral ports in a fresh directory, mode 0600, its database 0700. */
function settingsIn(feed: string): HubSettings {
  const root = join(scratch, `hub-${++made}`);
  mkdirSync(root, { mode: 0o700 });
  const file = join(root, "settings.yaml");
  const text = `user: ${userInfo().username}
database: ${join(root, "data")}
host:
  listen: [127.0.0.1:0]
webhooks:
  listen: 127.0.0.1:0
feed:
${feed.replaceAll("ROOT", root)}
`;
  writeFileSync(file, text, { mode: 0o600 });
  const parsed = parseHubSettings(text, file);
  if (!parsed.ok) throw new Error(parsed.failure.reason);
  return parsed.value;
}

const acknowledge: RequestHandler = async () =>
  ok({ status: 202, headers: {}, body: "accepted" });

async function start(
  settings: HubSettings,
  routes: HubRoutes = emptyRoutes(),
): Promise<RunningHub> {
  const stop = new AbortController();
  stops.push(stop);
  const started = await startHub({
    settings,
    identity,
    stop: stop.signal,
    routes,
    jobs: {
      module: new URL("./slow-jobs.ts", import.meta.url).href,
      names: JOB_NAMES,
    },
  });
  if (!started.ok) throw new Error(started.failure.reason);
  return started.value;
}

const url = (hub: RunningHub, name: string) =>
  hub.listeners.find((listener) => listener.name === name)?.address as string;

const SOCKET_FEED = "  socket: ROOT/feed/feed.sock";

test("the webhook listener answers 404 to every path outside /webhooks/<source>", async () => {
  const hub = await start(settingsIn(SOCKET_FEED), {
    ...emptyRoutes(),
    webhooks: new Map([["github", acknowledge]]),
  });
  const webhook = url(hub, "webhook");
  for (const path of [
    "/",
    "/v1/join",
    "/webhooks/",
    "/webhooks/github/x",
    "/health",
  ]) {
    const answer = await fetch(`${webhook}${path}`, { method: "POST" });
    expect({ path, status: answer.status }).toEqual({ path, status: 404 });
  }
  const unknown = await fetch(`${webhook}/webhooks/linear`, { method: "POST" });
  expect(unknown.status).toBe(404);
  expect(
    ((await unknown.json()) as { error: { code: string } }).error.code,
  ).toBe("unknown-source");
  const known = await fetch(`${webhook}/webhooks/github`, { method: "POST" });
  expect(known.status).toBe(202);
  // The host listener never serves a webhook path, whatever the webhook table holds.
  const host = await fetch(`${url(hub, "host")}/webhooks/github`, {
    method: "POST",
  });
  expect(host.status).toBe(404);
});

test("the listeners bind the settings' loopback addresses, recorded in serve.json, and the feed's socket is the hub user's alone", async () => {
  const settings = settingsIn(SOCKET_FEED);
  const hub = await start(settings);
  const record = readServeRecord(settings.database);
  expect(record?.listeners.map((listener) => listener.name).sort()).toEqual([
    "feed",
    "host",
    "webhook",
  ]);
  for (const listener of hub.listeners.filter((l) => l.name !== "feed"))
    expect(listener.address).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  const socket = join(settings.database, "..", "feed", "feed.sock");
  expect(statSync(socket).mode & 0o777).toBe(0o600);
  const answer = await fetch("http://hub/anything", { unix: socket });
  expect(answer.status).toBe(404);
});

test("a started hub serves its health on the feed listener and to hosts, and writes it for the doctor", async () => {
  const settings = settingsIn(SOCKET_FEED);
  const stop = new AbortController();
  stops.push(stop);
  const started = await startHub({
    settings,
    identity,
    stop: stop.signal,
    jobs: { module: HUB_JOBS, names: hubJobs.JOB_NAMES },
  });
  if (!started.ok) throw new Error(started.failure.reason);
  const hub = started.value;
  const socket = join(settings.database, "..", "feed", "feed.sock");
  const answer = await fetch("http://hub/health", { unix: socket });
  expect(answer.status).toBe(200);
  const health = (await answer.json()) as { class: string; jobs: unknown[] };
  expect(["green", "degraded", "stale", "red"]).toContain(health.class);
  expect(health.jobs.length).toBeGreaterThan(0);
  // On the host listener it is a host call: a credential is required.
  const hosted = await fetch(`${url(hub, "host")}/v1/health`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      [NONCE_HEADER]: randomToken(),
    },
    body: "{}",
  });
  expect(hosted.status).toBe(401);
  expect(
    ((await hosted.json()) as { error: { code: string } }).error.code,
  ).toBe("invalid-credential");
  const written = readHealthRecord(settings.database);
  expect(written.ok && written.value?.report.jobs.length).toBe(
    health.jobs.length,
  );
});

test("a feed opened to the front's group leaves the socket to its directory to guard, and never looks the group up", async () => {
  // No such group exists: the hub never resolves it; the host side does, for the directory.
  const settings = settingsIn(`${SOCKET_FEED}\n  group: no-such-group-here`);
  await start(settings);
  const socket = join(settings.database, "..", "feed", "feed.sock");
  expect(statSync(socket).mode & 0o777).toBe(0o666);
  const answer = await fetch("http://hub/anything", { unix: socket });
  expect(answer.status).toBe(404);
});

test("a feed opened to the front's group refuses a socket directory every user can open", async () => {
  const settings = settingsIn(`${SOCKET_FEED}\n  group: no-such-group-here`);
  const directory = join(settings.database, "..", "feed");
  mkdirSync(directory, { mode: 0o755 });
  chmodSync(directory, 0o755);
  const stop = new AbortController();
  stops.push(stop);
  const started = await startHub({ settings, identity, stop: stop.signal });
  expect(started.ok).toBe(false);
  if (!started.ok)
    expect(started.failure.reason).toContain("open to every user");
  expect(existsSync(join(directory, "feed.sock"))).toBe(false);
});

test("a feed on loopback answers 401 without the front's secret", async () => {
  const secret = "s".repeat(40);
  const hub = await start(
    settingsIn(`  listen: 127.0.0.1:0\n  secret: ${secret}`),
  );
  const feed = url(hub, "feed");
  expect((await fetch(`${feed}/feed`)).status).toBe(401);
  expect(
    (
      await fetch(`${feed}/feed`, {
        headers: { [FRONT_SECRET_HEADER]: "wrong" },
      })
    ).status,
  ).toBe(401);
  expect(
    (
      await fetch(`${feed}/feed`, {
        headers: { [FRONT_SECRET_HEADER]: secret },
      })
    ).status,
  ).toBe(404);
});

test("a slow job in the worker thread leaves every webhook acknowledged within a second", async () => {
  rmSync(startedMarker(), { force: true });
  rmSync(endedMarker(), { force: true });
  const hub = await start(settingsIn(SOCKET_FEED), {
    ...emptyRoutes(),
    webhooks: new Map([["github", acknowledge]]),
  });
  const context = {
    unit: "test",
    signal: new AbortController().signal,
    deadlineAt: Number.MAX_SAFE_INTEGER,
  };
  expect((await hub.scheduling.runSoon(context, "slow")).ok).toBe(true);
  const deadline = performance.now() + 10_000;
  while (!existsSync(startedMarker())) {
    if (performance.now() > deadline)
      throw new Error("the slow job never started");
    await Bun.sleep(10);
  }
  const webhook = `${url(hub, "webhook")}/webhooks/github`;
  const latencies: number[] = [];
  const until = performance.now() + SLOW_MS / 2;
  while (performance.now() < until) {
    const sent = performance.now();
    const answer = await fetch(webhook, { method: "POST", body: "{}" });
    latencies.push(performance.now() - sent);
    expect(answer.status).toBe(202);
    await Bun.sleep(20);
  }
  // Every acknowledgement came while the job still held its thread.
  expect(existsSync(endedMarker())).toBe(false);
  expect(latencies.length).toBeGreaterThan(5);
  expect(Math.max(...latencies)).toBeLessThan(1_000);
}, 20_000);

test("the hub refuses to start on a settings file or database directory another user can read", async () => {
  const settings = settingsIn(SOCKET_FEED);
  const stop = new AbortController();
  stops.push(stop);
  chmodSync(settings.path, 0o644);
  const file = await startHub({ settings, identity, stop: stop.signal });
  expect(file.ok ? null : file.failure.code).toBe("exposed");
  chmodSync(settings.path, 0o600);
  mkdirSync(settings.database, { recursive: true });
  chmodSync(settings.database, 0o750);
  const directory = await startHub({ settings, identity, stop: stop.signal });
  expect(directory.ok ? null : directory.failure.code).toBe("exposed");
});

test("every job a module names has a handler the worker runs, the hub's own and the test's", () => {
  for (const module of [hubJobs, { JOB_NAMES, jobHandlers }])
    expect(
      [...module.jobHandlers(fakePorts(), {} as never).keys()].sort(),
    ).toEqual([...module.JOB_NAMES].sort());
});

test("a started hub reports each error dropped on purpose through its observability port", async () => {
  const events: HubEvent[] = [];
  const observability = {
    ...fakePorts().observability,
    event: (_context: unknown, event: HubEvent) => {
      events.push(event);
      return ok(undefined);
    },
  };
  const stop = new AbortController();
  stops.push(stop);
  const started = await startHub({
    settings: settingsIn(SOCKET_FEED),
    identity,
    stop: stop.signal,
    observability,
    jobs: {
      module: new URL("./slow-jobs.ts", import.meta.url).href,
      names: JOB_NAMES,
    },
  });
  if (!started.ok) throw new Error(started.failure.reason);
  const cause = Object.assign(new TypeError("not for telemetry"), {
    code: "gone",
  });
  dropped(cause, "a default is the right answer");
  expect(events.filter((event) => event.name === "hub.dropped")).toEqual([
    {
      name: "hub.dropped",
      at: expect.any(Number),
      code: "gone",
      fields: { reason: "a default is the right answer", error: "TypeError" },
    },
  ]);
  stop.abort();
  await started.value.stopped;
  dropped(new Error("after"), "the hub has stopped");
  expect(events.filter((event) => event.name === "hub.dropped")).toHaveLength(
    1,
  );
});

test("hubs that stop out of installation order leave the reporter that preceded both", async () => {
  const seen: string[] = [];
  const before = (_err: unknown, reason: string) => seen.push(reason);
  reportDroppedWith(before);
  const begin = async () => {
    const stop = new AbortController();
    stops.push(stop);
    const started = await startHub({
      settings: settingsIn(SOCKET_FEED),
      identity,
      stop: stop.signal,
      observability: fakePorts().observability,
      jobs: {
        module: new URL("./slow-jobs.ts", import.meta.url).href,
        names: JOB_NAMES,
      },
    });
    if (!started.ok) throw new Error(started.failure.reason);
    return { stop, stopped: started.value.stopped };
  };
  const a = await begin();
  const b = await begin();
  a.stop.abort();
  await a.stopped;
  b.stop.abort();
  await b.stopped;
  dropped(new Error("later"), "after both hubs");
  expect(seen).toEqual(["after both hubs"]);
});

async function seedRead(
  writer: Extract<ReturnType<typeof openHubSqlite>, { ok: true }>["value"],
) {
  const storage = createStorage(writer.db, writer);
  const now = currentMs();
  const context = {
    unit: "seed",
    signal: new AbortController().signal,
    deadlineAt: now + 5_000,
  };
  const repository = "acme/widgets";
  const scope = { repositories: [repository], queues: [] };
  const request = {
    ...scope,
    name: "test",
    user: "test",
    machineId: "test",
    publicKey: "test",
    version: "0.0.0",
    releaseAt: 0,
  };
  const code = "ABCD2345";
  const grant = "grant";
  const expiresAt = now + 60_000;
  const credential = randomToken();
  expect(
    await storage.run(context, DIRECTORY_PARTITION, openJoin, {
      code,
      request,
      expiresAt,
      pollHash: "poll",
      address: "127.0.0.1",
    }),
  ).toEqual(ok(true));
  expect(
    await storage.run(context, DIRECTORY_PARTITION, approveJoin, {
      code,
      now,
      grant,
      scope,
      actor: "admin",
      refused: false,
      fingerprint: "key",
    }),
  ).toEqual(ok(true));
  expect(
    await storage.run(context, DIRECTORY_PARTITION, redeemJoin, {
      code,
      now,
      grant,
      scope,
      host: "test",
      request,
      credentialHash: await hashText(credential),
      watchHash: await hashText(randomToken()),
      expiresAt,
    }),
  ).toEqual(ok(true));
  expect(
    (
      await storage.run(context, repositoryPartition(repository), writeWorld, {
        writes: [{ target: "pull:1", kind: "pull", facts: [] }],
        now,
        read: { at: now, swept: false },
        applied: [],
      })
    ).ok,
  ).toBe(true);
  return { credential, target: { kind: "pull", repository, pull: 1 } };
}

test("a signed webhook waits durably for a writer while the host listener serves a copy", async () => {
  const root = join(scratch, `hub-${++made}`);
  mkdirSync(root, { mode: 0o700 });
  const file = join(root, "settings.yaml");
  const text = `user: ${userInfo().username}
database: ${join(root, "data")}
host:
  listen: [127.0.0.1:0]
webhooks:
  listen: 127.0.0.1:0
  github: {}
feed:
  socket: ${join(root, "feed", "feed.sock")}
`;
  writeFileSync(file, text, { mode: 0o600 });
  const parsed = parseHubSettings(text, file, { JIG_HOME: join(root, "jig") });
  if (!parsed.ok) throw new Error(parsed.failure.reason);
  const rotated = rotateWebhookSecret(
    parsed.value.secrets,
    "github",
    { kind: "fresh" },
    identity,
  );
  if (!rotated.ok || rotated.value.secret === null)
    throw new Error("no secret");
  const stop = new AbortController();
  stops.push(stop);
  const started = await startHub({
    settings: parsed.value,
    identity,
    stop: stop.signal,
    jobs: { module: HUB_JOBS, names: hubJobs.JOB_NAMES },
  });
  if (!started.ok) throw new Error(started.failure.reason);
  const endpoint = `${url(started.value, "webhook")}/webhooks/github`;
  const body = new TextEncoder().encode(
    JSON.stringify({ after: "abc", repository: { full_name: "acme/widgets" } }),
  );
  const headers = {
    "x-github-event": "push",
    "x-github-delivery": "d-1",
    "x-hub-signature-256": `sha256=${await signBody(rotated.value.secret, body)}`,
  };
  const writer = openHubSqlite(join(parsed.value.database, DATABASE_FILE));
  if (!writer.ok) throw new Error(writer.failure.reason);
  try {
    const { credential, target } = await seedRead(writer.value);
    writer.value.client.run("BEGIN IMMEDIATE");
    const release = setTimeout(
      () => writer.value.client.run("ROLLBACK"),
      3_000,
    );
    const startedAt = performance.now();
    const delivery = fetch(endpoint, { method: "POST", headers, body });
    // Schedule this traffic after intake has had a chance to hit the lock.
    const hostRead = Bun.sleep(50).then(async () => {
      const answer = await fetch(`${url(started.value, "host")}/v1/read`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${credential}`,
          "content-type": "application/json",
          [NONCE_HEADER]: randomToken(),
        },
        body: JSON.stringify({
          targets: [target],
          notOlderThan: 0,
          copyOnly: true,
        }),
        signal: AbortSignal.timeout(2_000),
      });
      const payload: unknown = await answer.json();
      return { answer, payload, elapsed: performance.now() - startedAt };
    });
    try {
      const [admitted, { answer, payload, elapsed }] = await Promise.all([
        delivery,
        hostRead,
      ]);
      expect(elapsed).toBeLessThan(1_500);
      expect(answer.status).toBe(200);
      expect(answer.headers.has(SIGNATURE_HEADER)).toBe(true);
      expect(payload).toMatchObject({ targets: [{ target: "pull:1" }] });
      expect(admitted.status).toBe(202);
    } finally {
      clearTimeout(release);
      await Promise.allSettled([delivery, hostRead]);
    }
  } finally {
    writer.value.close();
  }
  const { "x-hub-signature-256": _, ...unsigned } = headers;
  const refused = await fetch(endpoint, {
    method: "POST",
    headers: unsigned,
    body,
  });
  expect(refused.status).toBe(401);
  expect(
    (
      await fetch(`${url(started.value, "webhook")}/webhooks/linear`, {
        method: "POST",
      })
    ).status,
  ).toBe(404);
  stop.abort();
  await started.value.stopped;
}, 12_000);

test("a host receives a retryable refusal when SQLite is locked", async () => {
  const { database } = settingsIn(SOCKET_FEED);
  mkdirSync(database, { mode: 0o700 });
  const path = join(database, "locked.sqlite");
  const writer = openHubSqlite(path);
  const listener = openHubSqlite(path);
  if (!writer.ok || !listener.ok)
    throw new Error("could not open test databases");
  listener.value.client.run("PRAGMA busy_timeout = 0");
  const ports = fakePorts();
  const bound = startListener(
    ports,
    {
      name: "host",
      bind: { hostname: "127.0.0.1", port: 0 },
      handler: async () => {
        // An adapter call outside the storage port can also encounter the lock.
        listener.value.client.run("BEGIN IMMEDIATE");
        return ok({ status: 200, headers: {}, body: "" });
      },
    },
    new AbortController().signal,
  );
  if (!bound.ok) throw new Error(bound.failure.reason);
  try {
    writer.value.client.run("BEGIN IMMEDIATE");
    const result = await fetch(`${bound.value.address}/v1/read`, {
      method: "POST",
      signal: AbortSignal.timeout(2_000),
    });
    expect(result.status).toBe(503);
    expect(await result.json()).toMatchObject({
      error: { code: "unavailable", retryMs: expect.any(Number) },
    });
    expect(ports.defects).toEqual([]);
  } finally {
    await bound.value.stop();
    listener.value.close();
    writer.value.close();
  }
});

test("POST /v1/renew rides out a brief concurrent SQLite write lock instead of failing immediately with 503", async () => {
  const settings = settingsIn(SOCKET_FEED);
  const stop = new AbortController();
  stops.push(stop);
  const started = await startHub({
    settings,
    identity,
    stop: stop.signal,
    jobs: {
      module: new URL("./slow-jobs.ts", import.meta.url).href,
      names: [],
    },
  });
  if (!started.ok) throw new Error(started.failure.reason);
  const writer = openHubSqlite(join(settings.database, DATABASE_FILE));
  if (!writer.ok) throw new Error(writer.failure.reason);
  let pinned = "";
  try {
    const { credential } = await seedRead(writer.value);
    // Hold the SQLite write lock briefly (like a concurrent worker transaction)
    // while sending POST /v1/renew for ownerRepositories.
    writer.value.client.run("BEGIN IMMEDIATE");
    const release = setTimeout(() => writer.value.client.run("ROLLBACK"), 100);
    try {
      const answer = await fetch(`${url(started.value, "host")}/v1/renew`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${credential}`,
          "content-type": "application/json",
          [NONCE_HEADER]: randomToken(),
        },
        body: JSON.stringify({
          leases: [],
          ownerRepositories: ["acme/widgets"],
        }),
        signal: AbortSignal.timeout(2_000),
      });
      expect(answer.status).toBe(200);
      expect(answer.headers.has(SIGNATURE_HEADER)).toBe(true);
      pinned = createHash("sha256")
        .update(Buffer.from(answer.headers.get(KEY_HEADER) ?? "", "base64url"))
        .digest("hex");
      expect(await answer.json()).toMatchObject({
        leases: [],
        ownerLeases: [{ repository: "acme/widgets" }],
      });
    } finally {
      clearTimeout(release);
    }

    // A lock held longer than the bounded host wait still fails fast with signed 503.
    writer.value.client.run("BEGIN IMMEDIATE");
    try {
      const began = performance.now();
      // The pinned client verifies the refusal's key, nonce, status and body.
      const refused = await callHub(
        { url: url(started.value, "host"), fingerprint: pinned },
        "renew",
        { leases: [], ownerRepositories: ["acme/widgets"] },
        { credential, timeoutMs: 2_000 },
      );
      expect(performance.now() - began).toBeLessThan(1_500);
      expect(refused.ok).toBe(false);
      if (refused.ok) throw new Error("expected a refusal");
      expect(refused.failure).toMatchObject({ protocolCode: "unavailable" });
      expect(refused.failure.retryAfterMs).toEqual(expect.any(Number));
    } finally {
      writer.value.client.run("ROLLBACK");
    }
  } finally {
    writer.value.close();
    stop.abort();
    await started.value.stopped;
  }
}, 12_000);
