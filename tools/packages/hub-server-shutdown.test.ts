import { expect, test } from "bun:test";
import type { Subprocess } from "bun";
import { dlopen, ptr } from "bun:ffi";
import { createHash, generateKeyPairSync } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdtempSync,
  readFileSync,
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
      `const { AsyncLocalStorage } = require("node:async_hooks");
const { writeFileSync } = require("node:fs");
const http = require("node:http");
const poll = new AsyncLocalStorage();
let feeds = 0;
const origEmit = http.Server.prototype.emit;
http.Server.prototype.emit = function(event, req) {
  if (event === "request" && req?.url === "/v1/feed") {
    feeds += 1;
    if (feeds === 2) return poll.run(true, () => origEmit.apply(this, arguments));
  }
  return origEmit.apply(this, arguments);
};
// The feed combines the request and shutdown signals, then listens for abort
// on that signal only when a look found nothing to send and the poll waits.
const combine = AbortSignal.any;
AbortSignal.any = function(signals) {
  const signal = combine.call(this, signals);
  if (poll.getStore()) {
    const listen = signal.addEventListener;
    signal.addEventListener = function(type, ...args) {
      listen.call(this, type, ...args);
      if (type === "abort") {
        delete signal.addEventListener;
        writeFileSync(${JSON.stringify(marker)}, "");
      }
    };
  }
  return signal;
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
        await Promise.race([
          eventually("feed poll begins to wait", () => existsSync(marker)),
          heldFeed.then(({ status, kind, payload }) => {
            throw new HubFixtureError(
              `the poll was not held: ${status} ${payload.code ?? kind}`,
            );
          }),
        ]);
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
}, 60_000);

/** Stop a Hub whose administration closes slowly and whose listeners hold a
 * request that never ends. Returns how much of the limit, in milliseconds, is
 * left when closing the storage begins: with the first use of a database after
 * the last listener closed. The Hub's own limit runs until then and is taken
 * away there, because closing the storage waits for several flushes, and how
 * long a flush takes is a matter of the runner's disk. */
async function limitLeftForStorage(options: {
  readonly shutdownMs: number;
  readonly adminDelayMs: number;
}) {
  let leftMs = Number.NaN;
  await withProgram(async ({ config, run, serve }) => {
    const dir = dirname(config.databasePath);
    const marker = join(dir, "partial-arrived");
    const storageCloses = join(dir, "storage-closes.json");
    const overrides = {
      ...logAt(join(dir, "recovery-log.sqlite")),
      shutdownMs: options.shutdownMs,
    };
    const preload = join(dir, "delay-shutdown.js");
    writeFileSync(
      preload,
      `const { writeFileSync } = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const { Database } = require("bun:sqlite");
let stoppedAt;
process.once("SIGTERM", () => { stoppedAt = performance.now(); });
// The Hub arms its limit right after the signal, before any other timer.
let limit;
const origSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = function(callback, ms, ...args) {
  const timer = origSetTimeout(callback, ms, ...args);
  if (stoppedAt !== undefined && ms === ${options.shutdownMs}) limit ??= timer;
  return timer;
};
let open = 0;
let drained = false;
const origClose = http.Server.prototype.close;
http.Server.prototype.close = function(cb) {
  if (typeof this.address?.() === "string") {
    return setTimeout(() => origClose.call(this, cb), ${options.adminDelayMs});
  }
  open += 1;
  this.once("close", () => { drained = --open === 0; });
  return origClose.call(this, cb);
};
for (const method of ["run", "close"]) {
  const call = Database.prototype[method];
  Database.prototype[method] = function() {
    if (drained) {
      drained = false;
      const leftMs = ${options.shutdownMs} - (performance.now() - stoppedAt);
      const limited = limit !== undefined;
      clearTimeout(limit);
      writeFileSync(${JSON.stringify(storageCloses)}, JSON.stringify({ limited, leftMs }));
    }
    return call.apply(this, arguments);
  };
}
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
    const seen: unknown = JSON.parse(readFileSync(storageCloses, "utf8"));
    expect(seen).toEqual({ limited: true, leftMs: expect.any(Number) });
    leftMs = (seen as { leftMs: number }).leftMs;
  });
  return leftMs;
}

test("installed Hub bounds listener draining by the remaining shutdown budget after earlier disposals", async () => {
  const leftMs = await limitLeftForStorage({
    shutdownMs: 10_000,
    adminDelayMs: 4_000,
  });
  expect(leftMs).toBeGreaterThan(0);
}, 60_000);

test("installed Hub preserves the full post-listener reserve for storage close after slow earlier disposals", async () => {
  const leftMs = await limitLeftForStorage({
    shutdownMs: 10_000,
    adminDelayMs: 8_000,
  });
  // The reserve is 2 s. The rest is for a busy processor, not for the disk:
  // nothing is flushed before this moment.
  expect(leftMs).toBeGreaterThan(650);
}, 60_000);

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
}, 60_000);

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
}, 60_000);

// A child that fills its standard error, then writes the deadline's records
// and kills itself the way the Hub's deadline does. "blocking" leaves the
// inherited descriptor as it came (a shell's pipe), "non-blocking" sets it so,
// as the runtime does to a socket (the journal's). Between two fills it waits
// for a line on its standard input: the parent sends it once nothing more can
// move toward the reader without a read, so the second fill leaves no room
// for the records. Its own clock marks when it began writing the deadline's
// records and when it was about to kill itself: one short write to a file it
// opened beforehand is all that lies between that mark and the kill.
const LAST_WORDS_CHILD = `
import { dlopen } from "bun:ffi";
import { constants, openSync, readSync, writeSync } from "node:fs";
import { reportShutdownDeadline } from ${JSON.stringify(
  join(import.meta.dir, "../../packages/hub/src/program/shutdown.ts"),
)};
let fill = 2;
if (process.argv[2] === "non-blocking") {
  const { symbols } = dlopen("libc.so.6", {
    fcntl: { args: ["int", "int", "int"], returns: "int" },
  });
  const F_GETFL = 3, F_SETFL = 4;
  symbols.fcntl(2, F_SETFL, symbols.fcntl(2, F_GETFL, 0) | constants.O_NONBLOCK);
} else {
  fill = openSync("/proc/self/fd/2", constants.O_WRONLY | constants.O_NONBLOCK);
}
// Only line ends, so a partly written chunk cannot run into the records.
const filler = Buffer.alloc(4096, 10);
const fillUntilRefused = () => {
  for (;;) {
    try { writeSync(fill, filler); } catch { return; }
  }
};
fillUntilRefused();
writeSync(1, "refused\\n");
readSync(0, Buffer.alloc(1));
fillUntilRefused();
const marks = openSync(process.argv[3], "w");
writeSync(1, "full\\n");
const recordsStartedAt = performance.now();
const written = reportShutdownDeadline("shutdown.close-administration", 2_000);
writeSync(1, \`written \${written}\\n\`);
const dyingAt = performance.now();
writeSync(marks, JSON.stringify({ recordsStartedAt, dyingAt, written }));
process.kill(process.pid, "SIGKILL");
`;

/** A connected pair of local sockets, as the journal or the runtime hands a
 * child for its standard error. */
function openSocketPair(): { read: number; write: number } {
  const { symbols, close } = dlopen("libc.so.6", {
    socketpair: { args: ["int", "int", "int", "ptr"], returns: "int" },
  });
  try {
    const ends = new Int32Array(2);
    const AF_UNIX = 1;
    const SOCK_STREAM_CLOEXEC = 1 | 0o2000000;
    const made = symbols.socketpair(AF_UNIX, SOCK_STREAM_CLOEXEC, 0, ptr(ends));
    const [read, write] = ends;
    if (made !== 0 || read === undefined || write === undefined)
      throw new Error("a socket pair could not be made");
    return { read, write };
  } finally {
    close();
  }
}

/** A terminal's two ends: a person's Hub writes to one, and Ctrl+S stops it. */
function openTerminal(): { read: number; write: number } {
  const { symbols, close } = dlopen("libc.so.6", {
    openpty: { args: ["ptr", "ptr", "ptr", "ptr", "ptr"], returns: "int" },
  });
  try {
    const ends = new Int32Array(2);
    const made = symbols.openpty(ptr(ends), ptr(ends, 4), null, null, null);
    const [read, write] = ends;
    if (made !== 0 || read === undefined || write === undefined)
      throw new Error("a terminal could not be made");
    return { read, write };
  } finally {
    close();
  }
}

/** A terminal's writes wait in the kernel's buffer until a kernel worker moves
 * them into the reader's queue, which holds 4096 bytes less one. Until that
 * queue is full, the worker can make room for the writer after it was refused,
 * without anyone reading. */
const TERMINAL_READER_QUEUE = 4_095;

/** Wait until the terminal's reader queue is full: from then on only a read
 * makes room for its writer. */
async function untilReaderQueueFull(read: number) {
  const { symbols, close } = dlopen("libc.so.6", {
    ioctl: { args: ["int", "u64", "ptr"], returns: "int" },
  });
  try {
    const FIONREAD = 0x541b;
    const queued = new Int32Array(1);
    await eventually("the terminal's reader queue is full", () => {
      if (symbols.ioctl(read, FIONREAD, ptr(queued)) !== 0)
        throw new Error("the terminal's reader queue could not be read");
      return (queued[0] ?? 0) >= TERMINAL_READER_QUEUE;
    });
  } finally {
    close();
  }
}

/** Read once. A terminal whose writer is gone answers EIO, not an end. */
function readSome(fd: number, buffer: Buffer): number {
  try {
    return readSync(fd, buffer);
  } catch (error) {
    if ((error as { code?: unknown }).code === "EIO") return 0;
    throw error;
  }
}

/** Nothing moves toward the reader of a pipe or a socket without a read. */
function settledAlready(_read: number): Promise<void> {
  return Promise.resolve();
}

const STDERR_KINDS = [
  {
    kind: "blocking pipe",
    mode: "blocking",
    open: openPipe,
    settled: settledAlready,
  },
  {
    kind: "non-blocking socket",
    mode: "non-blocking",
    open: openSocketPair,
    settled: settledAlready,
  },
  {
    kind: "terminal",
    mode: "blocking",
    open: openTerminal,
    settled: untilReaderQueueFull,
  },
] as const;

/** What the child saw on its own clock: when it began writing the deadline's
 * records, just before it killed itself, and whether all of them fit. */
interface LastWordsMarks {
  readonly recordsStartedAt: number;
  readonly dyingAt: number;
  readonly written: boolean;
}

type StderrReader =
  | { readonly kind: "read-after"; readonly ms: number }
  | { readonly kind: "stalled-until-exit"; readonly deadlineMs: number };

interface FullStderrSeen {
  readonly lines: string[];
  readonly out: string;
  readonly marks: LastWordsMarks | undefined;
  readonly diedBeforeRead: boolean;
  readonly exitedBeforeDeadline: boolean;
  readonly waitedMs: number;
}

/** Scheduling slack around the child's own bound on waiting for a stalled
 * reader, before the parent's exit deadline. */
const KILL_SLACK_MS = 1_000;
const EXIT_WAIT_MS = LAST_LINES_MS + 5_000;

async function waitForExit(
  child: Pick<Bun.Subprocess, "exited">,
  deadlineMs: number,
) {
  const startedAt = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const outcome = await Promise.race([
      child.exited.then(() => "exited" as const),
      new Promise<"late">((resolve) => {
        timer = setTimeout(() => resolve("late"), deadlineMs);
      }),
    ]);
    return {
      exited: outcome === "exited",
      waitedMs: performance.now() - startedAt,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function withFullStderr(
  stderr: (typeof STDERR_KINDS)[number],
  reader: StderrReader,
  check: (seen: FullStderrSeen) => void,
) {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-last-words-"));
  const pipe = stderr.open();
  // The child waits on its standard input between its fills: a failed wait
  // here must not leave it blocked there.
  let running: Subprocess | undefined;
  try {
    const script = join(dir, "child.ts");
    const marksPath = join(dir, "marks.json");
    writeFileSync(script, LAST_WORDS_CHILD);
    const child = Bun.spawn(
      [process.execPath, script, stderr.mode, marksPath],
      {
        stdin: "pipe",
        stdout: "pipe",
        stderr: pipe.write,
      },
    );
    running = child;
    closeSync(pipe.write);
    const stdout = child.stdout.getReader();
    let out = "";
    const readUntil = async (line: string) => {
      while (!out.includes(line)) {
        const { done, value } = await stdout.read();
        if (done) break;
        out += new TextDecoder().decode(value);
      }
      expect(out).toContain(line);
    };
    await readUntil("refused\n");
    await stderr.settled(pipe.read);
    child.stdin.write("\n");
    await child.stdin.end();
    await readUntil("full\n");
    let diedBeforeRead = true;
    let exitedBeforeDeadline = true;
    let waitedMs = 0;
    if (reader.kind === "read-after") {
      await Bun.sleep(reader.ms);
      diedBeforeRead = child.signalCode !== null || child.exitCode !== null;
    } else {
      const exit = await waitForExit(child, reader.deadlineMs);
      exitedBeforeDeadline = exit.exited;
      waitedMs = exit.waitedMs;
      if (!exitedBeforeDeadline) {
        child.kill("SIGKILL");
        await child.exited;
      }
    }
    let text = "";
    const buffer = Buffer.alloc(1 << 16);
    for (;;) {
      const read = readSome(pipe.read, buffer);
      if (read === 0) break;
      text += buffer.toString("utf8", 0, read);
    }
    await child.exited;
    for (;;) {
      const { done, value } = await stdout.read();
      if (done) break;
      out += new TextDecoder().decode(value);
    }
    let marks: LastWordsMarks | undefined;
    if (existsSync(marksPath)) {
      try {
        marks = JSON.parse(readFileSync(marksPath, "utf8")) as LastWordsMarks;
      } catch {
        marks = undefined;
      }
    }
    expect(child.signalCode).toBe("SIGKILL");
    check({
      lines: text.split("\n"),
      out,
      marks,
      diedBeforeRead,
      exitedBeforeDeadline,
      waitedMs,
    });
  } finally {
    if (running?.exitCode === null && running.signalCode === null) {
      running.kill("SIGKILL");
      await running.exited;
    }
    closeSync(pipe.read);
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const stderr of STDERR_KINDS) {
  test.skipIf(process.platform !== "linux")(
    `the deadline's records reach a lagging reader of a ${stderr.kind} before the kill`,
    async () => {
      await withFullStderr(
        stderr,
        { kind: "read-after", ms: 100 },
        ({ lines, diedBeforeRead, out }) => {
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
        },
      );
    },
    30_000,
  );

  test.skipIf(process.platform !== "linux")(
    `a stalled reader of a ${stderr.kind} does not hold back the deadline's kill`,
    async () => {
      await withFullStderr(
        stderr,
        { kind: "stalled-until-exit", deadlineMs: EXIT_WAIT_MS },
        ({ exitedBeforeDeadline, waitedMs, marks }) => {
          if (!exitedBeforeDeadline)
            throw new Error(
              `the child did not exit within ${EXIT_WAIT_MS} ms of filling standard error; ` +
                `the parent waited ${Math.round(waitedMs)} ms; child marks: ${
                  marks === undefined ? "none" : JSON.stringify(marks)
                }`,
            );
          if (marks === undefined) throw new Error("the child left no marks");
          // Measured on the child's own clock: time the parent's event loop
          // may take to see the exit cannot stretch it.
          const tookMs = marks.dyingAt - marks.recordsStartedAt;
          expect(tookMs).toBeLessThanOrEqual(LAST_LINES_MS + KILL_SLACK_MS);
          expect(marks.written).toBe(false);
        },
      );
    },
    30_000,
  );
}
