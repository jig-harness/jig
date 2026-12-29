// Scope: what the Hub startup-wait walkthroughs share: a switchable TCP gate to
// PostgreSQL, advisory-lock holder, startup message capture, and backoff watch.
import { expect } from "bun:test";
import { strict as assert } from "node:assert";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { SQL } from "bun";
import { type Program, provisionAnchor } from "./hub-program-install.ts";
import { sendRequest } from "./hub-server-wire.ts";
import { disposableDatabase } from "./postgres-test-database.ts";

export const address = process.env.JIG_HUB_POSTGRES_TEST_URL;
const LOCK = "SELECT pg_advisory_xact_lock(hashtext('jig-hub-decisions'))";

export async function readiness(feed: string) {
  const { status } = await sendRequest(new URL(feed), {
    path: "/ready",
    method: "GET",
  });
  return status;
}

export async function until(
  what: string,
  holds: () => boolean | Promise<boolean>,
) {
  const end = performance.now() + 20_000;
  while (!(await holds())) {
    assert(performance.now() <= end, `never: ${what}`);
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
export async function postgresStore(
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
export async function provision({ runBeside }: Program, overrides: object) {
  const { exitCode, stderr } = await runBeside("provision", { overrides });
  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
}

/** A session that holds the lock on the decisions until `letGo`. It stays open
 * until `close`. */
export function holdLock(direct: string) {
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

export const pausesOf = (lines: readonly { event: string; fields: object }[]) =>
  lines
    .filter(({ event }) => event === "hub.recovery-pause")
    .map(({ fields }) => fields);

/** What this start's program says while it waits is no line of its log. */
export const SAYS = `const { appendFileSync } = require("node:fs");
const { error } = console;
console.error = (text) =>
  /This start/.test(text) ? appendFileSync(process.env.SAID, text + "\\n") : error(text);
`;

export function saying({ cwd }: Program) {
  const preload = join(cwd, "says.js");
  writeFileSync(preload, SAYS);
  return { preload, env: { SAID: join(cwd, "said") } };
}

function moduleRange(lines: readonly string[], header: string) {
  const start = lines.findIndex((line) => line.trim() === header);
  assert(start >= 0, `missing bundled module: ${header}`);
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
  assert(
    found !== undefined && matches.length === 1,
    `expected one ${needle} in lines ${start}-${end}, found ${matches.length}`,
  );
  return found;
}

/** Observe only serverWait's own clock.sleep() backoff after the refusal has
 * been announced. Unrelated timers (driver, recovery deadline, or synthetic)
 * cannot satisfy it. The program clock can then finish the armed wait after
 * the test moves the fault. */
export function watchBackoff(program: Program) {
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
