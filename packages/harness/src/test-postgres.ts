// Scope: a PostgreSQL cluster made by the supervisor inside an already
// verified agent isolation. Its processes are in the agent's control group
// and PID namespace, and its data lives on the isolation's /tmp mount.
import { spawn, type SpawnOptions, spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { TestPostgres } from "@jig/protocol/contract";
import { errorName, ok, type Outcome, refuse } from "./refusal.ts";

const HOST = "127.0.0.1";
const PORT = "5432";
const USER = "jig";
const DATABASE = "postgres";
const STARTUP_MS = 30_000;
const WAIT_INTERVAL_MS = 50;
const PROBE_MS = 2_000;
const MAX_DIAGNOSTIC = 240;
/** How long a killed server may take to be reaped before teardown gives up. */
const CLEANUP_MS = 10_000;

export const TEST_POSTGRES_URL = `postgresql://${USER}@${HOST}:${PORT}/${DATABASE}`;

const diagnostic = (printed: string) =>
  stripVTControlCharacters(printed)
    .replace(/\p{Cc}+/gu, " ")
    .trim()
    .slice(-MAX_DIAGNOSTIC);

interface RunningPostgres {
  readonly env: Readonly<Record<string, string>>;
  end(): Promise<void>;
}

const unavailable = (major: number, why: string) =>
  refuse(
    "dependency-unavailable",
    `PostgreSQL ${major} for pickup tests: ${why}`,
  );

export async function startTestPostgres({
  major,
  urlEnv,
}: TestPostgres): Promise<Outcome<RunningPostgres>> {
  const bin = `/usr/lib/postgresql/${major}/bin`;
  const options = {
    cwd: "/",
    env: { LC_ALL: "C", PATH: "/usr/bin:/bin" },
    stdio: ["ignore", "ignore", "pipe"],
  } satisfies SpawnOptions;
  let data: string;
  try {
    // A private, randomly named directory inside the isolation's own /tmp mount.
    data = mkdtempSync(join(tmpdir(), "jig-postgres-"));
  } catch (error) {
    return unavailable(
      major,
      `could not create its data directory (${errorName(error)})`,
    );
  }
  const created = spawnSync(
    join(bin, "initdb"),
    ["-D", data, "-U", USER, "--auth=trust", "--no-sync", "--encoding=UTF8"],
    {
      ...options,
      encoding: "utf8",
      timeout: STARTUP_MS,
      killSignal: "SIGKILL",
    },
  );
  if (created.status !== 0)
    return unavailable(
      major,
      diagnostic(created.stderr ?? "") ||
        (created.error ? errorName(created.error) : "initdb failed"),
    );
  const server = spawn(
    join(bin, "postgres"),
    [
      "-D",
      data,
      "-h",
      HOST,
      "-p",
      PORT,
      "-c",
      "unix_socket_directories=",
      "-c",
      "shared_buffers=16MB",
      "-c",
      "dynamic_shared_memory_type=mmap",
    ],
    options,
  );
  let stopped = false;
  let ready = false;
  let failure = "";
  server.stderr?.on("data", (chunk: Buffer) => {
    if (!ready) failure = diagnostic(failure + chunk.toString());
  });
  const exited = new Promise<void>((resolve) => {
    server.once("exit", () => {
      stopped = true;
      resolve();
    });
    server.once("error", (error) => {
      failure = errorName(error);
      stopped = true;
      resolve();
    });
  });
  const end = async () => {
    if (!stopped) server.kill("SIGKILL");
    const late = Promise.withResolvers<"timeout">();
    const timer = setTimeout(() => late.resolve("timeout"), CLEANUP_MS);
    const ended = await Promise.race([
      exited.then(() => "exited" as const),
      late.promise,
    ]).finally(() => clearTimeout(timer));
    if (ended === "timeout")
      process.stderr.write(
        `jig: PostgreSQL ${major} did not exit within ${CLEANUP_MS} ms of SIGKILL\n`,
      );
    // A backend could still hold this pipe. The PID namespace takes it down.
    server.stderr?.destroy();
  };
  const late = AbortSignal.timeout(STARTUP_MS);
  while (!stopped && !late.aborted) {
    const probe = spawnSync(
      join(bin, "pg_isready"),
      ["-q", "-h", HOST, "-p", PORT, "-U", USER, "-d", DATABASE, "-t", "1"],
      { ...options, timeout: PROBE_MS, killSignal: "SIGKILL" },
    );
    if (probe.status === 0) {
      ready = true;
      return ok({
        env: Object.fromEntries(
          urlEnv.map((name) => [name, TEST_POSTGRES_URL]),
        ),
        end,
      });
    }
    if (probe.error) {
      failure = errorName(probe.error);
      break;
    }
    await Bun.sleep(WAIT_INTERVAL_MS);
  }
  await end();
  return unavailable(major, failure || "the database did not start");
}
