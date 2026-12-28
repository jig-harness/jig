// The installed Hub when it starts while PostgreSQL is away, or while a session
// that was cut off still holds the lock on the decisions: one start waits and
// then serves, and it never takes the store from a Hub that serves.
import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { SQL } from "bun";
import {
  type Program,
  provisionAnchor,
  withProgram,
} from "./hub-program-install.ts";
import { sendRequest } from "./hub-server-wire.ts";
import { disposableDatabase } from "./postgres-test-database.ts";

const address = process.env.JIG_HUB_POSTGRES_TEST_URL;
const LOCK = "SELECT pg_advisory_xact_lock(hashtext('jig-hub-decisions'))";

async function readiness(feed: string) {
  const { status } = await sendRequest(new URL(feed), {
    path: "/ready",
    method: "GET",
  });
  return status;
}

async function until(what: string, holds: () => boolean | Promise<boolean>) {
  const end = performance.now() + 20_000;
  while (!(await holds())) {
    if (performance.now() > end) throw new Error(`never: ${what}`);
    await Bun.sleep(50);
  }
}

/** A way to the server that can be shut, as if the server were gone. */
async function gate(target: string) {
  const sockets = new Set<Socket>();
  let isOpen = true;
  let isSilent = false;
  const { hostname, port } = new URL(target);
  const server = createServer((client) => {
    client.on("error", () => client.destroy());
    if (!isOpen) {
      client.destroy();
      return;
    }
    if (isSilent) {
      sockets.add(client);
      client.resume();
      return;
    }
    const upstream = connect(Number(port), hostname);
    upstream.on("error", () => upstream.destroy());
    sockets.add(client);
    client.once("close", () => {
      sockets.delete(client);
      upstream.destroy();
    });
    upstream.once("close", () => client.destroy());
    client.pipe(upstream).pipe(client);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = new URL(target);
  url.port = String((server.address() as AddressInfo).port);
  return {
    url: url.href,
    open() {
      isOpen = true;
      isSilent = false;
    },
    /** New sessions get no answer, and their start stands still. */
    silence() {
      isSilent = true;
    },
    isAsked: () => sockets.size > 0,
    shut() {
      isOpen = false;
      for (const socket of sockets) socket.destroy();
    },
    async [Symbol.asyncDispose]() {
      for (const socket of sockets) socket.destroy();
      await new Promise((done) => server.close(done));
    },
  };
}

/** The program with its database, its log or both in PostgreSQL. */
async function postgresStore(
  { cwd, config }: Program,
  { database, log }: { database: boolean; log: boolean },
) {
  const stack = new AsyncDisposableStack();
  const gates: Awaited<ReturnType<typeof gate>>[] = [];
  const through = async (url: string) => {
    const way = stack.use(await gate(url));
    gates.push(way);
    return way.url;
  };
  const overrides: Record<string, unknown> = {};
  let direct = "";
  if (database) {
    const store = stack.use(
      await disposableDatabase(address ?? "", "storage", ["hub_store"], "C"),
    );
    await store.owner.unsafe(
      `ALTER DATABASE ${store.url.pathname.slice(1)} OWNER TO hub_store`,
    );
    direct = store.login("hub_store").href;
    const databaseUrlFile = join(cwd, "database");
    writeFileSync(databaseUrlFile, await through(direct), { mode: 0o600 });
    Object.assign(overrides, {
      databasePath: undefined,
      databaseUrlFile,
      statePath: join(cwd, "state"),
    });
  }
  if (log) {
    const anchor = stack.use(await provisionAnchor(address ?? ""));
    writeFileSync(config.recoveryUrlFile, await through(anchor.writer));
    writeFileSync(
      config.recoveryOperatorUrlFile,
      await through(anchor.operator),
    );
  } else {
    mkdirSync(join(cwd, "log"), { mode: 0o700 });
    Object.assign(overrides, {
      recoveryLogPath: join(cwd, "log", "recovery-log.sqlite"),
      recoveryUrlFile: undefined,
      recoveryOperatorUrlFile: undefined,
    });
  }
  return {
    overrides,
    direct,
    shut: () => {
      for (const way of gates) way.shut();
    },
    open: () => {
      for (const way of gates) way.open();
    },
    silence: () => {
      for (const way of gates) way.silence();
    },
    isAsked: () => gates.some((way) => way.isAsked()),
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

/** Beside this thread, which has the way to the server. */
async function provision({ runBeside }: Program, overrides: object) {
  const { exitCode, stderr } = await runBeside("provision", { overrides });
  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
}

/** A session that holds the lock on the decisions until `letGo`. It stays open
 * until `close`. */
function holdLock(direct: string) {
  const sql = new SQL(direct, { max: 1 });
  const held = Promise.withResolvers<void>();
  const gone = Promise.withResolvers<void>();
  const session = sql.begin(async (tx) => {
    await tx.unsafe(LOCK);
    held.resolve();
    await gone.promise;
    const [{ locks }] = await tx`SELECT count(*)::int AS locks FROM pg_locks
      WHERE locktype='advisory' AND pid=pg_backend_pid()`;
    return locks;
  });
  return {
    held: held.promise,
    letGo: gone.resolve,
    session,
    close: () => sql.close({ timeout: 0 }),
  };
}

const pausesOf = (lines: readonly { event: string; fields: object }[]) =>
  lines
    .filter(({ event }) => event === "hub.recovery-pause")
    .map(({ fields }) => fields);

/** What this start's program says while it waits is no line of its log. */
const SAYS = `const { appendFileSync } = require("node:fs");
const { error } = console;
console.error = (text) =>
  /This start/.test(text) ? appendFileSync(process.env.SAID, text + "\\n") : error(text);
`;

function saying({ cwd }: Program) {
  const preload = join(cwd, "says.js");
  writeFileSync(preload, SAYS);
  return { preload, env: { SAID: join(cwd, "said") } };
}

function moduleRange(lines: readonly string[], header: string) {
  const start = lines.findIndex((line) => line.trim() === header);
  if (start < 0) throw new Error(`missing bundled module: ${header}`);
  let end = start + 1;
  while (
    end < lines.length &&
    !/^\/\/ (?:packages|node_modules|lib)\//.test(lines[end] ?? "")
  )
    end += 1;
  return { start: start + 1, end };
}

function uniqueCallLine(
  lines: readonly string[],
  { start, end }: { start: number; end: number },
  needle: string,
) {
  const matches: number[] = [];
  for (let line = start; line <= end; line += 1)
    if ((lines[line - 1] ?? "").includes(needle)) matches.push(line);
  const [found] = matches;
  if (found === undefined || matches.length !== 1)
    throw new Error(
      `expected one ${needle} in lines ${start}-${end}, found ${matches.length}`,
    );
  return found;
}

/** Observe only serverWait's own clock.sleep() backoff after the refusal has
 * been announced. Unrelated timers (driver, recovery deadline, or synthetic)
 * cannot satisfy it. The program clock can then finish the armed wait after
 * the test moves the fault. */
function watchBackoff(program: Program) {
  const { cwd, clock } = program;
  const { env } = saying(program);
  const bundle = realpathSync(join(cwd, "hub", "main.js"));
  const lines = readFileSync(bundle, "utf8").split("\n");
  const clockRange = moduleRange(
    lines,
    "// packages/hub/src/adapters/system-clock.ts",
  );
  const waitRange = moduleRange(
    lines,
    "// packages/hub/src/program/server-wait.ts",
  );
  const clockLine = uniqueCallLine(lines, clockRange, "setTimeout(");
  const waitLine = uniqueCallLine(lines, waitRange, "clock.sleep(");
  const backoffs = join(cwd, "startup-backoffs");
  writeFileSync(backoffs, "");
  const preload = join(cwd, "startup-backoff.js");
  writeFileSync(
    preload,
    `${SAYS}
const { existsSync, realpathSync } = require("node:fs");
const bundle = ${JSON.stringify(bundle)};
const clockStart = ${clockRange.start};
const clockEnd = ${clockRange.end};
const clockLine = ${clockLine};
const waitLine = ${waitLine};
const selfFiles = new Set([__filename]);
try { selfFiles.add(realpathSync(__filename)); } catch {}
const isBundle = (file) => {
  if (file === bundle) return true;
  try { return realpathSync(file) === bundle; } catch { return false; }
};
const frameLocation = (frame) => {
  const match = /\\(?([^()]+):(\\d+):\\d+\\)?$/.exec(frame.trim());
  return match ? { file: match[1], line: Number(match[2]) } : null;
};
const isServerWaitSleep = () => {
  const frames = (new Error().stack || "")
    .split("\\n")
    .slice(1)
    .map(frameLocation)
    .filter((frame) => frame && !selfFiles.has(frame.file));
  let index = 0;
  if (!frames[index] || !isBundle(frames[index].file) || frames[index].line !== clockLine)
    return false;
  while (
    index < frames.length &&
    (frames[index].file === "native" ||
      (isBundle(frames[index].file) &&
        frames[index].line >= clockStart &&
        frames[index].line <= clockEnd))
  )
    index += 1;
  const caller = frames[index];
  return Boolean(caller && isBundle(caller.file) && caller.line === waitLine);
};
const schedule = globalThis.setTimeout;
globalThis.setTimeout = Object.assign((run, ms, ...args) => {
  const observed = isServerWaitSleep();
  const timer = schedule(run, ms, ...args);
  if (observed && existsSync(process.env.SAID))
    appendFileSync(process.env.BACKOFFS, ms + "\\n");
  return timer;
}, schedule);
`,
  );
  clock.movesTimers();
  const recorded = () =>
    readFileSync(backoffs, "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map(Number);
  return {
    preload,
    env: { ...env, BACKOFFS: backoffs },
    recorded,
    wait: (ms: number) =>
      until(`a startup backoff of ${ms} ms`, () => recorded().includes(ms)),
  };
}

test.skipIf(!address).each([
  ["database", { database: true, log: false }],
  ["log", { database: false, log: true }],
  ["database and log", { database: true, log: true }],
] as const)(
  "a start whose %s in PostgreSQL is away waits and then serves",
  async (_what, where) => {
    await withProgram(async (program) => {
      await using store = await postgresStore(program, where);
      const { overrides } = store;
      const { serve, clock } = program;
      await provision(program, overrides);
      await serve(async ({ feed }) => expect(await readiness(feed)).toBe(200), {
        overrides,
      });
      store.shut();
      const says = watchBackoff(program);
      const start = serve(
        async ({ feed }) => expect(await readiness(feed)).toBe(200),
        { overrides, ...says, startMs: 60_000 },
      );
      const back = says.wait(5_000).then(() => {
        // Both the first attempt and its first retry met the outage.
        store.open();
        clock.set(5_000);
      });
      const [lines] = await Promise.all([start, back]);
      expect(says.recorded().slice(0, 2)).toEqual([1_000, 5_000]);
      expect(pausesOf(lines)).toEqual([
        expect.objectContaining({ needs: "nothing" }),
      ]);
      expect(await Bun.file(says.env.SAID).text()).toContain(
        "PostgreSQL is away",
      );
    });
  },
  120_000,
);

test.skipIf(!address)(
  "the log of a start whose PostgreSQL answered late can be read",
  async () => {
    await withProgram(async (program) => {
      await using store = await postgresStore(program, {
        database: false,
        log: true,
      });
      const { overrides } = store;
      await provision(program, overrides);
      await until("provision releases its sessions", () => !store.isAsked());
      store.silence();
      const start = program.serve(
        async ({ feed }) => expect(await readiness(feed)).toBe(200),
        { overrides, startMs: 60_000 },
      );
      const answers = until("a session of the start", store.isAsked)
        // The first attempt gives up after five seconds.
        .then(() => Bun.sleep(6_000))
        .then(store.open);
      const [lines] = await Promise.all([start, answers]);
      expect(pausesOf(lines)).toContainEqual(
        expect.objectContaining({ needs: "nothing" }),
      );
    });
  },
  120_000,
);

test.skipIf(!address)(
  "a start waits for the cut-off session that holds the lock",
  async () => {
    await withProgram(async (program) => {
      await using store = await postgresStore(program, {
        database: true,
        log: false,
      });
      const { overrides, direct } = store;
      const { serve, clock } = program;
      await provision(program, overrides);
      await serve(async () => undefined, { overrides });
      const says = watchBackoff(program);
      const { held, letGo, session, close } = holdLock(direct);
      try {
        await Promise.race([held, session]);
        let served = false;
        const start = serve(
          async ({ feed }) => {
            served = true;
            expect(await readiness(feed)).toBe(200);
          },
          { overrides, ...says, startMs: 60_000 },
        );
        await Promise.race([start, says.wait(5_000)]);
        expect(served).toBe(false);
        letGo();
        expect(await session).toBe(1);
        // Make the next check while the lock is free and the session is still
        // open. It must schedule another wait for that same session.
        clock.set(5_000);
        await Promise.race([start, says.wait(15_000)]);
        expect(served).toBe(false);
        await close();
        clock.set(20_000);
        expect(pausesOf(await start)).toEqual([
          expect.objectContaining({ needs: "nothing", problem: "55P03" }),
        ]);
        expect(says.recorded().slice(0, 3)).toEqual([1_000, 5_000, 15_000]);
        expect(served).toBe(true);
      } finally {
        letGo();
        await close();
      }
    });
  },
  120_000,
);

test.skipIf(!address)(
  "a start that waited never takes the store from a Hub that serves meanwhile",
  async () => {
    await withProgram(async (program) => {
      await using store = await postgresStore(program, {
        database: true,
        log: false,
      });
      const { overrides, direct } = store;
      const { cwd, config, runBeside, serve } = program;
      await provision(program, overrides);
      await serve(async () => undefined, { overrides });
      const databaseUrlFile = join(cwd, "direct");
      writeFileSync(databaseUrlFile, direct, { mode: 0o600 });
      store.shut();
      const says = saying(program);
      const waits = runBeside("start", {
        overrides: { ...overrides, listeners: { ...config.listeners } },
        ...says,
      });
      await until("the start waits", () => existsSync(says.env.SAID));
      await serve(
        async ({ feed }) => {
          expect(await readiness(feed)).toBe(200);
          store.open();
          const { exitCode, stderr } = await waits;
          expect(exitCode).toBe(1);
          expect(stderr.trimEnd().split("\n").at(-1)).toStartWith(
            "recovery-unsafe: another Hub used this store",
          );
          expect(await readiness(feed)).toBe(200);
        },
        { overrides: { ...overrides, databaseUrlFile } },
      );
    });
  },
  120_000,
);

test.skipIf(!address).each([
  ["fails", true],
  ["goes on", false],
] as const)(
  "a start whose try %s never takes the store from a Hub that started during it",
  async (_what, fails) => {
    await withProgram(async (program) => {
      await using store = await postgresStore(program, {
        database: true,
        log: false,
      });
      const { overrides, direct } = store;
      const { cwd, config, runBeside, serve } = program;
      await provision(program, overrides);
      await serve(async () => undefined, { overrides });
      const databaseUrlFile = join(cwd, "direct");
      writeFileSync(databaseUrlFile, direct, { mode: 0o600 });
      await until("the first Hub is gone", () => !store.isAsked());
      store.silence();
      const says = saying(program);
      const tries = runBeside("start", {
        overrides: { ...overrides, listeners: { ...config.listeners } },
        ...says,
      });
      await until("the start asks the server", store.isAsked);
      await serve(
        async ({ feed }) => {
          store.shut();
          if (fails)
            await Promise.race([
              tries,
              until("the start waits", () => existsSync(says.env.SAID)),
            ]);
          store.open();
          const { exitCode, stderr } = await tries;
          expect(exitCode).toBe(1);
          expect(stderr.trimEnd().split("\n").at(-1)).toStartWith(
            "recovery-unsafe: another Hub used this store",
          );
          expect(await readiness(feed)).toBe(200);
        },
        { overrides: { ...overrides, databaseUrlFile } },
      );
    });
  },
  120_000,
);

/** While the file is there, the flush of the log stands still, with the
 * decision and its lock open. */
const STANDS_STILL = `const fs = require("node:fs");
const { fsync } = fs;
fs.fsync = (fd, done) => {
  const name = fs.readlinkSync("/proc/self/fd/" + fd);
  const wait = () =>
    fs.existsSync(process.env.STILL) ? setTimeout(wait, 20) : fsync(fd, done);
  if (!name.endsWith("recovery-log.sqlite-wal") || !fs.existsSync(process.env.STILL)) return fsync(fd, done);
  fs.writeFileSync(process.env.STILL + ".now", "");
  wait();
};
`;

test.skipIf(!address)(
  "a start beside a Hub whose decision is still open leaves that Hub its fence",
  async () => {
    await withProgram(async (program) => {
      await using store = await postgresStore(program, {
        database: true,
        log: false,
      });
      const { overrides } = store;
      const { cwd, config, runBeside, serve, enrollment, clock } = program;
      await provision(program, overrides);
      const still = join(cwd, "still");
      const preload = join(cwd, "still.js");
      writeFileSync(preload, STANDS_STILL);
      const says = saying(program);
      // Its own free ports, not those that the first Hub gets.
      const listeners = { ...config.listeners };
      clock.set(-360_000);
      await serve(
        async ({ host, feed }) => {
          clock.set(0);
          const dispatcher = enrollment(host);
          await dispatcher.join();
          writeFileSync(still, "");
          const decision = dispatcher.host("restart");
          await until("a decision is open", () => existsSync(`${still}.now`));
          const second = runBeside("start", {
            overrides: { ...overrides, listeners },
            ...says,
          });
          await until("the second start waits", () =>
            existsSync(says.env.SAID),
          );
          rmSync(still);
          await decision;
          const { exitCode, stderr } = await second;
          expect(exitCode).toBe(1);
          expect(stderr.trimEnd().split("\n").at(-1)).toStartWith(
            "recovery-unsafe: another Hub used this store",
          );
          expect(await readiness(feed)).toBe(200);
          expect(await dispatcher.host("status")).toMatchObject({
            grantRevision: 2,
          });
        },
        { overrides, preload, env: { STILL: still } },
      );
    });
  },
  120_000,
);

test.skipIf(!address)(
  "a start that finds the lock held stops no Hub that serves",
  async () => {
    await withProgram(async (program) => {
      await using store = await postgresStore(program, {
        database: true,
        log: false,
      });
      const { overrides, direct } = store;
      const { config, runBeside, serve, enrollment, clock } = program;
      await provision(program, overrides);
      const says = saying(program);
      // Its own free ports, not those that the first Hub gets.
      const listeners = { ...config.listeners };
      clock.set(-360_000);
      await serve(
        async ({ host, feed }) => {
          clock.set(0);
          const dispatcher = enrollment(host);
          await dispatcher.join();
          // As a decision that is not in the log yet.
          const { held, letGo, session, close } = holdLock(direct);
          try {
            await Promise.race([held, session]);
            const second = runBeside("start", {
              overrides: { ...overrides, listeners },
              ...says,
            });
            await Promise.race([
              second,
              until("the second start waits", () => existsSync(says.env.SAID)),
            ]);
            // The fence is still the first one's.
            expect(await readiness(feed)).toBe(200);
            letGo();
            await session;
            await dispatcher.host("restart");
            const { exitCode, stderr } = await second;
            expect(exitCode).toBe(1);
            expect(stderr.trimEnd().split("\n").at(-1)).toStartWith(
              "recovery-unsafe: another Hub used this store",
            );
            expect(await readiness(feed)).toBe(200);
          } finally {
            letGo();
            await close();
          }
        },
        { overrides },
      );
    });
  },
  120_000,
);

test.skipIf(!address).each([
  ["password", "28P01"],
  ["database", "3D000"],
  ["database that was dropped just now", "57P04"],
] as const)(
  "a start with a wrong %s ends at once",
  async (what, code) => {
    await withProgram(async (program) => {
      await using store = await postgresStore(program, {
        database: true,
        log: false,
      });
      const { overrides, direct } = store;
      const { cwd, runBeside } = program;
      await provision(program, overrides);
      const url = new URL(direct);
      if (what === "database") url.pathname = "/not_there";
      await using refusing = what === "database" ? null : await refusal(code);
      if (refusing) url.port = String(refusing.port);
      const databaseUrlFile = join(cwd, "wrong");
      writeFileSync(databaseUrlFile, url.href, { mode: 0o600 });
      const began = performance.now();
      const { exitCode, stderr } = await runBeside("start", {
        overrides: { ...overrides, databaseUrlFile },
      });
      expect({ exitCode, stderr }).toMatchObject({ exitCode: 1 });
      expect(performance.now() - began).toBeLessThan(10_000);
      expect(stderr.trimEnd().split("\n").at(-1)).toBe(
        `storage-unavailable: startup.verify failed with ${code}`,
      );
      expect(stderr).not.toContain("This start");
    });
  },
  120_000,
);

/** A server that refuses every session with `code`. The disposable one trusts
 * every login. */
async function refusal(code: string) {
  const fields = Buffer.from(`SFATAL\0VFATAL\0C${code}\0Mrefused\0\0`);
  const head = Buffer.alloc(5);
  head.write("E");
  head.writeInt32BE(fields.length + 4, 1);
  const server = createServer((client) => {
    client.on("error", () => client.destroy());
    client.once("data", () => client.end(Buffer.concat([head, fields])));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    port: (server.address() as AddressInfo).port,
    [Symbol.asyncDispose]: async () => {
      await new Promise((done) => server.close(done));
    },
  };
}

test.skipIf(!address)(
  "a stop ends a start that waits at once",
  async () => {
    await withProgram(async (program) => {
      await using store = await postgresStore(program, {
        database: true,
        log: false,
      });
      const { overrides } = store;
      const { runBeside } = program;
      await provision(program, overrides);
      store.shut();
      const says = saying(program);
      const preload = `${says.preload}.stop.js`;
      // The program ends itself as its service manager would.
      writeFileSync(
        preload,
        `${SAYS}setInterval(() => {
  if (require("node:fs").existsSync(process.env.SAID)) process.kill(process.pid, "SIGTERM");
}, 50);`,
      );
      const began = performance.now();
      const { exitCode } = await runBeside("start", {
        overrides,
        preload,
        env: says.env,
      });
      expect(exitCode).toBe(143);
      expect(performance.now() - began).toBeLessThan(12_000);
    });
  },
  120_000,
);
