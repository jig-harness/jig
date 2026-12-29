import { strict as assert } from "node:assert";
import { once } from "node:events";
import { readdirSync, readlinkSync } from "node:fs";
import { Server as HttpServer } from "node:http";
import { type AddressInfo, createServer } from "node:net";
import { expect, spyOn, test } from "bun:test";
import { pushStorePath } from "../../packages/hub/src/push/store.ts";
import { enrollmentScratch, openHub } from "./hub-enrollment-fixture.ts";
import { HubFixtureError } from "./hub-server-data.ts";
import { makeVapid } from "./hub-web-push-fixture.ts";

function openDbFds(dbPath: string): string[] {
  if (process.platform !== "linux") return [];
  return readdirSync("/proc/self/fd").flatMap((fd) => {
    try {
      const target = readlinkSync(`/proc/self/fd/${fd}`);
      return target === dbPath || target.startsWith(`${dbPath}-`) ? [fd] : [];
    } catch {
      return [];
    }
  });
}

async function bindLoopbackPortOnce(port: number): Promise<void> {
  const probe = createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once("error", reject);
    probe.listen({ host: "127.0.0.1", port }, () => {
      probe.off("error", reject);
      resolve();
    });
  });
  await new Promise<void>((resolve) => probe.close(() => resolve()));
}

test("openHub stop runs every cleanup step on partial failure and retains the instance until its port and database files close", async () => {
  using scratch = enrollmentScratch();
  const hub = await openHub(scratch, "hub", {
    push: { vapid: makeVapid(scratch.directory) },
  });
  assert(hub.push);
  const hostPort = Number(hub.listeners.host.port);
  const hubDb = hub.config.databasePath;
  const pushDb = pushStorePath(hubDb);
  if (process.platform === "linux") {
    expect(openDbFds(hubDb).length).toBeGreaterThan(0);
    expect(openDbFds(pushDb).length).toBeGreaterThan(0);
  }
  const realPushClose = hub.push.store.close.bind(hub.push.store);
  const realHubDispose = hub.hub[Symbol.dispose].bind(hub.hub);
  let pushCloseCalls = 0;
  let hubDisposeCalls = 0;
  using _pushClose = spyOn(hub.push.store, "close").mockImplementation(() => {
    pushCloseCalls += 1;
    if (pushCloseCalls === 1) throw new Error("one-shot push close failure");
    realPushClose();
  });
  using _hubDispose = spyOn(hub.hub, Symbol.dispose).mockImplementation(() => {
    hubDisposeCalls += 1;
    if (hubDisposeCalls === 1)
      throw new Error("one-shot storage close failure");
    realHubDispose();
  });

  let firstError: unknown;
  try {
    await hub[Symbol.asyncDispose]();
  } catch (error) {
    firstError = error;
  }
  expect(firstError).toBeInstanceOf(HubFixtureError);
  const cause = (firstError as HubFixtureError).cause;
  expect(cause).toBeInstanceOf(AggregateError);
  expect(
    (cause as AggregateError).errors.map((error) => String(error)),
  ).toEqual([
    expect.stringContaining("one-shot push close failure"),
    expect.stringContaining("one-shot storage close failure"),
  ]);
  expect(hubDisposeCalls).toBe(1);
  await bindLoopbackPortOnce(hostPort);
  expect(hub.hub).toBeDefined();
  if (process.platform === "linux") {
    expect(openDbFds(hubDb).length).toBeGreaterThan(0);
    expect(openDbFds(pushDb).length).toBeGreaterThan(0);
  }

  await hub[Symbol.asyncDispose]();
  expect(pushCloseCalls).toBe(2);
  expect(hubDisposeCalls).toBe(2);
  expect(() => hub.hub).toThrow("the Hub is stopped");
  if (process.platform === "linux") {
    expect(openDbFds(hubDb)).toEqual([]);
    expect(openDbFds(pushDb)).toEqual([]);
  }
  await bindLoopbackPortOnce(hostPort);
});

function isListeningOnPort(server: HttpServer, port: number): boolean {
  const address = server.address();
  return (
    address !== null && typeof address !== "string" && address.port === port
  );
}

test("openHub stop retries only the still-open listener after a one-time close failure", async () => {
  using scratch = enrollmentScratch();
  const hub = await openHub(scratch, "hub");
  const hostPort = Number(hub.listeners.host.port);
  const hubDb = hub.config.databasePath;
  if (process.platform === "linux") {
    expect(openDbFds(hubDb).length).toBeGreaterThan(0);
  }
  const realClose = HttpServer.prototype.close;
  let hostServer: HttpServer | undefined;
  const closeCalls = new Map<HttpServer, number>();
  let failHostClose = 1;
  using _close = spyOn(HttpServer.prototype, "close").mockImplementation(
    function (this: HttpServer, callback?: (err?: Error) => void) {
      if (!hostServer && isListeningOnPort(this, hostPort)) hostServer = this;
      closeCalls.set(this, (closeCalls.get(this) ?? 0) + 1);
      if (this === hostServer && failHostClose > 0 && callback) {
        failHostClose -= 1;
        queueMicrotask(() =>
          callback(new Error("simulated listener close failure")),
        );
        return this;
      }
      return realClose.call(this, callback);
    },
  );

  try {
    await expect(hub[Symbol.asyncDispose]()).rejects.toThrow(
      "listener-close-failed",
    );
    if (process.platform === "linux") {
      expect(openDbFds(hubDb)).toEqual([]);
    }
    expect(Number(hub.listeners.host.port)).toBe(hostPort);
    await expect(bindLoopbackPortOnce(hostPort)).rejects.toMatchObject({
      code: "EADDRINUSE",
    });

    await hub[Symbol.asyncDispose]();
    expect(() => hub.hub).toThrow("the Hub is stopped");
    expect(hostServer).toBeDefined();
    if (hostServer) expect(closeCalls.get(hostServer)).toBe(2);
    for (const [server, count] of closeCalls) {
      if (server !== hostServer) expect(count).toBe(1);
    }
    await bindLoopbackPortOnce(hostPort);
  } finally {
    failHostClose = 0;
    if (hostServer?.listening) {
      await new Promise<void>((resolve) =>
        realClose.call(hostServer, () => resolve()),
      );
    }
  }
});

test("openHub stop keeps reporting listener-close-failed across repeated failures while the socket stays open", async () => {
  using scratch = enrollmentScratch();
  const hub = await openHub(scratch, "hub");
  const hostPort = Number(hub.listeners.host.port);
  const hubDb = hub.config.databasePath;
  const realClose = HttpServer.prototype.close;
  let hostServer: HttpServer | undefined;
  const closeCalls = new Map<HttpServer, number>();
  let failHostClose = 2;
  using _close = spyOn(HttpServer.prototype, "close").mockImplementation(
    function (this: HttpServer, callback?: (err?: Error) => void) {
      if (!hostServer && isListeningOnPort(this, hostPort)) hostServer = this;
      closeCalls.set(this, (closeCalls.get(this) ?? 0) + 1);
      if (this === hostServer && failHostClose > 0 && callback) {
        failHostClose -= 1;
        queueMicrotask(() =>
          callback(new Error("simulated listener close failure")),
        );
        return this;
      }
      return realClose.call(this, callback);
    },
  );

  try {
    await expect(hub[Symbol.asyncDispose]()).rejects.toThrow(
      "listener-close-failed",
    );
    await expect(bindLoopbackPortOnce(hostPort)).rejects.toMatchObject({
      code: "EADDRINUSE",
    });

    await expect(hub[Symbol.asyncDispose]()).rejects.toThrow(
      "listener-close-failed",
    );
    expect(hostServer).toBeDefined();
    if (hostServer) expect(closeCalls.get(hostServer)).toBe(2);
    for (const [server, count] of closeCalls) {
      if (server !== hostServer) expect(count).toBe(1);
    }
    await expect(bindLoopbackPortOnce(hostPort)).rejects.toMatchObject({
      code: "EADDRINUSE",
    });

    await hub[Symbol.asyncDispose]();
    if (hostServer) expect(closeCalls.get(hostServer)).toBe(3);
    for (const [server, count] of closeCalls) {
      if (server !== hostServer) expect(count).toBe(1);
    }
    if (process.platform === "linux") {
      expect(openDbFds(hubDb)).toEqual([]);
    }
    await bindLoopbackPortOnce(hostPort);
  } finally {
    failHostClose = 0;
    if (hostServer?.listening) {
      await new Promise<void>((resolve) =>
        realClose.call(hostServer, () => resolve()),
      );
    }
  }
});

test("a refused restart on an occupied port closes recovered storage and push store", async () => {
  using scratch = enrollmentScratch();
  const taken = createServer();
  taken.listen({ host: "127.0.0.1", port: 0 });
  await once(taken, "listening");
  const takenPort = (taken.address() as AddressInfo).port;
  let hubDb = "";
  let pushDb = "";
  try {
    await using hub = await openHub(scratch, "hub", {
      push: { vapid: makeVapid(scratch.directory) },
    });
    hubDb = hub.config.databasePath;
    pushDb = pushStorePath(hubDb);
    if (process.platform === "linux") {
      expect(openDbFds(hubDb).length).toBeGreaterThan(0);
      expect(openDbFds(pushDb).length).toBeGreaterThan(0);
    }
    await expect(hub.restart(takenPort)).rejects.toThrow(
      "listener-bind-failed",
    );
    if (process.platform === "linux") {
      expect(openDbFds(hubDb)).toEqual([]);
      expect(openDbFds(pushDb)).toEqual([]);
    }
  } finally {
    await new Promise<void>((resolve) => taken.close(() => resolve()));
  }
  if (process.platform === "linux") {
    expect(openDbFds(hubDb)).toEqual([]);
    expect(openDbFds(pushDb)).toEqual([]);
  }
});
