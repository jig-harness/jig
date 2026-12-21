import { expect } from "bun:test";
import { SQL } from "bun";
import { AsyncLocalStorage } from "node:async_hooks";
import { createPublicKey, generateKeyPairSync } from "node:crypto";
import {
  cpSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { EMPTY_RECOVERY_CHECKPOINT } from "../../packages/hub/src/recovery-log/port.ts";
import {
  keyFingerprint,
  wirePublicKey,
} from "../../packages/protocol/src/host-proof.ts";
import { installEnv } from "./artifact-check.ts";
import { buildPackage, type BuildResult } from "./build-package.ts";
import { enrollmentPrograms } from "./hub-enrollment-programs.ts";
import { signInInside } from "./hub-program-sign-in.ts";
import { HubFixtureError } from "./hub-server-data.ts";
import { prepareProtocol } from "./hub-server-install.ts";
import { within } from "./hub-server-inbox.ts";

const root = join(import.meta.dirname, "../..");
const loopback = { hostname: "127.0.0.1", port: 0 };

const ROLES = ["hub_writer", "recovery_operator"];
const SQL_FILES = [
  "design/hub-storage/anchor.sql",
  "packages/hub/src/recovery-log/payload.sql",
  "packages/hub/src/recovery-log/postgres.sql",
];

const programCleanups = new AsyncLocalStorage<(() => Promise<void>)[]>();

interface AnchorScripts {
  readonly schema: readonly string[];
  readonly grants: string;
}

let cachedScripts: Promise<AnchorScripts> | undefined;

function anchorScripts(): Promise<AnchorScripts> {
  if (!cachedScripts) {
    cachedScripts = (async () => {
      const schema = await Promise.all(
        SQL_FILES.map((file) => Bun.file(join(root, file)).text()),
      );
      const readme = await Bun.file(
        join(root, "packages/hub/README.md"),
      ).text();
      const grants = readme.match(/```sql\n([\s\S]*?)\n```/)?.[1];
      if (!grants)
        throw new HubFixtureError("Missing documented PostgreSQL grants");
      return { schema, grants };
    })().catch((error) => {
      cachedScripts = undefined;
      throw error;
    });
  }
  return cachedScripts;
}

interface BuiltArtifacts {
  readonly dir: string;
  readonly relay: BuildResult;
  readonly hub: BuildResult;
  readonly dispatcher: BuildResult;
}

let cachedArtifacts: Promise<BuiltArtifacts> | undefined;

/** Build the three Hub walkthrough packages once per process; each test copies
 * them into its own scratch directory so mutations stay isolated. */
function buildArtifacts(): Promise<BuiltArtifacts> {
  if (!cachedArtifacts) {
    cachedArtifacts = (async () => {
      await prepareProtocol();
      const dir = mkdtempSync(join(tmpdir(), "jig-hub-artifacts-"));
      try {
        const [relay, hub, dispatcher] = await Promise.all([
          buildPackage(root, "packages/app", join(dir, "relay")),
          buildPackage(root, "packages/hub", join(dir, "hub")),
          buildPackage(root, "packages/dispatcher", join(dir, "dispatcher")),
        ]);
        return { dir, relay, hub, dispatcher };
      } catch (error) {
        rmSync(dir, { recursive: true, force: true });
        throw error;
      }
    })().catch((error) => {
      cachedArtifacts = undefined;
      throw error;
    });
  }
  return cachedArtifacts;
}

/** Provision an isolated PostgreSQL database on the disposable local server so
 * walkthrough suites can run side by side. Drops the database when `withProgram`
 * ends or when disposed explicitly. */
export async function provisionAnchor(address: string) {
  const adminUrl = new URL(address);
  if (
    adminUrl.hostname !== "127.0.0.1" ||
    adminUrl.pathname !== "/jig_hub_test" ||
    adminUrl.search
  )
    throw new HubFixtureError(
      "The walkthrough requires a disposable local jig_hub_test database",
    );
  const database = `jig_walk_${crypto.randomUUID().replaceAll("-", "")}`;
  const admin = new SQL(adminUrl, { max: 1 });
  let created = false;
  try {
    // Serialize role creation and template1 cloning across parallel suites.
    await admin`SELECT pg_advisory_lock(hashtext('jig_create_database'))`;
    try {
      for (const role of ROLES) {
        const [known] =
          await admin`SELECT 1 FROM pg_roles WHERE rolname=${role}`;
        if (!known) await admin.unsafe(`CREATE ROLE ${role} LOGIN`).simple();
      }
      await admin.unsafe(`CREATE DATABASE ${database}`).simple();
      created = true;
    } finally {
      await admin`SELECT pg_advisory_unlock(hashtext('jig_create_database'))`;
    }
  } finally {
    await admin.close();
  }

  let dropped = false;
  const drop = async () => {
    if (!created || dropped) return;
    dropped = true;
    const cleaner = new SQL(adminUrl, { max: 1 });
    try {
      await cleaner
        .unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`)
        .simple();
    } finally {
      await cleaner.close();
    }
  };

  const ownerUrl = new URL(adminUrl);
  ownerUrl.pathname = `/${database}`;
  const owner = new SQL(ownerUrl, { max: 1 });
  try {
    const { schema, grants } = await anchorScripts();
    await owner`SET search_path TO public`;
    for (const sql of schema) await owner.unsafe(sql).simple();
    await owner.unsafe(grants).simple();
    await owner`INSERT INTO public.coordinator VALUES ('hub', 1, 0)`;
    for (const partition of ["directory", "work"])
      await owner`INSERT INTO public.anchor_head VALUES ('hub', ${partition}, 0, ${EMPTY_RECOVERY_CHECKPOINT.digest})`;
  } catch (error) {
    await owner.close();
    await drop();
    throw error;
  }
  await owner.close();

  const loginUrl = new URL(ownerUrl);
  loginUrl.password = "";
  loginUrl.username = "hub_writer";
  const writer = loginUrl.href;
  loginUrl.username = "recovery_operator";
  const operator = loginUrl.href;
  programCleanups.getStore()?.push(drop);
  return {
    writer,
    operator,
    owner: ownerUrl.href,
    [Symbol.asyncDispose]: drop,
  };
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

export async function withProgram(check: (hub: Program) => Promise<void>) {
  const cwd = mkdtempSync(join(tmpdir(), "jig-hub-program-"));
  const cleanups: (() => Promise<void>)[] = [];
  let failure: unknown;
  let hasFailure = false;
  try {
    await programCleanups.run(cleanups, async () => {
      await check(await install(cwd));
    });
  } catch (error) {
    failure = error;
    hasFailure = true;
  } finally {
    for (const cleanup of cleanups.splice(0).reverse())
      try {
        await cleanup();
      } catch (error) {
        if (!hasFailure) {
          failure = error;
          hasFailure = true;
        }
      }
    rmSync(cwd, { recursive: true, force: true });
  }
  if (hasFailure) throw failure;
}

interface ServeOptions {
  /** Configuration fields that differ for this start. */
  readonly overrides?: object;
  /** A module the program loads first, to stand in for the network. */
  readonly preload?: string;
  readonly env?: Record<string, string>;
  /** End the program without a chance to finish anything. */
  readonly crash?: boolean;
}

interface LogRow {
  readonly event: string;
  readonly atMs: number;
  readonly fields: Record<string, unknown>;
}

/** Every whole line the program logged. A crash can cut the last one. */
function logRows(stderr: string): LogRow[] {
  return stderr
    .slice(0, stderr.lastIndexOf("\n") + 1)
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line));
}

export type Program = Awaited<ReturnType<typeof install>>;

async function install(cwd: string) {
  const artifacts = await buildArtifacts();
  const relayPath = join(cwd, "relay");
  const installed = join(cwd, "hub");
  const { relay, hub, dispatcher } = artifacts;
  cpSync(join(artifacts.dir, "relay"), relayPath, { recursive: true });
  cpSync(join(artifacts.dir, "hub"), installed, { recursive: true });
  cpSync(join(artifacts.dir, "dispatcher"), join(cwd, "dispatcher"), {
    recursive: true,
  });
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
    shutdownMs: 2000,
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
    preload?: string,
    args: readonly string[] = [],
  ) {
    writeFileSync(
      join(cwd, "config.json"),
      JSON.stringify({ ...config, ...overrides }),
    );
    return [
      process.execPath,
      "--no-install",
      "--no-env-file",
      ...clock.preload,
      ...signIn.preload,
      ...(preload === undefined ? [] : ["--preload", preload]),
      "hub/main.js",
      action,
      "config.json",
      ...args,
    ];
  }
  function run(
    action: string,
    overrides: object = {},
    error?: string,
    args?: readonly string[],
  ) {
    const result = Bun.spawnSync(command(action, overrides, undefined, args), {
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
  ) {
    const child = Bun.spawn(command(action, overrides, preload), {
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
  async function serve(
    walk: (
      listeners: Record<"auth" | "feed" | "host" | "webhooks", string>,
    ) => Promise<void>,
    options: ServeOptions = {},
  ): Promise<LogRow[]> {
    const before = clock.now();
    const { overrides, preload } = options;
    const child = Bun.spawn(command("start", overrides, preload), {
      cwd,
      env: { ...env, ...options.env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const errors = child.stderr.text();
    try {
      const first = await within(readLine(child.stdout), 10000);
      if (!first) {
        if (first === undefined)
          throw new HubFixtureError("Timed out waiting for listeners");
        throw new HubFixtureError(await errors);
      }
      const stdout = first;
      const { listeners, keyFingerprint } = JSON.parse(stdout);
      expect(keyFingerprint).toBe(hubKeyFingerprint);
      expect(Object.keys(listeners).sort()).toEqual([
        "auth",
        "feed",
        "host",
        "webhooks",
      ]);
      // Require a restart to bind every original port again.
      for (const listener of ["auth", "feed", "host", "webhooks"] as const) {
        config.listeners[listener] = {
          ...loopback,
          port: Number(new URL(listeners[listener]).port),
        };
      }
      await walk(listeners);
      if (options.crash) {
        child.kill("SIGKILL");
        await child.exited;
        return logRows(await errors);
      }
      child.kill("SIGTERM");
      // The child enforces its shutdown budget after receiving SIGTERM.
      // A 2.2 s scheduling stall reproduced a false timeout. Allow the
      // parent another 3 s to observe delivery and exit on a busy runner.
      const exitCode = await within(child.exited, config.shutdownMs + 3_000);
      if (exitCode === undefined)
        throw new HubFixtureError("Hub shutdown exceeded its deadline");
      const stderr = await errors;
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
      if (child.exitCode === null) child.kill("SIGKILL");
      await child.exited;
      await errors;
    }
  }
  /** The installed programs of one host that trusts this Hub's key. */
  const enrollment = (hubUrl: string, repository?: string) =>
    enrollmentPrograms(
      cwd,
      env,
      clock.preload,
      {
        instanceId: config.instanceId,
        hubUrl: new URL(hubUrl).origin,
        hubKeyFingerprint,
      },
      repository,
    );
  return { cwd, config, run, runBeside, serve, enrollment, clock, signIn };
}

/** The wall clock of the installed programs, set from outside them: a preload
 * shifts what each one reads by the offset in a file, or stops it at the time
 * there. It reads the file every time, so a running Hub sees a change too. Host
 * and Hub share it, since their signed requests have to agree on the time. */
function controlledClock(cwd: string) {
  const file = join(cwd, "clock-offset");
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
    `const { readFileSync } = require("node:fs");
const real = Date.now;
const read = () => {
  const text = readFileSync(${JSON.stringify(file)}, "utf8");
  return text.startsWith("=") ? Number(text.slice(1)) : real() + Number(text);
};
Temporal.Now.instant = () => Temporal.Instant.fromEpochMilliseconds(read());
Date.now = read;
// Compress the Hub's 500 ms feed poll and 1 s decision polls without changing
// any shutdown, request, or database deadline.
const wait = globalThis.setTimeout;
globalThis.setTimeout = Object.assign(
  (run, ms, ...rest) => wait(run, ms === 500 || ms === 1_000 ? 50 : ms, ...rest),
  wait,
);
`,
  );
  return {
    preload: ["--preload", "./clock.js"],
    set,
    freeze,
    now: () => now(),
  };
}

async function readLine(output: ReadableStream<Uint8Array>) {
  const reader = output.getReader();
  const decoder = new TextDecoder();
  let text = "";
  while (!text.includes("\n")) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  return text;
}
