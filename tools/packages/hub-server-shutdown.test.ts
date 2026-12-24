import { expect, test } from "bun:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdtempSync,
  readSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openEnrollmentState } from "../../packages/dispatcher/src/enrollment/state.ts";
import { reserveListeners } from "../../packages/hub/src/program/ports.ts";
import {
  LAST_LINES_MS,
  listenerDrainMs,
} from "../../packages/hub/src/program/shutdown.ts";
import { startHub } from "../../packages/hub/src/server.ts";
import { HUB_SCHEMA_VERSION } from "../../packages/hub/src/storage/version.ts";
import { openPipe } from "../procedures/pipe.ts";
import { eventually } from "./dispatcher-host-fixture.ts";
import { signedBy } from "./hub-enrollment-fixture.ts";
import { withProgram } from "./hub-program-install.ts";
import {
  CLOCK_MS,
  HubFixtureError,
  INSTANCE_ID,
  MANIFEST_DIGEST,
  ORIGIN,
  RECOVERY_EPOCH,
} from "./hub-server-data.ts";

const PACKAGE_DIGEST = "b".repeat(64);
const LOOPBACK = { hostname: "127.0.0.1", port: 0 };
const EMPTY_HEAD = {
  seq: 0,
  digest: `sha256:${createHash("sha256").digest("hex")}`,
};

function recordOf(line: string | undefined) {
  try {
    const value: unknown = JSON.parse(line ?? "");
    return typeof value === "object" && value !== null
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

const logAt = (recoveryLogPath: string) => ({
  recoveryLogPath,
  recoveryUrlFile: undefined,
  recoveryOperatorUrlFile: undefined,
});

async function openReservedHub(onRequest: () => Promise<void>) {
  const reserved = await reserveListeners({
    webhooks: LOOPBACK,
    host: LOOPBACK,
    feed: LOOPBACK,
    auth: LOOPBACK,
  });
  const { privateKey } = generateKeyPairSync("ed25519");
  const started = await startHub({
    instanceId: INSTANCE_ID,
    recoveryEpoch: RECOVERY_EPOCH,
    dashboardOrigin: ORIGIN,
    authMode: "hub",
    listeners: {
      webhooks: LOOPBACK,
      host: LOOPBACK,
      feed: LOOPBACK,
      auth: LOOPBACK,
    },
    reservations: reserved.servers,
    signingKey: privateKey,
    now: () => CLOCK_MS,
    auth: {
      webhook: () => true,
    },
    handlers: {
      webhooks: {
        github: async () => {
          await onRequest();
          return { status: 200, message: { accepted: true } };
        },
      },
    },
    startup: {
      packageDigest: PACKAGE_DIGEST,
      expectedPackageDigest: PACKAGE_DIGEST,
      expectedManifestDigest: MANIFEST_DIGEST,
      schemaVersion: HUB_SCHEMA_VERSION,
      recovery: {
        local: EMPTY_HEAD,
        anchor: EMPTY_HEAD,
        recoveryEpoch: RECOVERY_EPOCH,
        quarantineEndsAtMs: null,
      },
    },
  });
  if (!started.ok) {
    await reserved[Symbol.asyncDispose]();
    throw new HubFixtureError(started.failure.reason);
  }
  return { reserved, hub: started.value };
}

function sendKeepAlive(port: number) {
  const body = '{"ok":true}';
  const socket = connect(port, "127.0.0.1");
  const reply = new Promise<string>((resolve, reject) => {
    let text = "";
    socket.on("error", reject);
    socket.on("data", (chunk) => {
      text += chunk.toString("utf8");
      if (text.includes("\r\n\r\n")) resolve(text);
    });
  });
  socket.once("connect", () => {
    socket.write(
      [
        "POST /webhooks/github HTTP/1.1",
        `Host: 127.0.0.1:${port}`,
        "Content-Type: application/json",
        "Connection: keep-alive",
        `Content-Length: ${Buffer.byteLength(body)}`,
        "",
        body,
      ].join("\r\n"),
    );
  });
  return { socket, reply };
}

test("hub.stop closes keep-alive connections promptly once in-flight replies finish", async () => {
  const arrived = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const { reserved, hub } = await openReservedHub(async () => {
    arrived.resolve();
    await finish.promise;
  });
  const port = Number(hub.listeners.webhooks.port);
  const { socket, reply } = sendKeepAlive(port);
  try {
    await arrived.promise;
    const before = performance.now();
    const stopping = hub.stop(3_000);
    finish.resolve();
    const headers = await reply;
    const outcome = await stopping;
    const elapsedMs = performance.now() - before;
    expect(outcome).toEqual({ ok: true, value: undefined });
    expect(headers.toLowerCase()).toContain("connection: close");
    expect(elapsedMs).toBeLessThan(1_000);
  } finally {
    socket.destroy();
    await hub.stop(0);
    await reserved[Symbol.asyncDispose]();
  }
});

test("hub.stop closes already-idle keep-alive connections without waiting for drainMs", async () => {
  const { reserved, hub } = await openReservedHub(async () => undefined);
  const port = Number(hub.listeners.webhooks.port);
  const { socket, reply } = sendKeepAlive(port);
  try {
    await reply;
    const before = performance.now();
    const outcome = await hub.stop(3_000);
    const elapsedMs = performance.now() - before;
    expect(outcome).toEqual({ ok: true, value: undefined });
    expect(elapsedMs).toBeLessThan(1_000);
  } finally {
    socket.destroy();
    await hub.stop(0);
    await reserved[Symbol.asyncDispose]();
  }
});

test("listenerDrainMs preserves the post-listener shutdown reserve after earlier disposals", () => {
  expect(listenerDrainMs(2_000, undefined, 10_000)).toBe(1_600);
  expect(listenerDrainMs(2_000, 10_000, 10_500)).toBe(1_100);
  expect(listenerDrainMs(2_000, 10_000, 10_800)).toBe(800);
  expect(listenerDrainMs(2_000, 10_000, 11_600)).toBe(0);
  expect(listenerDrainMs(2_000, 10_000, 12_500)).toBe(0);
});

test("installed Hub stops promptly on SIGTERM while a host holds a keep-alive feed poll", async () => {
  await withProgram(async ({ config, run, serve, enrollment, clock }) => {
    const dir = dirname(config.databasePath);
    const marker = join(dir, "feed-held");
    const markFeed = join(dir, "mark-feed.js");
    writeFileSync(
      markFeed,
      `const { writeFileSync } = require("node:fs");
const http = require("node:http");
let feeds = 0;
const origEmit = http.Server.prototype.emit;
http.Server.prototype.emit = function(event, req) {
  if (event === "request" && req?.url === "/v1/feed") {
    feeds += 1;
    if (feeds === 2) req.once("end", () => writeFileSync(${JSON.stringify(marker)}, ""));
  }
  return origEmit.apply(this, arguments);
};
`,
    );
    const overrides = {
      ...logAt(join(dir, "recovery-log.sqlite")),
      shutdownMs: 4_000,
    };
    run("provision", overrides);
    clock.set(-360_000);
    let heldFeed: ReturnType<ReturnType<typeof signedBy>> | undefined;
    let stoppedAt = 0;
    await serve(
      async ({ host }) => {
        clock.set(0);
        await enrollment(host).join();
        const enrolled = openEnrollmentState(
          join(dir, "state"),
          config.instanceId,
        ).current();
        const askFeed = (id: string, waitMs: number) =>
          signedBy(
            enrolled,
            enrolled,
            { now: () => Temporal.Now.instant().epochMilliseconds },
            "/v1/feed",
            {
              kind: "host.feed",
              v: 1,
              id,
              payload: { cursor: null, waitMs },
            },
          )();
        expect(await askFeed("warmup", 0)).toMatchObject({
          status: 200,
          kind: "host.batch",
        });
        heldFeed = askFeed("held-poll", 30_000);
        await eventually("held feed poll arrives", () => existsSync(marker));
        stoppedAt = performance.now();
      },
      { overrides, preload: markFeed },
    );
    const stopElapsedMs = performance.now() - stoppedAt;
    expect(await heldFeed).toMatchObject({
      status: 200,
      kind: "host.batch",
    });
    // Without closing keep-alive sockets on shutdown, serve() waits the full
    // drainMs (3,200 ms for shutdownMs: 4,000).
    expect(stopElapsedMs).toBeLessThan(2_000);
  });
}, 30_000);

async function serveWithPartialWebhook(options: {
  readonly shutdownMs: number;
  readonly adminDelayMs: number;
  readonly dbCloseDelayMs?: number;
}) {
  await withProgram(async ({ config, run, serve }) => {
    const dir = dirname(config.databasePath);
    const marker = join(dir, "partial-arrived");
    const dbClosed = join(dir, "db-closed");
    const overrides = {
      ...logAt(join(dir, "recovery-log.sqlite")),
      shutdownMs: options.shutdownMs,
    };
    const dbDelayPatch = options.dbCloseDelayMs
      ? `const { Database } = require("bun:sqlite");
let stopping = false;
process.on("SIGTERM", () => { stopping = true; });
const origDbClose = Database.prototype.close;
Database.prototype.close = function() {
  if (stopping) {
    stopping = false;
    const until = performance.now() + ${options.dbCloseDelayMs};
    while (performance.now() < until) {}
    writeFileSync(${JSON.stringify(dbClosed)}, "");
  }
  return origDbClose.apply(this, arguments);
};`
      : "";
    const preload = join(dir, "delay-shutdown.js");
    writeFileSync(
      preload,
      `const { writeFileSync } = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const origClose = http.Server.prototype.close;
http.Server.prototype.close = function(cb) {
  if (typeof this.address?.() === "string") {
    return setTimeout(() => origClose.call(this, cb), ${options.adminDelayMs});
  }
  return origClose.call(this, cb);
};
${dbDelayPatch}
const origEmit = net.Server.prototype.emit;
net.Server.prototype.emit = function(event, socket) {
  if (event === "connection" && typeof this.address?.() !== "string") {
    socket?.once("data", () => writeFileSync(${JSON.stringify(marker)}, ""));
  }
  return origEmit.apply(this, arguments);
};
`,
    );
    run("provision", overrides);
    const sockets: ReturnType<typeof connect>[] = [];
    try {
      await serve(
        async ({ webhooks }) => {
          const socket = connect(Number(new URL(webhooks).port), "127.0.0.1");
          socket.on("error", () => undefined);
          sockets.push(socket);
          await new Promise<void>((resolve) => socket.once("connect", resolve));
          // Keep the connection active (not idle) so hub.stop() must wait its drain budget.
          socket.write("POST /webhooks/github HTTP/1.1\r\n");
          await eventually("partial request arrives", () => existsSync(marker));
        },
        { overrides, preload },
      );
    } finally {
      for (const socket of sockets) socket.destroy();
    }
    if (options.dbCloseDelayMs) expect(existsSync(dbClosed)).toBe(true);
  });
}

test("installed Hub bounds listener draining by the remaining shutdown budget after earlier disposals", async () => {
  await serveWithPartialWebhook({ shutdownMs: 2_000, adminDelayMs: 800 });
}, 30_000);

test("installed Hub preserves the full post-listener reserve for storage close after slow earlier disposals", async () => {
  await serveWithPartialWebhook({
    shutdownMs: 3_000,
    adminDelayMs: 2_400,
    dbCloseDelayMs: 200,
  });
}, 30_000);

test("installed Hub names the stop step still running when the shutdown deadline fires", async () => {
  await withProgram(async ({ config, run, serve }) => {
    const dir = dirname(config.databasePath);
    const overrides = {
      ...logAt(join(dir, "recovery-log.sqlite")),
      shutdownMs: 400,
    };
    const preload = join(dir, "stall-admin-close.js");
    writeFileSync(
      preload,
      `const http = require("node:http");
const origClose = http.Server.prototype.close;
http.Server.prototype.close = function(cb) {
  if (typeof this.address?.() === "string") {
    return setTimeout(() => origClose.call(this, cb), 5_000);
  }
  return origClose.call(this, cb);
};
`,
    );
    run("provision", overrides);
    const failure = await serve(async () => undefined, {
      overrides,
      preload,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    const message = (failure as Error).message;
    expect(message).toContain("stop: expected exit 0, got 137");
    // The step must be the very line before the deadline, with nothing between.
    const lines = message.split("\n");
    const deadlineAt = lines.findIndex(
      (line) => recordOf(line)?.event === "hub.shutdown-deadline",
    );
    expect(deadlineAt).toBeGreaterThan(0);
    const step = recordOf(lines[deadlineAt - 1]);
    expect(step).toMatchObject({
      event: "hub.shutdown-step",
      step: "shutdown.close-administration",
    });
    expect(step?.milliseconds).toBeGreaterThanOrEqual(400);
  });
}, 30_000);

test("installed Hub cancels the shutdown deadline once hub.stopped has flushed", async () => {
  await withProgram(async ({ config, run, serve }) => {
    const dir = dirname(config.databasePath);
    const overrides = {
      ...logAt(join(dir, "recovery-log.sqlite")),
      shutdownMs: 1_500,
    };
    const preload = join(dir, "linger-after-stop.js");
    writeFileSync(
      preload,
      `// Keep the event loop alive past shutdownMs once hub.stopped is written,
// modeling a destroyed socket whose close event arrives after run() returns.
const origWrite = process.stderr.write.bind(process.stderr);
process.stderr.write = function(chunk, ...rest) {
  if (String(chunk).includes('"hub.stopped"')) {
    setTimeout(() => undefined, 2_000);
  }
  return origWrite(chunk, ...rest);
};
`,
    );
    run("provision", overrides);
    await serve(async () => undefined, { overrides, preload });
  });
}, 30_000);

// A child that fills its standard error, a kernel pipe made non-blocking as
// the runtime makes the journal's socket, then writes the deadline's records
// and kills itself the way the Hub's deadline does.
const LAST_WORDS_CHILD = `
import { dlopen } from "bun:ffi";
import { writeSync } from "node:fs";
import { reportShutdownDeadline } from ${JSON.stringify(
  join(import.meta.dir, "../../packages/hub/src/program/shutdown.ts"),
)};
const { symbols } = dlopen("libc.so.6", {
  fcntl: { args: ["int", "int", "int"], returns: "int" },
});
const F_GETFL = 3, F_SETFL = 4, O_NONBLOCK = 0o4000;
symbols.fcntl(2, F_SETFL, symbols.fcntl(2, F_GETFL, 0) | O_NONBLOCK);
const filler = Buffer.from(\`\${"x".repeat(4095)}\\n\`);
for (;;) {
  try { writeSync(2, filler); } catch { break; }
}
writeSync(1, "full\\n");
const written = reportShutdownDeadline("shutdown.close-administration", 2_000);
writeSync(1, \`written \${written}\\n\`);
process.kill(process.pid, "SIGKILL");
`;

async function withFullStderr(
  readAfterMs: number,
  check: (seen: {
    lines: string[];
    diedBeforeRead: boolean;
    out: string;
  }) => void,
) {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-last-words-"));
  const pipe = openPipe();
  try {
    const script = join(dir, "child.ts");
    writeFileSync(script, LAST_WORDS_CHILD);
    const child = Bun.spawn([process.execPath, script], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: pipe.write,
    });
    closeSync(pipe.write);
    const stdout = child.stdout.getReader();
    let out = "";
    while (!out.includes("full\n")) {
      const { done, value } = await stdout.read();
      if (done) break;
      out += new TextDecoder().decode(value);
    }
    expect(out).toContain("full\n");
    await Bun.sleep(readAfterMs);
    const diedBeforeRead = child.signalCode !== null || child.exitCode !== null;
    let text = "";
    const buffer = Buffer.alloc(1 << 16);
    for (;;) {
      const read = readSync(pipe.read, buffer);
      if (read === 0) break;
      text += buffer.toString("utf8", 0, read);
    }
    await child.exited;
    for (;;) {
      const { done, value } = await stdout.read();
      if (done) break;
      out += new TextDecoder().decode(value);
    }
    expect(child.signalCode).toBe("SIGKILL");
    check({ lines: text.split("\n"), diedBeforeRead, out });
  } finally {
    closeSync(pipe.read);
    rmSync(dir, { recursive: true, force: true });
  }
}

test.skipIf(process.platform !== "linux")(
  "the deadline's records reach a lagging reader of standard error before the kill",
  async () => {
    await withFullStderr(100, ({ lines, diedBeforeRead, out }) => {
      expect(diedBeforeRead).toBe(false);
      expect(out).toContain("written true");
      const deadlineAt = lines.findIndex(
        (line) => recordOf(line)?.event === "hub.shutdown-deadline",
      );
      expect(deadlineAt).toBeGreaterThan(0);
      expect(recordOf(lines[deadlineAt - 1])).toEqual({
        event: "hub.shutdown-step",
        step: "shutdown.close-administration",
        milliseconds: 2_000,
      });
    });
  },
  30_000,
);

test.skipIf(process.platform !== "linux")(
  "a stalled reader of standard error does not hold back the deadline's kill",
  async () => {
    await withFullStderr(LAST_LINES_MS + 2_000, ({ diedBeforeRead }) => {
      expect(diedBeforeRead).toBe(true);
    });
  },
  30_000,
);
