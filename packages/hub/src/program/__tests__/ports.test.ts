import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  randomInt,
  randomUUID,
} from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { request as httpRequest, Server as HttpServer } from "node:http";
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

type TestHubListener = "host" | "webhooks" | "feed";
const TEST_HUB_LISTENERS: readonly TestHubListener[] = [
  "host",
  "webhooks",
  "feed",
];

interface TestHubIdentity {
  readonly instanceId: string;
  readonly publicKey: string;
  readonly clockMs: number;
}

function matchPort(server: HttpServer | NetServer, port: number): boolean {
  const address = server.address() as AddressInfo | string | null;
  return (
    address !== null && typeof address !== "string" && address.port === port
  );
}

function isThisHubReply(
  statusCode: number | undefined,
  headers: Record<string, string | string[] | undefined>,
  rawBody: string,
  listener: TestHubListener,
  traceId: string,
  identity: TestHubIdentity,
): boolean {
  if (statusCode === undefined) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return false;
  }
  if (typeof parsed !== "object" || parsed === null) return false;
  const body = parsed as {
    kind?: unknown;
    v?: unknown;
    meta?: { serverTimeMs?: unknown; traceId?: unknown };
  };
  if (
    body.kind !== "error" ||
    body.v !== 1 ||
    body.meta?.traceId !== traceId ||
    body.meta?.serverTimeMs !== identity.clockMs
  ) {
    return false;
  }
  if (listener === "host") {
    return (
      headers["x-jig-instance-id"] === identity.instanceId &&
      headers["x-jig-public-key"] === identity.publicKey &&
      typeof headers["x-jig-signature"] === "string" &&
      headers["x-jig-signature"].length > 0
    );
  }
  return true;
}

/**
 * Probes a TCP port without binding it. Returns true only when this Hub's own
 * listener still answers with its unique clock, trace echo, and host key.
 */
async function answersAsThisHub(
  port: number,
  listener: TestHubListener,
  identity: TestHubIdentity,
): Promise<boolean> {
  const traceId = randomBytes(16).toString("hex");
  return await new Promise<boolean>((resolve) => {
    let settled = false;
    let responded = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path: "/__ports-probe__",
        method: "GET",
        agent: false,
        headers: {
          connection: "close",
          traceparent: `00-${traceId}-0123456789abcdef-01`,
        },
      },
      (res) => {
        responded = true;
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer | string) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += buf.length;
          if (size > 65_536) {
            req.destroy();
            finish(false);
            return;
          }
          chunks.push(buf);
        });
        res.on("end", () => {
          finish(
            isThisHubReply(
              res.statusCode,
              res.headers,
              Buffer.concat(chunks).toString("utf8"),
              listener,
              traceId,
              identity,
            ),
          );
        });
        res.on("error", () => finish(false));
        res.on("aborted", () => finish(false));
        res.on("close", () => finish(false));
      },
    );
    timer = setTimeout(() => {
      req.destroy();
      req.socket?.destroy();
      finish(false);
    }, 1_000);
    req.on("error", () => finish(false));
    req.on("close", () => {
      if (!responded) finish(false);
    });
    req.end();
  });
}

async function expectListenerOpen(
  handle: HttpServer | NetServer,
  port: number,
  listener: TestHubListener,
  identity: TestHubIdentity,
): Promise<void> {
  expect(handle.listening).toBe(true);
  expect(matchPort(handle, port)).toBe(true);
  expect(await answersAsThisHub(port, listener, identity)).toBe(true);
}

async function expectListenerClosed(
  handle: HttpServer | NetServer,
  port: number,
  listener: TestHubListener,
  identity: TestHubIdentity,
): Promise<void> {
  const answering = await answersAsThisHub(port, listener, identity);
  expect({
    listening: handle.listening,
    address: handle.address(),
    answering,
  }).toEqual({
    listening: false,
    address: null,
    answering: false,
  });
}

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
    let running:
      | Awaited<ReturnType<typeof startTestHub>>["running"]
      | undefined;
    try {
      const started = await startTestHub(reserved);
      running = started.running;
      for (const name of TEST_HUB_LISTENERS) {
        await expectListenerOpen(
          started.handles[name],
          started.ports[name],
          name,
          started.identity,
        );
      }
      const stopped = await running.stop(1_000);
      expect(stopped).toEqual({ ok: true, value: undefined });
      await Promise.all(
        TEST_HUB_LISTENERS.map((name) =>
          expectListenerClosed(
            started.handles[name],
            started.ports[name],
            name,
            started.identity,
          ),
        ),
      );
    } finally {
      await running?.stop(1_000);
      if (reserved) await reserved[Symbol.asyncDispose]();
    }
  },
);

async function startTestHub(
  reserved?: Awaited<ReturnType<typeof reserveListeners>>,
) {
  const instanceId = `ports-test-${randomUUID()}`;
  const signingKey = generateKeyPairSync("ed25519").privateKey;
  const publicKey = createPublicKey(signingKey).export({ format: "jwk" }).x;
  expect(typeof publicKey).toBe("string");
  if (typeof publicKey !== "string") {
    throw new Error("Could not export test Hub public key");
  }
  const clockMs = randomInt(100_000_000, 999_999_999);
  const listened: HttpServer[] = [];
  const realListen = HttpServer.prototype.listen;
  using _listen = reserved
    ? undefined
    : spyOn(HttpServer.prototype, "listen").mockImplementation(function (
        this: HttpServer,
        ...args: unknown[]
      ) {
        listened.push(this);
        return Reflect.apply(realListen, this, args) as HttpServer;
      } as typeof HttpServer.prototype.listen);
  const started = await startHub({
    instanceId,
    recoveryEpoch: 1,
    now: () => clockMs,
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
    signingKey,
    onDefect: () => undefined,
  });
  expect(started.ok).toBe(true);
  if (!started.ok) throw new Error(started.failure.reason);
  const running = started.value;
  const ports: Record<TestHubListener, number> = {
    host: Number(running.listeners.host.port),
    webhooks: Number(running.listeners.webhooks.port),
    feed: Number(running.listeners.feed.port),
  };
  const handleFor = (name: TestHubListener): HttpServer | NetServer => {
    const server = reserved
      ? reserved.servers[name]
      : listened.find((candidate) => matchPort(candidate, ports[name]));
    expect(server).toBeDefined();
    if (!server) throw new Error(`Missing ${name} listener handle`);
    return server;
  };
  const handles: Record<TestHubListener, HttpServer | NetServer> = {
    host: handleFor("host"),
    webhooks: handleFor("webhooks"),
    feed: handleFor("feed"),
  };
  return {
    running,
    ports,
    handles,
    identity: { instanceId, publicKey, clockMs } satisfies TestHubIdentity,
  };
}

function forceCloseHandle(
  handle: HttpServer | NetServer,
  realHttpClose: typeof HttpServer.prototype.close,
  realNetClose: typeof NetServer.prototype.close,
): Promise<void> {
  if (!handle.listening) return Promise.resolve();
  return new Promise<void>((resolve) => {
    if (handle instanceof HttpServer) {
      realHttpClose.call(handle, () => resolve());
    } else {
      realNetClose.call(handle, () => resolve());
    }
  });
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
    const closeCalls = new Map<HttpServer | NetServer, number>();
    let remainingFailures: number = failuresBeforeClose;
    let activeHandles: (HttpServer | NetServer)[] = [];

    try {
      const { running, ports, handles, identity } =
        await startTestHub(reserved);
      const hostTarget = handles.host;
      activeHandles = Object.values(handles);
      const hubHandles = new Set<HttpServer | NetServer>(activeHandles);
      for (const name of TEST_HUB_LISTENERS) {
        await expectListenerOpen(handles[name], ports[name], name, identity);
      }

      const interceptClose = <T extends HttpServer | NetServer>(
        server: T,
        active: boolean,
        realClose: T["close"],
        callback: ((err?: Error) => void) | undefined,
        message: string,
      ): T => {
        if (active && hubHandles.has(server)) {
          closeCalls.set(server, (closeCalls.get(server) ?? 0) + 1);
          if (server === hostTarget && remainingFailures > 0 && callback) {
            remainingFailures -= 1;
            queueMicrotask(() => callback(new Error(message)));
            return server;
          }
        }
        realClose.call(server, callback);
        return server;
      };
      using _httpClose = spyOn(
        HttpServer.prototype,
        "close",
      ).mockImplementation(function (
        this: HttpServer,
        callback?: (err?: Error) => void,
      ) {
        return interceptClose(
          this,
          !useReserved,
          realHttpClose,
          callback,
          "simulated http close failure",
        );
      });
      using _netClose = spyOn(NetServer.prototype, "close").mockImplementation(
        function (this: NetServer, callback?: (err?: Error) => void) {
          return interceptClose(
            this,
            useReserved,
            realNetClose,
            callback,
            "simulated reservation close failure",
          );
        },
      );

      for (let attempt = 1; attempt <= failuresBeforeClose; attempt++) {
        const failedStop = await running.stop(1_000);
        expect(failedStop).toMatchObject({
          ok: false,
          failure: { code: "listener-close-failed" },
        });
        expect(closeCalls.get(hostTarget)).toBe(attempt);
        expect(closeCalls.get(handles.webhooks)).toBe(1);
        expect(closeCalls.get(handles.feed)).toBe(1);
        await expectListenerOpen(hostTarget, ports.host, "host", identity);
        await expect(
          reserveListeners({ host: loopback(ports.host) }),
        ).rejects.toMatchObject({ code: "listener-bind-failed" });
        await expectListenerClosed(
          handles.webhooks,
          ports.webhooks,
          "webhooks",
          identity,
        );
        await expectListenerClosed(handles.feed, ports.feed, "feed", identity);
      }

      const finalStop = await running.stop(1_000);
      expect(finalStop).toEqual({ ok: true, value: undefined });
      expect(closeCalls.get(hostTarget)).toBe(failuresBeforeClose + 1);
      expect(closeCalls.get(handles.webhooks)).toBe(1);
      expect(closeCalls.get(handles.feed)).toBe(1);
      await Promise.all(
        TEST_HUB_LISTENERS.map((name) =>
          expectListenerClosed(handles[name], ports[name], name, identity),
        ),
      );
    } finally {
      remainingFailures = 0;
      await Promise.all(
        activeHandles.map((handle) =>
          forceCloseHandle(handle, realHttpClose, realNetClose),
        ),
      );
      if (reserved) await reserved[Symbol.asyncDispose]();
    }
  },
);
