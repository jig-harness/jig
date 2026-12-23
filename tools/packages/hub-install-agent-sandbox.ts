// Scope: the sandbox a managed agent really runs in, for the hub install's
// isolation proof. The harness builds it from its own mount list and verifies
// it inside before the program starts, so a mount added there is seen here.
import type { FileSink } from "bun";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { gitDirs } from "../../packages/harness/src/checkout.ts";
import { isolate } from "../../packages/harness/src/isolation.ts";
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
  stop(): void;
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

/** Installs the harness in a home of its own and builds one agent's sandbox with it. */
export async function startAgentSandbox(): Promise<AgentSandbox> {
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
    // The test runner marks what it starts with variables of its own. The way
    // to the model is served by this process, so a run may not block it.
    const start = (program: string, args: readonly string[]) =>
      runProgram(
        "/usr/bin/env",
        [
          "-i",
          ...Object.entries(env).map(([name, value]) => `${name}=${value}`),
          program,
          ...args,
        ],
        { cwd: "/", env: {} },
      );
    const spawn = (
      program: string,
      args: readonly string[],
    ): SpawnedSandboxProgram => {
      const child = Bun.spawn(
        [
          "/usr/bin/env",
          "-i",
          ...Object.entries(env).map(([name, value]) => `${name}=${value}`),
          program,
          ...args,
        ],
        {
          cwd: "/",
          env: {},
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
        },
      );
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
      stop: () => {
        end();
        suite.stop();
      },
    };
  } catch (error) {
    suite.stop();
    throw error;
  }
}
