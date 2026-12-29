import { expect } from "bun:test";
import { SQL } from "bun";
import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { LEAST_RUN_MS } from "../../packages/hub/src/program/pause-watch.ts";
import { EMPTY_RECOVERY_CHECKPOINT } from "../../packages/hub/src/recovery-log/port.ts";
import {
  keyFingerprint,
  wirePublicKey,
} from "../../packages/protocol/src/host-proof.ts";
import { installEnv } from "./artifact-check.ts";
import { buildPackage } from "./build-package.ts";
import { enrollmentPrograms } from "./hub-enrollment-programs.ts";
import {
  collectProgramStderr,
  killProgram,
  readProgramLine,
  waitForProgramExit,
  waitForProgramOutput,
} from "./hub-program-output.ts";
import { signInInside } from "./hub-program-sign-in.ts";
import { prepareProtocol } from "./hub-server-install.ts";
import { disposableDatabase } from "./postgres-test-database.ts";
import { documentedGrants } from "./recovery-log/documented-grants.ts";

const root = join(import.meta.dirname, "../..");
const loopback = { hostname: "127.0.0.1", port: 0 };
/** Listeners on ports the system chooses, which no other process holds. */
const freeListeners = {
  listeners: {
    webhooks: loopback,
    host: loopback,
    feed: loopback,
    auth: loopback,
  },
};

const ROLES = ["hub_writer", "recovery_operator"];
const SQL_FILES = [
  "design/hub-storage/anchor.sql",
  "packages/hub/src/recovery-log/payload.sql",
  "packages/hub/src/recovery-log/postgres.sql",
];

/** Provision a private recovery anchor on the disposable local server. */
export async function provisionAnchor(address: string) {
  const database = await disposableDatabase(address, "walk", ROLES);
  try {
    const { owner } = database;
    for (const file of SQL_FILES)
      await owner.unsafe(await Bun.file(join(root, file)).text()).simple();
    await owner.unsafe(await documentedGrants()).simple();
    await owner`INSERT INTO public.coordinator VALUES ('hub', 1, 0)`;
    for (const partition of ["directory", "work"])
      await owner`INSERT INTO public.anchor_head VALUES ('hub', ${partition}, 0, ${EMPTY_RECOVERY_CHECKPOINT.digest})`;
    return {
      writer: database.login("hub_writer").href,
      operator: database.login("recovery_operator").href,
      owner: database.url.href,
      [Symbol.asyncDispose]: database[Symbol.asyncDispose],
    };
  } catch (error) {
    await database[Symbol.asyncDispose]();
    throw error;
  }
}

/** Moves the coordinator fence as another hub's start would. */
export async function fenceAnchor(ownerUrl: string) {
  const owner = new SQL(ownerUrl, { max: 1 });
  try {
    await owner`UPDATE public.coordinator SET coordinator_fence_token = coordinator_fence_token + 1`;
  } finally {
    await owner.close();
  }
}

/** Takes the writer's routines away, so the running Hub's next append fails. */
export async function refuseAppends(ownerUrl: string) {
  const owner = new SQL(ownerUrl, { max: 1 });
  try {
    await owner`REVOKE EXECUTE ON FUNCTION public.recovery_append FROM hub_writer`;
  } finally {
    await owner.close();
  }
}

/** A burst of deliveries with a long text each. The webhook lane has four
 * places, and its line holds fewer than 32 such bodies. */
export const BURST = 50;
const SURELY_REFUSED = BURST - 4 - 32;

/** Send a burst while no append of the running Hub gets through, until the Hub
 * has refused what is too much. Gives the answers in the order sent. */
export async function sendBurst<Message>(
  ownerUrl: string,
  messages: readonly Message[],
  send: (message: Message) => Promise<number>,
): Promise<number[]> {
  const owner = new SQL(ownerUrl, { max: 1 });
  const refused = Promise.withResolvers<void>();
  let answered = 0;
  let answers: Promise<number[]> | undefined;
  try {
    await owner.begin(async (tx) => {
      await tx`SELECT 1 FROM public.coordinator FOR UPDATE`;
      answers = Promise.all(
        messages.map(async (message, index) => {
          // The Hub takes four uploads at a time and cuts off older ones.
          await Bun.sleep(index * 25);
          const status = await send(message);
          answered += 1;
          if (answered >= SURELY_REFUSED) refused.resolve();
          return status;
        }),
      );
      // An append gives up after five seconds.
      await Promise.race([refused.promise, answers, Bun.sleep(4_000)]);
    });
    return (await answers) ?? [];
  } finally {
    await owner.close();
  }
}

/** The anchor's coordinator fence token, read through the owner's URL. */
export async function readFenceToken(ownerUrl: string) {
  return (await readCoordinator(ownerUrl)).fence;
}

/** The anchor's coordinator row, read through the owner's URL. */
export async function readCoordinator(ownerUrl: string) {
  const owner = new SQL(ownerUrl, { max: 1 });
  try {
    const [row] = await owner`SELECT * FROM public.coordinator`;
    return {
      fence: Number(row.coordinator_fence_token),
      epoch: Number(row.recovery_epoch),
    };
  } finally {
    await owner.close();
  }
}

/** An enrolled host keeps its URL while the installed program restarts.
 * Hold that loopback port in the fixture and forward to the current process.
 * Without a connection the host reaches no process, also not the next one. */
export async function openHostForwarder() {
  let target: URL | undefined;
  let connected = true;
  const clients = new Set<Socket>();
  const server = createServer((client) => {
    if (!target || !connected) {
      client.destroy();
      return;
    }
    const hub = connect(Number(target.port), target.hostname);
    clients.add(client);
    client.once("error", () => {
      client.destroy();
      hub.destroy();
    });
    hub.once("error", () => {
      hub.destroy();
      client.destroy();
    });
    client.once("close", () => {
      clients.delete(client);
      hub.destroy();
    });
    hub.once("close", (hadError) => {
      if (hadError) client.destroy();
      else client.end();
    });
    client.pipe(hub).pipe(client);
  });
  server.unref();
  server.listen(loopback.port, loopback.hostname);
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const origin = `http://${loopback.hostname}:${port}`;

  function forwardTo(host?: string) {
    for (const client of clients) client.destroy();
    target = host === undefined ? undefined : new URL(host);
  }
  async function drain(timeoutMs = 500) {
    target = undefined;
    const pending = [...clients];
    if (pending.length === 0) return;
    await Promise.race([
      Promise.all(
        pending.map(
          (client) =>
            new Promise<void>((resolve) => {
              if (client.destroyed) resolve();
              else client.once("close", () => resolve());
            }),
        ),
      ),
      Bun.sleep(timeoutMs),
    ]);
    for (const client of pending) if (!client.destroyed) client.destroy();
  }
  return {
    origin,
    forwardTo,
    drain,
    connect(isConnected: boolean) {
      connected = isConnected;
      if (!connected) for (const client of clients) client.destroy();
    },
    [Symbol.asyncDispose]() {
      forwardTo();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

type CheckProgram = (hub: Program) => Promise<void>;

async function buildPrograms(cwd: string) {
  await prepareProtocol();
  const [relay, hub, dispatcher] = await Promise.all([
    buildPackage(root, "packages/app", join(cwd, "relay")),
    buildPackage(root, "packages/hub", join(cwd, "hub")),
    buildPackage(root, "packages/dispatcher", join(cwd, "dispatcher")),
  ]);
  return { relay, hub, dispatcher };
}

async function snapshotPrograms() {
  const cwd = mkdtempSync(join(tmpdir(), "jig-hub-program-build-"));
  try {
    const builds = await buildPrograms(cwd);
    const files = Object.entries(builds).map(([directory, build]) => ({
      directory,
      files: build.files.map((file) => {
        const path = join(cwd, directory, file);
        return {
          file,
          bytes: readFileSync(path),
          mode: statSync(path).mode & 0o777,
        };
      }),
    }));
    return { builds, files };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

let sharedSnapshot: ReturnType<typeof snapshotPrograms> | undefined;

/** Reuse the built bytes across cases in this test process. Each case still
 * installs its own copies with original modes so it can mutate its program or
 * relay without affecting any other test. Databases, signing keys, clocks,
 * listeners and subprocesses are created afresh by withProgram. */
async function installSharedPrograms(cwd: string) {
  sharedSnapshot ??= snapshotPrograms().catch((error) => {
    sharedSnapshot = undefined;
    throw error;
  });
  const { builds, files } = await sharedSnapshot;
  for (const { directory, files: artifacts } of files) {
    const destination = join(cwd, directory);
    mkdirSync(destination);
    for (const { file, bytes, mode } of artifacts) {
      const path = join(destination, file);
      writeFileSync(path, bytes);
      chmodSync(path, mode);
    }
  }
  return builds;
}

export async function withProgram(
  check: CheckProgram,
  prepare = installSharedPrograms,
) {
  const cwd = mkdtempSync(join(tmpdir(), "jig-hub-program-"));
  try {
    await using forwarder = await openHostForwarder();
    await check(await install(cwd, forwarder, await prepare(cwd)));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

interface ServeOptions {
  /** Configuration fields that differ for this start. */
  readonly overrides?: object;
  /** A module, or modules, the program loads first, to stand in for the
   * network or inject a fault. */
  readonly preload?: string | readonly string[];
  readonly env?: Record<string, string>;
  /** End the program without a chance to finish anything. */
  readonly crash?: boolean;
  readonly fault?: (
    child: Pick<Bun.Subprocess, "exitCode" | "exited" | "signalCode">,
    stderr: Promise<string>,
  ) => Promise<void>;
  /** How long the start may take, for a case whose start itself has to wait. */
  readonly startMs?: number;
}

interface LogRow {
  readonly event: string;
  readonly atMs: number;
  readonly fields: Record<string, unknown>;
}

/** What a start tells the operator while its PostgreSQL does not answer: the
 * cause, and that it waits. A slow server is enough for it. */
const AWAY_NOTICE =
  /^[\w-]+: .*\nPostgreSQL is away\. This start tries again until its server answers, and ends once it has run for 20 minutes, so that its service manager does not give up on it\.\n/gm;

/** Every whole line the program logged. A crash can cut the last one. Any other
 * line that is no row of the log fails here. */
function logRows(stderr: string): LogRow[] {
  return stderr
    .slice(0, stderr.lastIndexOf("\n") + 1)
    .replace(AWAY_NOTICE, "")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line));
}

type ProgramListeners = Record<"auth" | "feed" | "host" | "webhooks", string>;
export type Program = Awaited<ReturnType<typeof install>>;

async function install(
  cwd: string,
  forwarder: Awaited<ReturnType<typeof openHostForwarder>>,
  { relay, hub, dispatcher }: Awaited<ReturnType<typeof buildPrograms>>,
) {
  const relayPath = join(cwd, "relay");
  const config = {
    instanceId: "hub",
    generation: 1,
    databasePath: join(cwd, "hub.sqlite"),
    expectedManifestDigest: "a".repeat(64),
    expectedPackageDigest: hub.digest,
    compatiblePackageDigests: [dispatcher.digest],
    expectedRelayDigest: relay.digest,
    relayPath,
    recoveryUrlFile: join(cwd, "anchor"),
    recoveryOperatorUrlFile: join(cwd, "operator"),
    signingKeyFile: join(cwd, "signer"),
    authMode: "hub",
    dashboardOrigin: "http://viewer.test",
    listeners: {
      webhooks: loopback,
      host: loopback,
      feed: loopback,
      auth: loopback,
    },
    shutdownMs: 10_000,
  };
  const signer = generateKeyPairSync("ed25519").privateKey;
  const hubKeyFingerprint = keyFingerprint(
    wirePublicKey(createPublicKey(signer)),
  );
  writeFileSync(
    config.signingKeyFile,
    signer.export({
      type: "pkcs8",
      format: "pem",
    }),
    { mode: 0o600 },
  );
  for (const file of [config.recoveryUrlFile, config.recoveryOperatorUrlFile])
    writeFileSync(file, "postgres://private-marker@127.0.0.1:1/jig_hub_test", {
      mode: 0o600,
    });
  const env = installEnv(cwd, join(cwd, "denied.log"));
  const clock = controlledClock(cwd);
  const signIn = signInInside(cwd);
  function command(
    action: string,
    overrides: object = {},
    preload?: string | readonly string[],
    args: readonly string[] = [],
  ) {
    writeFileSync(
      join(cwd, "config.json"),
      JSON.stringify({ ...config, ...overrides }),
    );
    const preloads =
      preload === undefined
        ? []
        : typeof preload === "string"
          ? [preload]
          : preload;
    return [
      process.execPath,
      "--no-install",
      "--no-env-file",
      ...clock.preload,
      ...signIn.preload,
      ...preloads.flatMap((path) => ["--preload", path]),
      "hub/main.js",
      action,
      "config.json",
      ...args,
    ];
  }
  /** A start whose log is away waits for it. This one has run for as long as
   * it may, so it ends with its first refusal. */
  function late() {
    const path = join(cwd, "late.js");
    writeFileSync(
      path,
      `const now = performance.now.bind(performance);
let late = 0;
Object.defineProperty(performance, "now", { value: () => {
  const at = now() + late;
  late = ${LEAST_RUN_MS};
  return at;
} });
`,
    );
    return path;
  }
  function run(
    action: string,
    overrides: object = {},
    error?: string,
    args?: readonly string[],
  ) {
    // Startup reserves listeners before checking recovery. A refusal about
    // recovery or configuration uses ephemeral ports unless overridden.
    const ports =
      error && error !== "listener-bind-failed" ? freeListeners : {};
    const configured = { ...ports, ...overrides };
    const isAway = action === "start" && error === "recovery-unavailable";
    const preload = isAway ? late() : undefined;
    const result = Bun.spawnSync(command(action, configured, preload, args), {
      cwd,
      env,
      timeout: 15000,
    });
    const output = result.stdout.toString() + result.stderr.toString();
    expect(output).not.toMatch(/PRIVATE KEY|private-marker|postgres:\/\//);
    if (error) {
      expectSpawnExit(result, 1, action);
      expect(output).toContain(error);
      expect(output).not.toMatch(/hub.listening|"listeners"/);
    } else expectSpawnExit(result, 0, action);
    return output;
  }
  /** Run a command to its end while this process goes on, as a server that the
   * command asks must. */
  async function runBeside(
    action: string,
    { overrides, preload, env: added }: ServeOptions = {},
    args?: readonly string[],
  ) {
    const child = Bun.spawn(command(action, overrides, preload, args), {
      cwd,
      env: { ...env, ...added },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      child.stdout.text(),
      child.stderr.text(),
      child.exited,
    ]);
    expect(stdout + stderr).not.toMatch(/PRIVATE KEY|postgres:\/\//);
    return { stdout, stderr, exitCode };
  }
  let activeHost: string | undefined;
  function exposeListeners(listeners: ProgramListeners) {
    const previousHost = activeHost;
    const previousListeners = { ...config.listeners };
    activeHost = new URL(listeners.host).origin;
    forwarder.forwardTo(activeHost);
    // Commands inside the walk can deliberately contend with this Hub.
    for (const listener of ["auth", "feed", "host", "webhooks"] as const) {
      config.listeners[listener] = {
        ...loopback,
        port: Number(new URL(listeners[listener]).port),
      };
    }
    return {
      [Symbol.dispose]() {
        forwarder.forwardTo(previousHost);
        activeHost = previousHost;
        Object.assign(config.listeners, previousListeners);
      },
    };
  }
  async function serve(
    walk: (listeners: ProgramListeners) => Promise<void>,
    options: ServeOptions = {},
  ): Promise<LogRow[]> {
    const before = clock.now();
    const { overrides, preload } = options;
    const configured = { ...config, ...overrides } as {
      readonly databasePath?: string;
      readonly databaseUrlFile?: string;
    };
    const primary =
      configured.databasePath === config.databasePath ||
      (configured.databasePath === undefined &&
        configured.databaseUrlFile !== undefined);
    const child = Bun.spawn(command("start", overrides, preload), {
      cwd,
      env: { ...env, ...options.env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const errors = collectProgramStderr(child.stderr);
    try {
      const stdout = await waitForProgramOutput(
        child,
        readProgramLine(child.stdout),
        errors,
        "Hub start before listeners",
        options.startMs ?? 10_000,
      );
      const { listeners, keyFingerprint } = JSON.parse(stdout);
      expect(keyFingerprint).toBe(hubKeyFingerprint);
      expect(Object.keys(listeners).sort()).toEqual([
        "auth",
        "feed",
        "host",
        "webhooks",
      ]);
      using _listeners = primary ? exposeListeners(listeners) : undefined;
      await walk(listeners);
      if (options.fault) {
        await options.fault(child, errors.text);
        return [];
      }
      if (options.crash) {
        child.kill("SIGKILL");
        await child.exited;
        return logRows(await errors.text);
      }
      child.kill("SIGTERM");
      // The child enforces its own shutdown budget after receiving SIGTERM.
      // The parent waits for its exit; this guard only bounds a hang.
      const { shutdownMs } = { ...config, ...overrides };
      const exitCode = await waitForProgramExit(
        child,
        errors,
        "Hub shutdown exceeded its deadline",
        shutdownMs + 15_000,
      );
      const stderr = await errors.text;
      expectSpawnExit({ exitCode, stdout, stderr }, 0, "stop");
      expect(stderr + stdout).not.toMatch(/PRIVATE KEY|postgres:\/\//);
      const logs = logRows(stderr);
      expect(logs.at(-1)?.event).toBe("hub.stopped");
      for (const [listener, address] of Object.entries<string>(listeners)) {
        const log = logs.find(
          (row) =>
            row.event === "hub.listening" && row.fields.listener === listener,
        );
        expect(log?.fields.port).toBe(Number(new URL(address).port));
        expect(log?.atMs).toBeGreaterThanOrEqual(before);
        expect(log?.atMs).toBeLessThanOrEqual(clock.now());
      }
      return logs;
    } finally {
      await killProgram(child, errors);
    }
  }
  /** The installed programs of one host that trusts this Hub's key. */
  const enrollment = (hubUrl: string, repository?: string, state?: string) => {
    const origin = new URL(hubUrl).origin;
    return enrollmentPrograms(
      cwd,
      env,
      clock.preload,
      {
        instanceId: config.instanceId,
        hubUrl: origin === activeHost ? forwarder.origin : origin,
        hubKeyFingerprint,
      },
      repository,
      state,
    );
  };
  return {
    cwd,
    config,
    run,
    runBeside,
    serve,
    enrollment,
    clock,
    signIn,
    hostConnection: forwarder.connect,
  };
}

/** The shortest timer that a moved clock can end. */
const MOVED_TIMER_MS = 5_000;
/** How long the Hub waits for one write to PostgreSQL. */
const DATABASE_LIMIT_MS = 5_000;
const SPARES_DATABASE = "spares-database";

/** The wall clock of the installed programs, set from outside them: a preload
 * shifts what each one reads by the offset in a file, or stops it at the time
 * there. Forward offsets advance elapsed time in each process too. Host and Hub
 * share wall time so that their signed requests agree on the time. */
function controlledClock(cwd: string) {
  const file = join(cwd, "clock-offset");
  const moved = join(cwd, "clock-moves-timers");
  const real = () => Temporal.Now.instant().epochMilliseconds;
  let now = real;
  const write = (text: string) => {
    writeFileSync(`${file}.next`, text);
    renameSync(`${file}.next`, file);
  };
  const set = (ms: number) => {
    now = () => real() + ms;
    write(String(ms));
  };
  /** Every program reads exactly this time until the next call. */
  const freeze = (atMs: number) => {
    now = () => atMs;
    write(`=${atMs}`);
  };
  set(0);
  writeFileSync(
    join(cwd, "clock.js"),
    `const { existsSync, readFileSync } = require("node:fs");
const real = Date.now;
const moved = ${JSON.stringify(moved)};
const spares =
  existsSync(moved) && readFileSync(moved, "utf8") === ${JSON.stringify(SPARES_DATABASE)};
let shown;
const setting = () => {
  if (shown !== undefined) return shown;
  const text = readFileSync(${JSON.stringify(file)}, "utf8");
  if (spares) {
    shown = text;
    setImmediate(() => { shown = undefined; });
  }
  return text;
};
const read = () => {
  const text = setting();
  return text.startsWith("=") ? Number(text.slice(1)) : real() + Number(text);
};
// A forward offset models time passing between test steps. The absolute
// freeze used by recovery drills still lets elapsed time run normally.
const elapsed = performance.now.bind(performance);
let offset = Number(setting());
let advanced = 0;
Object.defineProperty(performance, "now", { value: () => {
  const next = Number(setting());
  if (Number.isFinite(offset) && Number.isFinite(next))
    advanced += Math.max(0, next - offset);
  offset = next;
  return elapsed() + advanced;
} });
Temporal.Now.instant = () => Temporal.Instant.fromEpochMilliseconds(read());
Date.now = read;
if (existsSync(moved)) {
  const wait = globalThis.setTimeout;
  globalThis.setTimeout = Object.assign((run, ms, ...rest) => {
    if (!(ms >= ${MOVED_TIMER_MS}) || (spares && ms === ${DATABASE_LIMIT_MS}))
      return wait(run, ms, ...rest);
    const due = performance.now() + ms;
    const timer = setInterval(() => {
      if (performance.now() < due) return;
      clearInterval(timer);
      run(...rest);
    }, 100);
    return timer;
  }, wait);
}
`,
  );
  return {
    preload: ["--preload", "./clock.js"],
    set,
    freeze,
    /** Programs that start from now on also end a long timer once a forward
     * offset has moved the clock past it. */
    movesTimers: () => writeFileSync(moved, ""),
    /** As `movesTimers`, but no step ends a database write that is under way:
     * its limit stays on real time, and a program sees a step only between two
     * turns of its event loop, as the Hub blocks while it waits for PostgreSQL.
     * A step beside a write would otherwise pause the Hub. */
    movesTimersBesideWrites: () => writeFileSync(moved, SPARES_DATABASE),
    now: () => now(),
  };
}
