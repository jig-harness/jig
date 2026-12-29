import { createPrivateKey } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { Server as HttpServer } from "node:http";
import {
  type AddressInfo,
  connect,
  createServer,
  Server as NetServer,
  type Server,
} from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, spyOn, test } from "bun:test";
import { EMPTY_RECOVERY_CHECKPOINT } from "../../recovery-log/port.ts";
import { startHub } from "../../server.ts";
import { bindUnixSocket } from "../../server/unix-socket.ts";
import { HUB_SCHEMA_VERSION } from "../../storage/version.ts";
import { reserveListeners } from "../ports.ts";

const loopback = (port: number) => ({ hostname: "127.0.0.1", port });

/**
 * Binds again the port `use` held and released. A released port is anyone's, so
 * the scenario starts over on a new one when another process took it; a release
 * that freed nothing fails every attempt.
 */
async function freesItsPort(use: () => Promise<number>) {
  for (let attempt = 1; ; attempt++) {
    const port = await use();
    try {
      await using again = await reserveListeners({ host: loopback(port) });
      expect(again.servers.host).toBeDefined();
      return;
    } catch (error) {
      const { code } = error as { code?: string };
      if (code !== "listener-bind-failed" || attempt === 5) throw error;
    }
  }
}

/** Holds listeners on ports the system picks, and answers the host's. */
async function holding<T>(use: (port: number) => Promise<T>) {
  await using held = await reserveListeners({
    host: loopback(0),
    feed: loopback(0),
  });
  const { port } = (held.servers.host as Server).address() as { port: number };
  await use(port);
  return port;
}

test("listeners are held together until the start releases them", async () => {
  await freesItsPort(() =>
    // Another start on the same port is refused while the first holds it.
    holding((port) =>
      expect(reserveListeners({ host: loopback(port) })).rejects.toMatchObject({
        code: "listener-bind-failed",
      }),
    ),
  );
  // Two listeners on one address are refused, and nothing stays held.
  await freesItsPort(async () => {
    const port = await holding(async () => undefined);
    await expect(
      reserveListeners({ host: loopback(port), feed: loopback(port) }),
    ).rejects.toMatchObject({ code: "listener-bind-failed" });
    return port;
  });
});

async function makeStaleSocket(socketPath: string): Promise<void> {
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `import { createServer } from "node:net"; createServer().listen(${JSON.stringify(socketPath)}, () => console.log("READY")); setInterval(() => {}, 10_000);`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const reader = child.stdout.getReader();
  const chunk = await reader.read();
  reader.releaseLock();
  expect(new TextDecoder().decode(chunk.value)).toContain("READY");
  child.kill(9);
  await child.exited;
  expect(lstatSync(socketPath).isSocket()).toBe(true);
}

async function canConnect(socketPath: string): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    const client = connect({ path: socketPath });
    client.once("connect", () => {
      client.destroy();
      resolve(true);
    });
    client.once("error", () => {
      client.destroy();
      resolve(false);
    });
  });
}

test("Unix feed listener refuses a live socket and replaces only a stale socket", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-ports-unix-"));
  try {
    chmodSync(dir, 0o700);
    const livePath = join(dir, "live.sock");
    const liveServer = createServer();
    await new Promise<void>((resolve) => liveServer.listen(livePath, resolve));
    try {
      // reserveListeners refuses a live server and leaves its socket reachable.
      await expect(
        reserveListeners({ feed: { path: livePath } }),
      ).rejects.toMatchObject({ code: "listener-bind-failed" });
      expect(await canConnect(livePath)).toBe(true);

      // startHub unreserved bind also refuses a live server and leaves it reachable.
      const started = await startHub({
        instanceId: "hub",
        recoveryEpoch: 1,
        startup: {
          expectedManifestDigest: "a".repeat(64),
          expectedPackageDigest: "b".repeat(64),
          packageDigest: "b".repeat(64),
          compatiblePackageDigests: [],
          schemaVersion: HUB_SCHEMA_VERSION,
          recovery: {
            local: EMPTY_RECOVERY_CHECKPOINT,
            anchor: EMPTY_RECOVERY_CHECKPOINT,
            recoveryEpoch: 1,
            quarantineEndsAtMs: null,
          },
        },
        listeners: {
          host: loopback(0),
          webhooks: loopback(0),
          feed: { path: livePath },
        },
        authMode: "front",
        dashboardOrigin: "https://machine.example.ts.net:8450",
        signingKey: createPrivateKey(
          "-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n-----END PRIVATE KEY-----\n",
        ),
        onDefect: () => undefined,
      });
      expect(started.ok).toBe(false);
      if (!started.ok)
        expect(started.failure.code).toBe("listener-bind-failed");
      expect(await canConnect(livePath)).toBe(true);
    } finally {
      await new Promise<void>((resolve) => liveServer.close(() => resolve()));
    }

    // A second reserveListeners refuses an active maxConnections=0 reservation.
    const reservedPath = join(dir, "reserved.sock");
    await using held = await reserveListeners({
      feed: { path: reservedPath },
    });
    expect(held.servers.feed).toBeDefined();
    await expect(
      reserveListeners({ feed: { path: reservedPath } }),
    ).rejects.toMatchObject({ code: "listener-bind-failed" });

    // A genuinely stale socket is removed and replaced cleanly.
    const stalePath = join(dir, "stale.sock");
    await makeStaleSocket(stalePath);
    await using rebound = await reserveListeners({ feed: { path: stalePath } });
    expect(rebound.servers.feed).toBeDefined();
    expect(lstatSync(stalePath).mode & 0o777).toBe(0o600);

    // A regular file at the socket path is refused without unlinking it.
    const filePath = join(dir, "not-a-socket");
    writeFileSync(filePath, "keep");
    await expect(
      reserveListeners({ feed: { path: filePath } }),
    ).rejects.toMatchObject({ code: "listener-bind-failed" });
    expect(lstatSync(filePath).isFile()).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const UNIX_SOCKET = join(import.meta.dir, "../../server/unix-socket.ts");

/** Another process that stays inside its bind of `socketPath`, with the stale
 * socket gone and nothing listening yet. */
async function bindingElsewhere(socketPath: string) {
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `import { bindUnixSocket } from ${JSON.stringify(UNIX_SOCKET)};
await bindUnixSocket(${JSON.stringify(socketPath)}, () => {
  console.log("BINDING");
  return new Promise(() => setInterval(() => {}, 10_000));
});`,
    ],
    { stdout: "pipe", stderr: "inherit" },
  );
  const reader = child.stdout.getReader();
  const chunk = await reader.read();
  reader.releaseLock();
  expect(new TextDecoder().decode(chunk.value)).toContain("BINDING");
  return child;
}

test("only one start at a time replaces a stale socket and binds it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-ports-race-"));
  try {
    chmodSync(dir, 0o700);
    const socketPath = join(dir, "feed.sock");

    // A start inside its bind is seen by another one before that one looks at
    // the socket: the stale inode is still there, and neither removes it.
    await makeStaleSocket(socketPath);
    const server = createServer();
    try {
      await bindUnixSocket(socketPath, async () => {
        await makeStaleSocket(socketPath);
        const { ino } = lstatSync(socketPath);
        await expect(
          reserveListeners({ feed: { path: socketPath } }),
        ).rejects.toMatchObject({ code: "listener-bind-failed" });
        expect(lstatSync(socketPath).ino).toBe(ino);
        rmSync(socketPath);
        await new Promise<void>((resolve) =>
          server.listen(socketPath, resolve),
        );
      });
      expect(await canConnect(socketPath)).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // The same holds between processes, and a killed start leaves no lock.
    await makeStaleSocket(socketPath);
    const child = await bindingElsewhere(socketPath);
    try {
      await expect(
        reserveListeners({ feed: { path: socketPath } }),
      ).rejects.toMatchObject({ code: "listener-bind-failed" });
    } finally {
      child.kill(9);
      await child.exited;
    }
    await using rebound = await reserveListeners({
      feed: { path: socketPath },
    });
    expect(rebound.servers.feed).toBeDefined();
    expect(lstatSync(`${socketPath}.lock`).mode & 0o777).toBe(0o600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("chmod failure after Unix listen rejects with listener-bind-failed and releases prior reservations", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-ports-chmod-"));
  try {
    chmodSync(dir, 0o700);
    const socketPath = join(dir, "feed.sock");
    await freesItsPort(async () => {
      const port = await holding(async () => undefined);
      await expect(
        reserveListeners(
          { host: loopback(port), feed: { path: socketPath } },
          {
            chmod: () => {
              throw new Error("simulated chmod failure");
            },
          },
        ),
      ).rejects.toMatchObject({ code: "listener-bind-failed" });
      // The host port was released when chmod failed.
      return port;
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each([false, true])(
  "startHub releases its TCP listener port when stopped (reserved=%s)",
  async (useReserved) => {
    const reserved = useReserved
      ? await reserveListeners({
          host: loopback(0),
          webhooks: loopback(0),
          feed: loopback(0),
        })
      : undefined;
    let ports: { host: number; webhooks: number; feed: number };
    try {
      const started = await startHub({
        instanceId: "hub",
        recoveryEpoch: 1,
        startup: {
          expectedManifestDigest: "a".repeat(64),
          expectedPackageDigest: "b".repeat(64),
          packageDigest: "b".repeat(64),
          compatiblePackageDigests: [],
          schemaVersion: HUB_SCHEMA_VERSION,
          recovery: {
            local: EMPTY_RECOVERY_CHECKPOINT,
            anchor: EMPTY_RECOVERY_CHECKPOINT,
            recoveryEpoch: 1,
            quarantineEndsAtMs: null,
          },
        },
        listeners: {
          host: loopback(0),
          webhooks: loopback(0),
          feed: loopback(0),
        },
        ...(reserved ? { reservations: reserved.servers } : {}),
        authMode: "front",
        dashboardOrigin: "https://machine.example.ts.net:8450",
        signingKey: createPrivateKey(
          "-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n-----END PRIVATE KEY-----\n",
        ),
        onDefect: () => undefined,
      });
      expect(started.ok).toBe(true);
      if (!started.ok) throw new Error(started.failure.reason);
      ports = {
        host: Number(started.value.listeners.host.port),
        webhooks: Number(started.value.listeners.webhooks.port),
        feed: Number(started.value.listeners.feed.port),
      };
      const stopped = await started.value.stop(1_000);
      expect(stopped).toEqual({ ok: true, value: undefined });
    } catch (error) {
      if (reserved) await reserved[Symbol.asyncDispose]();
      throw error;
    }
    await using again = await reserveListeners({
      host: loopback(ports.host),
      webhooks: loopback(ports.webhooks),
      feed: loopback(ports.feed),
    });
    expect(again.servers.host).toBeDefined();
    expect(again.servers.webhooks).toBeDefined();
    expect(again.servers.feed).toBeDefined();
  },
);

async function startTestHub(
  reserved?: Awaited<ReturnType<typeof reserveListeners>>,
) {
  const started = await startHub({
    instanceId: "hub",
    recoveryEpoch: 1,
    startup: {
      expectedManifestDigest: "a".repeat(64),
      expectedPackageDigest: "b".repeat(64),
      packageDigest: "b".repeat(64),
      compatiblePackageDigests: [],
      schemaVersion: HUB_SCHEMA_VERSION,
      recovery: {
        local: EMPTY_RECOVERY_CHECKPOINT,
        anchor: EMPTY_RECOVERY_CHECKPOINT,
        recoveryEpoch: 1,
        quarantineEndsAtMs: null,
      },
    },
    listeners: {
      host: loopback(0),
      webhooks: loopback(0),
      feed: loopback(0),
    },
    ...(reserved ? { reservations: reserved.servers } : {}),
    authMode: "front",
    dashboardOrigin: "https://machine.example.ts.net:8450",
    signingKey: createPrivateKey(
      "-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n-----END PRIVATE KEY-----\n",
    ),
    onDefect: () => undefined,
  });
  expect(started.ok).toBe(true);
  if (!started.ok) throw new Error(started.failure.reason);
  return started.value;
}

test.each([
  [false, 1],
  [false, 2],
  [true, 1],
  [true, 2],
] as const)(
  "startHub stop retries only still-open listeners (reserved=%s, failures=%i)",
  async (useReserved, failuresBeforeClose) => {
    const reserved = useReserved
      ? await reserveListeners({
          host: loopback(0),
          webhooks: loopback(0),
          feed: loopback(0),
        })
      : undefined;
    const realHttpClose = HttpServer.prototype.close;
    const realNetClose = NetServer.prototype.close;
    let hostTarget: HttpServer | NetServer | undefined;
    const closeCalls = new Map<HttpServer | NetServer, number>();
    let remainingFailures: number = failuresBeforeClose;
    let hostPort = 0;

    const matchPort = (server: HttpServer | NetServer) => {
      const address = server.address() as AddressInfo | string | null;
      return (
        address !== null &&
        typeof address !== "string" &&
        address.port === hostPort
      );
    };

    using _httpClose = spyOn(HttpServer.prototype, "close").mockImplementation(
      function (this: HttpServer, callback?: (err?: Error) => void) {
        if (!useReserved) {
          if (!hostTarget && matchPort(this)) hostTarget = this;
          closeCalls.set(this, (closeCalls.get(this) ?? 0) + 1);
          if (this === hostTarget && remainingFailures > 0 && callback) {
            remainingFailures -= 1;
            queueMicrotask(() =>
              callback(new Error("simulated http close failure")),
            );
            return this;
          }
        }
        return realHttpClose.call(this, callback);
      },
    );
    using _netClose = spyOn(NetServer.prototype, "close").mockImplementation(
      function (this: NetServer, callback?: (err?: Error) => void) {
        if (useReserved) {
          if (!hostTarget && matchPort(this)) hostTarget = this;
          closeCalls.set(this, (closeCalls.get(this) ?? 0) + 1);
          if (this === hostTarget && remainingFailures > 0 && callback) {
            remainingFailures -= 1;
            queueMicrotask(() =>
              callback(new Error("simulated reservation close failure")),
            );
            return this;
          }
        }
        return realNetClose.call(this, callback);
      },
    );

    const running = await startTestHub(reserved);
    hostPort = Number(running.listeners.host.port);
    try {
      for (let attempt = 1; attempt <= failuresBeforeClose; attempt++) {
        const failedStop = await running.stop(1_000);
        expect(failedStop).toMatchObject({
          ok: false,
          failure: { code: "listener-close-failed" },
        });
        expect(hostTarget).toBeDefined();
        if (hostTarget) expect(closeCalls.get(hostTarget)).toBe(attempt);
        for (const [server, count] of closeCalls) {
          if (server !== hostTarget) expect(count).toBe(1);
        }
        await expect(
          reserveListeners({ host: loopback(hostPort) }),
        ).rejects.toMatchObject({ code: "listener-bind-failed" });
      }

      const finalStop = await running.stop(1_000);
      expect(finalStop).toEqual({ ok: true, value: undefined });
      if (hostTarget) {
        expect(closeCalls.get(hostTarget)).toBe(failuresBeforeClose + 1);
      }
      for (const [server, count] of closeCalls) {
        if (server !== hostTarget) expect(count).toBe(1);
      }
      await using again = await reserveListeners({ host: loopback(hostPort) });
      expect(again.servers.host).toBeDefined();
    } finally {
      remainingFailures = 0;
      if (hostTarget?.listening) {
        await new Promise<void>((resolve) => {
          if (hostTarget instanceof HttpServer) {
            realHttpClose.call(hostTarget, () => resolve());
          } else if (hostTarget) {
            realNetClose.call(hostTarget, () => resolve());
          } else {
            resolve();
          }
        });
      }
      if (reserved) await reserved[Symbol.asyncDispose]();
    }
  },
);
