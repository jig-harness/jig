// Scope: the sandbox a managed agent really runs in, for the hub install's
// isolation proof. The harness builds it from its own mount list and verifies
// it inside before the program starts, so a mount added there is seen here.
// Agents never run as root, and bubblewrap mounts more when root starts it, so
// a test that runs as root has the checkout's owner build and enter it.
import type { FileSink } from "bun";
import { mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { gitDirs } from "../../packages/harness/src/checkout.ts";
import { isolate } from "../../packages/harness/src/isolation.ts";
import {
  closed,
  fields,
  listOf,
  parseJson,
  type Reader,
  text,
} from "../../packages/harness/src/shape.ts";
import { HubInstallError } from "../hub-install/staging.ts";
import { git } from "./harness/git-fixture.ts";
import {
  homeEnv,
  installInto,
  type Ran,
  runProgram,
  startSuite,
} from "./harness/suite.ts";

export interface SpawnedSandboxProgram {
  readonly stdin: FileSink;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  kill(): void;
}

export interface AgentSandbox {
  /** Runs a program as the harness starts its agent. */
  run(program: string, args: readonly string[]): Promise<Ran>;
  /** Spawns a program inside the same sandbox with piped stdio so a caller can
   * coordinate an access attempt with an external transition. */
  spawn(program: string, args: readonly string[]): SpawnedSandboxProgram;
  /** Runs it with the same arguments of bubblewrap and `shown` mounted besides.
   * The harness's check inside refuses such a sandbox, so it is left out. */
  runShowing(
    shown: readonly string[],
    program: string,
    args: readonly string[],
  ): Promise<Ran>;
  /** The host's paths that the sandbox shows. */
  readonly sources: readonly string[];
  stop(): Promise<void>;
}

/** The arguments of bubblewrap with `shown` mounted last and `command` started. */
function showing(
  args: readonly string[],
  shown: readonly string[],
  command: readonly string[],
): string[] {
  const sealed = args.indexOf("--remount-ro");
  const end = args.indexOf("--");
  if (sealed < 0 || end < sealed)
    throw new HubInstallError("The harness starts its sandbox another way");
  return [
    ...args.slice(0, sealed),
    ...shown.flatMap((path) => ["--bind", path, path]),
    ...args.slice(sealed, end + 1),
    ...command,
  ];
}

/** One agent's sandbox, built and not yet entered. */
interface BuiltSandbox {
  /** Its environment, as `NAME=value`. */
  readonly env: readonly string[];
  enter(
    program: string,
    args: readonly string[],
  ): { readonly program: string; readonly args: readonly string[] };
  stop(): Promise<void>;
}

/** Installs the harness in a home of its own and builds one agent's sandbox with it. */
async function buildSandbox(): Promise<BuiltSandbox> {
  const suite = await startSuite({ managed: true });
  try {
    const installed = await installInto(suite, "hub-isolation");
    expectSpawnExit(installed.ran, 0, "jig install");
    const workspace = realpathSync(suite.checkout);
    git(workspace, [
      ...["-c", "user.name=x", "-c", "user.email=x@y.example"],
      ...["commit", "-q", "--allow-empty", "-m", "first"],
    ]);
    const dirs = gitDirs(workspace);
    if (!dirs.ok) throw new HubInstallError(dirs.reason);
    const outputDir = join(suite.scratch, "output");
    mkdirSync(outputDir);
    const snapshot = join(suite.scratch, "snapshot.json");
    writeFileSync(snapshot, "{}");
    const record = installed.record();
    const [tool] = record.tools;
    if (tool === undefined) throw new HubInstallError("No tool is installed");
    const isolation = await isolate(
      { workspace, outputDir, tool },
      snapshot,
      {
        ...dirs.value,
        commit: git(workspace, ["rev-parse", "HEAD"]),
        ref: git(workspace, ["symbolic-ref", "HEAD"]),
      },
      record,
      homeEnv(suite, installed.home),
      join(suite.scratch, "jig-agent"),
      Temporal.Now.instant().add({ minutes: 2 }).epochMilliseconds,
    );
    if (!isolation.ok) throw new HubInstallError(isolation.reason);
    const { enter, env, end } = isolation.value;
    return {
      env: Object.entries(env).map(([name, value]) => `${name}=${value}`),
      enter,
      stop: async () => {
        end();
        suite.stop();
      },
    };
  } catch (error) {
    suite.stop();
    throw error;
  }
}

/** What the holder of a sandbox tells the test about it, in one line. */
const line = text(/^/);
const HELD = closed({
  env: listOf(line, 1, 1000),
  program: line,
  args: listOf(line, 1, 10_000),
});

function readAs<T>(body: string, reader: Reader<T>, what: string): T {
  const read = parseJson(body, reader, what);
  if (!read.ok) throw new HubInstallError(`Unexpected ${read.at}`);
  return read.value;
}

/** Has `as`, an account that is not root, build a sandbox and hold it until
 * the test ends. The harness's order is the last argument of bubblewrap, and
 * only the program it names changes from run to run. */
async function holdSandbox(as: readonly string[]): Promise<BuiltSandbox> {
  const holder = Bun.spawn(
    [...as, process.execPath, "--no-env-file", import.meta.path],
    {
      // The home and temporary folders that root's test run names are closed
      // to others.
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    },
  );
  const reader = holder.stdout.getReader();
  const decoder = new TextDecoder();
  let told = "";
  while (!told.endsWith("\n")) {
    const { done, value } = await reader.read();
    if (done) throw new HubInstallError("The sandbox could not be built");
    told += decoder.decode(value, { stream: true });
  }
  const { env, program: entry, args: before } = readAs(told, HELD, "sandbox");
  const order = readAs(before.at(-1) ?? "", fields, "harness order");
  return {
    env,
    enter: (program, args) => ({
      program: entry,
      args: [
        ...before.slice(0, -1),
        JSON.stringify({ ...order, program, args }),
      ],
    }),
    stop: async () => {
      // The end of its input lets the holder clean up.
      await holder.stdin.end();
      await holder.exited;
    },
  };
}

/** How root starts a program as the checkout's owner, or nothing to add for
 * anyone else, and where root owns the checkout itself. */
function asOwner(): string[] {
  const { uid, gid } = statSync(import.meta.path);
  if (process.getuid?.() !== 0 || uid === 0) return [];
  return [
    ...["/usr/bin/setpriv", "--reuid", String(uid), "--regid", String(gid)],
    ...["--init-groups", "--"],
  ];
}

/** The sandbox of one agent, as an account that is not root where there is one. */
export async function startAgentSandbox(): Promise<AgentSandbox> {
  const as = asOwner();
  const { env, enter, stop } =
    as.length === 0 ? await buildSandbox() : await holdSandbox(as);
  // The test runner marks what it starts with variables of its own. The way
  // to the model may be served by this process, so a run may not block it.
  const clean = [...as, "/usr/bin/env", "-i", ...env];
  const [first = "", ...rest] = clean;
  const start = (program: string, args: readonly string[]) =>
    runProgram(first, [...rest, program, ...args], { cwd: "/", env: {} });
  const spawn = (
    program: string,
    args: readonly string[],
  ): SpawnedSandboxProgram => {
    const child = Bun.spawn([...clean, program, ...args], {
      cwd: "/",
      env: {},
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      stdin: child.stdin,
      stdout: child.stdout,
      stderr: child.stderr,
      exited: child.exited,
      kill: () => {
        child.kill();
      },
    };
  };
  const { args: built } = enter("/bin/true", []);
  return {
    run: (program, args) => {
      const entered = enter(program, args);
      return start(entered.program, entered.args);
    },
    spawn: (program, args) => {
      const entered = enter(program, args);
      return spawn(entered.program, entered.args);
    },
    runShowing: (shown, program, args) => {
      const entered = enter(program, args);
      return start(
        entered.program,
        showing(entered.args, shown, [program, ...args]),
      );
    },
    sources: built.flatMap((arg, at) =>
      arg === "--bind" || arg === "--ro-bind" ? (built[at + 1] ?? []) : [],
    ),
    stop,
  };
}

if (import.meta.main) {
  const { env, enter, stop } = await buildSandbox();
  console.log(JSON.stringify({ env, ...enter("/bin/true", []) }));
  await new Response(Bun.stdin.stream()).text();
  await stop();
}
