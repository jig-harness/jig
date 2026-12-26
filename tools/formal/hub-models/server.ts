import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createConnection, createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { currentMs } from "../../../plugin/shared/time.ts";
import { runRooted } from "../../packages/child.ts";
import { startChild } from "./child.ts";
import type { HubModelIndex } from "./index-types.ts";
import { listenerInspectionSupported, ownsListener } from "./listener.ts";

const SERVER_START_MS = 60_000;

export interface SharedServer {
  readonly endpoint: string;
  stop(): void;
}

/** The Java major version on the path, or why there is none. */
export async function javaMajor(
  env: Record<string, string | undefined>,
): Promise<{ major?: number; problem?: string }> {
  // Resolve against the PATH this run was given, not the one this process has.
  const found = Bun.which("java", { PATH: env.PATH ?? "" });
  if (found === null) return { problem: "java is not available on the PATH" };
  const run = await runRooted([found, "-version"], {
    cwd: tmpdir(),
    env,
    timeoutSec: 30,
  });
  if (run.code !== 0)
    return {
      problem: `java is not available (${run.output.trim().split("\n")[0] ?? "no output"})`,
    };
  const match = /version "(\d+)/.exec(run.output);
  return match?.[1] === undefined
    ? {
        problem: `cannot read the Java version from: ${run.output.trim().split("\n")[0] ?? ""}`,
      }
    : { major: Number(match[1]) };
}

function apalacheBinary(index: HubModelIndex): string {
  return join(
    homedir(),
    ".quint",
    `apalache-dist-${index.tools.apalache}`,
    "apalache",
    "bin",
    "apalache-mc",
  );
}

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port =
        typeof address === "object" && address !== null ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

/** The longest one connection probe may take. */
const PROBE_MS = 500;

async function accepts(port: number): Promise<boolean> {
  return await new Promise((resolve) => {
    const socket = createConnection({ port, host: "127.0.0.1" });
    // A connect that neither succeeds nor fails must not outlast the caller's
    // own deadline: it ends the probe as "not accepting".
    socket.setTimeout(PROBE_MS, () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

/** One trivial check, so Quint downloads the pinned Apalache distribution.
    Returns how the check ended and what it printed, unless it passed. */
async function fetchApalache(
  index: HubModelIndex,
  env: Record<string, string | undefined>,
): Promise<string | undefined> {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-models-"));
  try {
    const model = join(dir, "probe.qnt");
    writeFileSync(
      model,
      "module probe {\n  var x: int\n  action init = x' = 0\n  action step = x' = x\n  val ok = true\n}\n",
    );
    const run = await runRooted(
      [
        "bunx",
        "--package",
        `@informalsystems/quint@${index.tools.quint}`,
        "quint",
        "verify",
        model,
        "--backend=apalache",
        `--apalache-version=${index.tools.apalache}`,
        "--max-steps=1",
        "--invariant=ok",
      ],
      { cwd: dir, env, timeoutSec: 300 },
    );
    return run.reported && run.code === 0
      ? undefined
      : `the check that installs it ${run.timedOut ? "timed out" : `ended with exit ${run.code}`}: ${run.output}`;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Install the pinned Apalache unless it is there. Returns why it did not work:
    Quint can leave the launcher in place and still fail its first check, and
    that launcher is removed, so the next call does not take it for installed.
    Nothing keeps two runs from installing at once, so runs that start together
    need it installed before them. */
export async function installApalache(
  index: HubModelIndex,
  env: Record<string, string | undefined>,
): Promise<string | undefined> {
  if (existsSync(apalacheBinary(index))) return undefined;
  const problem = await fetchApalache(index, env);
  if (problem !== undefined) {
    rmSync(apalacheBinary(index), { force: true });
    return problem;
  }
  if (existsSync(apalacheBinary(index))) return undefined;
  return "the check that installs it passed, but left no Apalache behind";
}

/** Why the installed Apalache cannot be used: what it printed when it did not
    start, or did not answer with the pinned version. */
export async function apalacheProblem(
  index: HubModelIndex,
  env: Record<string, string | undefined>,
): Promise<string | undefined> {
  const run = await runRooted([apalacheBinary(index), "version"], {
    cwd: tmpdir(),
    env,
    timeoutSec: 60,
  });
  return run.reported &&
    run.code === 0 &&
    run.stdout.trim() === index.tools.apalache
    ? undefined
    : `its version command ended with exit ${run.code}: ${run.output}`;
}

/** Start one Apalache server for every check, so each pays for the model and
    not for a JVM. Without one the checks fall back to a server each. */
export async function startSharedServer(
  index: HubModelIndex,
  env: Record<string, string | undefined>,
  scratch: string,
): Promise<SharedServer | undefined> {
  if ((await installApalache(index, env)) !== undefined) return undefined;
  // Without a way to tell whose process holds a listener, a server is never
  // shared: each check then falls back to its own.
  if (!listenerInspectionSupported()) return undefined;
  const port = await freePort();
  // A listener that is already there is not ours: its verdicts would be
  // another process's, so fall back to a server for each check.
  if (await accepts(port)) return undefined;
  const cwd = join(scratch, "server");
  mkdirSync(cwd, { recursive: true });
  const child = startChild(
    [apalacheBinary(index), "server", `--port=${port}`],
    { cwd, env, timeoutSec: 3600 },
  );
  let ended = false;
  void child.exited.then(() => {
    ended = true;
  });
  const deadline = currentMs() + SERVER_START_MS;
  while (currentMs() < deadline && !ended) {
    // The port is shared only while the listening socket belongs to the tree
    // this call started: another listener on the port is not ours, even when
    // this tree is still starting its own.
    if ((await accepts(port)) && ownsListener(child.pid, port))
      return { endpoint: `127.0.0.1:${port}`, stop: child.stop };
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  child.stop();
  return undefined;
}
