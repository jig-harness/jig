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
import { runChild, startChild } from "./child.ts";
import type { HubModelIndex } from "./index-types.ts";

const SERVER_START_MS = 60_000;

export interface SharedServer {
  readonly endpoint: string;
  stop(): void;
}

/** The Java major version on the path, or why there is none. */
export async function javaMajor(
  env: Record<string, string | undefined>,
): Promise<{ major?: number; problem?: string }> {
  const run = await runChild(["java", "-version"], {
    cwd: tmpdir(),
    env,
    timeoutSec: 30,
  });
  if (run.startError !== undefined || run.code !== 0)
    return {
      problem: `java is not available (${run.startError ?? run.output.trim().split("\n")[0] ?? "no output"})`,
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

async function accepts(port: number): Promise<boolean> {
  return await new Promise((resolve) => {
    const socket = createConnection({ port, host: "127.0.0.1" });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

/** One trivial check, so Quint downloads the pinned Apalache distribution. */
async function fetchApalache(
  index: HubModelIndex,
  env: Record<string, string | undefined>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-models-"));
  try {
    const model = join(dir, "probe.qnt");
    writeFileSync(
      model,
      "module probe {\n  var x: int\n  action init = x' = 0\n  action step = x' = x\n  val ok = true\n}\n",
    );
    await runChild(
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
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Start one Apalache server for every check, so each pays for the model and
    not for a JVM. Without one the checks fall back to a server each. */
export async function startSharedServer(
  index: HubModelIndex,
  env: Record<string, string | undefined>,
  scratch: string,
): Promise<SharedServer | undefined> {
  if (!existsSync(apalacheBinary(index))) await fetchApalache(index, env);
  if (!existsSync(apalacheBinary(index))) return undefined;
  const port = await freePort();
  const cwd = join(scratch, "server");
  mkdirSync(cwd, { recursive: true });
  const child = startChild(
    [apalacheBinary(index), "server", `--port=${port}`],
    { cwd, env, timeoutSec: 3600 },
  );
  const deadline = currentMs() + SERVER_START_MS;
  while (currentMs() < deadline) {
    if (await accepts(port))
      return { endpoint: `127.0.0.1:${port}`, stop: child.stop };
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  child.stop();
  return undefined;
}
