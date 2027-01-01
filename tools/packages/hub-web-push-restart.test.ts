// Scope: Web Push receipt and retry persistence across Hub shutdown.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  DeliveryAbandoned,
  gatedStores,
} from "../../packages/hub/src/push/delivery-state.ts";
import type { RawPushResponse } from "../../packages/hub/src/push/transport.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import { asAlice, ask, browser, frame } from "./hub-viewer-requests.ts";
import {
  decryptPush,
  keepReadyPull,
  makeDevice,
  makeVapid,
  PUBLIC_DNS,
  pushOf,
} from "./hub-web-push-fixture.ts";
import { openWork } from "./hub-work-fixture.ts";
import { disposableDatabase } from "./postgres-test-database.ts";

test.each([201, 500])(
  "settles push service status %i during shutdown before reopening the store",
  async (status) => {
    using scratch = enrollmentScratch();
    const device = makeDevice();
    const firstSend = Promise.withResolvers<void>();
    const firstReply = Promise.withResolvers<RawPushResponse>();
    const tags: string[] = [];
    await using hub = await openWork(scratch, {
      push: {
        vapid: makeVapid(scratch.directory),
        lookup: PUBLIC_DNS,
        coalesceMs: 60_000,
        sendRaw: async ({ body }) => {
          tags.push(decryptPush(body, device).tag);
          if (tags.length === 1) {
            firstSend.resolve();
            return firstReply.promise;
          }
          return { status: 201, retryAfterHeader: null };
        },
      },
    });
    const alice = await browser(hub, asAlice);
    const sub = await ask(
      hub,
      "feed",
      "/feed/push/subscribe",
      alice,
      frame("push.subscribe", {
        endpoint: "https://fcm.googleapis.com/alice/restart",
        keys: device.keys,
        eventKinds: ["pr-ready"],
      }),
    );
    expect(sub.status).toBe(200);
    await pushOf(hub).flush();

    scratch.advance(1_000);
    await keepReadyPull(hub, scratch.clock.now(), {
      prNumber: 21,
      headSha: "2".repeat(40),
    });
    const flushed = pushOf(hub).flush();
    await Promise.race([firstSend.promise, flushed]);
    expect(tags).toHaveLength(1);
    // restart() calls delivery.stop() before its first suspension.
    const restarted = hub.restart();
    firstReply.resolve({ status, retryAfterHeader: null });
    await Promise.all([flushed, restarted]);

    await pushOf(hub).flush();
    expect(tags).toHaveLength(1);
    const [subscription] = pushOf(hub).store.listSubscriptions();
    expect(subscription?.failureCount).toBe(status === 500 ? 1 : 0);

    scratch.advance(60_000);
    await pushOf(hub).flush();
    expect(tags.slice(1)).toEqual(status === 500 ? tags.slice(0, 1) : []);
  },
);

async function subscribeAlice(
  hub: Awaited<ReturnType<typeof openWork>>,
  device: ReturnType<typeof makeDevice>,
  eventKinds: readonly string[],
  endpoint = "https://fcm.googleapis.com/alice/restart",
) {
  const alice = await browser(hub, asAlice);
  return ask(
    hub,
    "feed",
    "/feed/push/subscribe",
    alice,
    frame("push.subscribe", {
      endpoint,
      keys: device.keys,
      eventKinds,
    }),
  );
}

const postgres = process.env.JIG_HUB_POSTGRES_TEST_URL;

for (const [title, restart, usePostgres] of [
  [
    "one 500 and a hung push check still let notices through once with the Hub still running (SQLite)",
    false,
    false,
  ],
  [
    "one 500 and a hung push check still let notices through once across a restart (SQLite)",
    true,
    false,
  ],
  [
    "one 500 and a hung push check still let notices through once with the Hub still running (PostgreSQL)",
    false,
    true,
  ],
  [
    "one 500 and a hung push check still let notices through once across a restart (PostgreSQL)",
    true,
    true,
  ],
] as const) {
  const address = usePostgres ? postgres : undefined;
  if (usePostgres && !address) continue;
  test(title, async () => {
    using scratch = enrollmentScratch();
    await using db = address
      ? await disposableDatabase(address, "storage", [], "C")
      : undefined;
    const device = makeDevice();
    const host = "push.example.test";
    const key = join(scratch.directory, "push.key");
    const cert = join(scratch.directory, "push.crt");
    const certificate = Bun.spawnSync(
      [
        "openssl",
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-nodes",
        "-days",
        "1",
        "-subj",
        `/CN=${host}`,
        "-addext",
        `subjectAltName=DNS:${host}`,
        "-keyout",
        key,
        "-out",
        cert,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expectSpawnExit(certificate, 0, "generate push service certificate");
    const ca = readFileSync(cert);
    const posts: string[] = [];
    const delivered: string[] = [];
    const firstCheck = Promise.withResolvers<void>();
    const releaseCheck = Promise.withResolvers<void>();
    let checks = 0;
    using service = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: { key: readFileSync(key), cert: ca },
      async fetch(request) {
        if (request.method === "HEAD") {
          checks += 1;
          if (checks === 1) {
            firstCheck.resolve();
            await releaseCheck.promise;
          }
          return new Response(null, { status: 200 });
        }
        if (request.method !== "POST")
          return new Response(null, { status: 405 });
        const tag = decryptPush(
          Buffer.from(await request.arrayBuffer()),
          device,
        ).tag;
        posts.push(tag);
        if (posts.length === 1) return new Response(null, { status: 500 });
        delivered.push(tag);
        return new Response(null, { status: 201 });
      },
    });
    await using hub = await openWork(scratch, {
      ...(db ? { postgres: { url: db.url.href } } : {}),
      push: {
        vapid: makeVapid(scratch.directory),
        lookup: async () => [{ address: "127.0.0.1", family: 4 }],
        allowUnsafeLocalForTest: true,
        tlsCaForTest: ca,
        coalesceMs: 60_000,
      },
    });
    await pushOf(hub).flush();
    const subscribed = await subscribeAlice(
      hub,
      device,
      ["pr-ready"],
      `https://${host}:${service.port}/alice`,
    );
    expect(subscribed.status).toBe(200);
    scratch.advance(1_000);
    await keepReadyPull(hub, scratch.clock.now(), { prNumber: 27 });
    await pushOf(hub).flush();
    expect(posts).toHaveLength(1);
    expect(delivered).toEqual([]);

    scratch.advance(61_000);
    const flushed = pushOf(hub).flush();
    try {
      await Promise.race([firstCheck.promise, flushed]);
      expect(checks).toBe(1);
      // Keep the HEAD unanswered until the Hub reaches the lease limit.
      const restarted = restart ? hub.restart() : undefined;
      scratch.advance(15_000);
      await Promise.all([flushed, restarted]);
      expect(posts).toHaveLength(1);
    } finally {
      releaseCheck.resolve();
    }

    scratch.advance(61_000);
    await keepReadyPull(hub, scratch.clock.now(), { prNumber: 28 });
    await pushOf(hub).flush();
    scratch.advance(61_000);
    await pushOf(hub).flush();
    expect(delivered).toHaveLength(1);
    expect(checks).toBe(restart ? 1 : 2);
    scratch.advance(61_000);
    await pushOf(hub).flush();
    expect(posts).toHaveLength(2);
    expect(delivered).toEqual(posts.slice(1));
    expect(new Set(posts).size).toBe(2);
  });
}

test("a late 410 for a renewed subscription keeps the renewed version", async () => {
  using scratch = enrollmentScratch();
  const device = makeDevice();
  const firstSend = Promise.withResolvers<void>();
  const firstReply = Promise.withResolvers<RawPushResponse>();
  await using hub = await openWork(scratch, {
    push: {
      vapid: makeVapid(scratch.directory),
      lookup: PUBLIC_DNS,
      coalesceMs: 60_000,
      sendRaw: async () => {
        firstSend.resolve();
        return firstReply.promise;
      },
    },
  });
  expect((await subscribeAlice(hub, device, ["pr-ready"])).status).toBe(200);
  await pushOf(hub).flush();

  scratch.advance(1_000);
  await keepReadyPull(hub, scratch.clock.now(), {
    prNumber: 22,
    headSha: "3".repeat(40),
  });
  const flushed = pushOf(hub).flush();
  await Promise.race([firstSend.promise, flushed]);
  // Changing preferences keeps the subscription ID and bumps its version.
  const renewed = await subscribeAlice(hub, device, [
    "pr-ready",
    "need-parked",
  ]);
  expect(renewed.status).toBe(200);
  firstReply.resolve({ status: 410, retryAfterHeader: null });
  await flushed;

  const [subscription] = pushOf(hub).store.listSubscriptions();
  expect(subscription?.version).toBe(2);
});

test("a shutdown budget aborts a send that outlasts it and records it as possibly accepted", async () => {
  using scratch = enrollmentScratch();
  const device = makeDevice();
  const firstSend = Promise.withResolvers<void>();
  const tags: string[] = [];
  await using hub = await openWork(scratch, {
    push: {
      vapid: makeVapid(scratch.directory),
      lookup: PUBLIC_DNS,
      coalesceMs: 60_000,
      sendRaw: ({ body, signal }) => {
        tags.push(decryptPush(body, device).tag);
        firstSend.resolve();
        return new Promise<RawPushResponse>((_, reject) => {
          if (signal.aborted) reject(signal.reason);
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        });
      },
    },
  });
  expect((await subscribeAlice(hub, device, ["pr-ready"])).status).toBe(200);
  await pushOf(hub).flush();

  scratch.advance(1_000);
  await keepReadyPull(hub, scratch.clock.now(), {
    prNumber: 23,
    headSha: "4".repeat(40),
  });
  const flushed = pushOf(hub).flush();
  await Promise.race([firstSend.promise, flushed]);
  const stopped = pushOf(hub).stop(10);
  const overran = Symbol("overran");
  const outcome = await Promise.race([
    stopped.then(() => "stopped"),
    new Promise((resolve) => setTimeout(() => resolve(overran), 2_000)),
  ]);
  expect(outcome).toBe("stopped");
  await flushed;

  await hub.restart();
  scratch.advance(60_000);
  await pushOf(hub).flush();
  expect(tags).toHaveLength(1);
});

test("a shutdown while pending rows are built leaves the feed cursor for the restart", async () => {
  using scratch = enrollmentScratch();
  const device = makeDevice();
  const tags: string[] = [];
  await using hub = await openWork(scratch, {
    push: {
      vapid: makeVapid(scratch.directory),
      lookup: PUBLIC_DNS,
      coalesceMs: 60_000,
      sendRaw: async ({ body }) => {
        tags.push(decryptPush(body, device).tag);
        return { status: 201, retryAfterHeader: null };
      },
    },
  });
  expect((await subscribeAlice(hub, device, ["pr-ready"])).status).toBe(200);
  await pushOf(hub).flush();
  const store = pushOf(hub).store;
  const [alice] = store.listSubscriptions();
  // Viewers without access, listed before Alice, make the build yield first.
  for (let index = 0; index < 40; index += 1) {
    store.upsertSubscription({
      viewer: `front:idle${index}:40example.com`,
      sessionHash: null,
      grantRevision: 1,
      endpoint: `https://fcm.googleapis.com/idle/${index}`,
      p256dh: device.keys.p256dh,
      authSecret: device.keys.auth,
      eventKinds: ["pr-ready"],
      nowMs: (alice?.createdAtMs ?? 0) - 1,
      currentSerial: 0,
    });
  }

  scratch.advance(1_000);
  await keepReadyPull(hub, scratch.clock.now(), {
    prNumber: 24,
    headSha: "5".repeat(40),
  });
  // The pass runs without a timer up to the build's first yield, so a timer
  // queued now fires while the build waits there.
  const flushed = pushOf(hub).flush();
  const stopped = new Promise<void>((resolve, reject) => {
    setTimeout(() => pushOf(hub).stop().then(resolve, reject), 0);
  });
  await Promise.all([flushed, stopped]);
  expect(tags).toHaveLength(0);

  await hub.restart();
  await pushOf(hub).flush();
  expect(tags).toHaveLength(1);
});

function settledWithin(promise: Promise<void>, ms = 500) {
  const overran = Symbol("overran");
  return Promise.race([
    promise.then(() => "stopped" as const),
    new Promise<typeof overran>((resolve) =>
      setTimeout(() => resolve(overran), ms),
    ),
  ]);
}

test("a shutdown budget stops waiting for a drain blocked on storage readiness", async () => {
  using scratch = enrollmentScratch();
  const device = makeDevice();
  const tags: string[] = [];
  await using hub = await openWork(scratch, {
    push: {
      vapid: makeVapid(scratch.directory),
      lookup: PUBLIC_DNS,
      coalesceMs: 60_000,
      sendRaw: async ({ body }) => {
        tags.push(decryptPush(body, device).tag);
        return { status: 201, retryAfterHeader: null };
      },
    },
  });
  expect((await subscribeAlice(hub, device, ["pr-ready"])).status).toBe(200);
  await pushOf(hub).flush();

  scratch.advance(1_000);
  await keepReadyPull(hub, scratch.clock.now(), {
    prNumber: 25,
    headSha: "6".repeat(40),
  });
  const raw = hub.hub;
  const originalReady = raw.ready;
  const originalFeedPosition = raw.feedPosition;
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<boolean>();
  let afterStop = false;
  const late: string[] = [];
  Object.assign(raw, {
    ready: () => {
      entered.resolve();
      return gate.promise;
    },
    feedPosition: (...args: Parameters<typeof originalFeedPosition>) => {
      if (afterStop) late.push("feedPosition");
      return originalFeedPosition(...args);
    },
  });
  const flushed = pushOf(hub).flush();
  await entered.promise;
  // The budget also binds a stop that began without one.
  const unbounded = pushOf(hub).stop();
  const stopped = pushOf(hub).stop(20);
  let outcome: string | symbol;
  try {
    outcome = await settledWithin(stopped);
    expect(outcome).toBe("stopped");
    expect(await settledWithin(unbounded)).toBe("stopped");
  } finally {
    afterStop = true;
    gate.resolve(true);
    await flushed;
    Object.assign(raw, {
      ready: originalReady,
      feedPosition: originalFeedPosition,
    });
  }
  await unbounded;
  expect(late).toEqual([]);
  expect(tags).toHaveLength(0);
});

test("a shutdown budget fences a delivery waiting for storage before it touches the closed store", async () => {
  using scratch = enrollmentScratch();
  const device = makeDevice();
  await using hub = await openWork(scratch, {
    push: {
      vapid: makeVapid(scratch.directory),
      lookup: PUBLIC_DNS,
      coalesceMs: 60_000,
      sendRaw: async () => ({ status: 201, retryAfterHeader: null }),
    },
  });
  const store = pushOf(hub).store;
  expect((await subscribeAlice(hub, device, ["pr-ready"])).status).toBe(200);
  await pushOf(hub).flush();

  scratch.advance(1_000);
  await keepReadyPull(hub, scratch.clock.now(), {
    prNumber: 26,
    headSha: "7".repeat(40),
  });
  const raw = hub.hub;
  const originalReady = raw.ready;
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<boolean>();
  let calls = 0;
  Object.assign(raw, {
    ready: () => {
      calls += 1;
      if (calls === 1) return Promise.resolve(true);
      entered.resolve();
      return gate.promise;
    },
  });
  const originalFindById = store.findById;
  let afterStop = false;
  const late: string[] = [];
  Object.assign(store, {
    findById: (...args: Parameters<typeof originalFindById>) => {
      if (afterStop) late.push("findById");
      return originalFindById.apply(store, args);
    },
  });
  const flushed = pushOf(hub).flush();
  await entered.promise;
  const stopped = pushOf(hub).stop(20);
  try {
    expect(await settledWithin(stopped)).toBe("stopped");
  } finally {
    afterStop = true;
    Object.assign(raw, { ready: originalReady });
    store.close();
    gate.resolve(true);
    await flushed;
  }
  expect(late).toEqual([]);
});

test("a store left to abandoned work refuses every call, nested ones too", () => {
  let closed = false;
  const calls: string[] = [];
  const store = gatedStores(
    {
      read: () => calls.push("read"),
      seed: { apply: () => calls.push("apply") },
    },
    () => closed,
  );
  const { seed } = store;
  store.read();
  seed.apply();
  closed = true;
  expect(() => store.read()).toThrow(DeliveryAbandoned);
  expect(() => seed.apply()).toThrow(DeliveryAbandoned);
  expect(calls).toEqual(["read", "apply"]);
});

test("seed work queued behind the writer does nothing once it is cancelled", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const holding = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const first = hub.hub.withPushSeedBoundary(async (_reads, at) => {
    holding.resolve();
    await release.promise;
    return { at, entries: [] };
  });
  await holding.promise;
  const stopping = new AbortController();
  let captures = 0;
  const second = hub.hub.withPushSeedBoundary(async () => {
    captures += 1;
    return undefined;
  }, stopping.signal);
  const cleared = hub.hub.clearPushSeedBoundary(stopping.signal);
  // The second capture has passed its fence check and waits for the writer.
  // On a slow disk it may still be at the check; it still gets its turn only
  // after `release`, so it meets the cancellation there all the same.
  await hub.hub.ready();
  await Bun.sleep(20);
  stopping.abort();
  release.resolve();
  await Promise.all([first, second, cleared]);
  expect(captures).toBe(0);
  expect(hub.hub.pushSeedBoundary()).toBeDefined();
});
