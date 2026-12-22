import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

// The CLI prints only the top-level message, including for aggregates.
function combined(errors: unknown[]) {
  return new AggregateError(errors, errors.map(message).join("\n"));
}

export async function finishAll(tasks: Promise<unknown>[]) {
  const failures = (await Promise.allSettled(tasks))
    .filter((result) => result.status === "rejected")
    .map((result) => result.reason);
  if (failures.length === 1) throw failures[0];
  if (failures.length) throw combined(failures);
}

export async function withCleanup<T>(
  work: () => Promise<T>,
  cleanup: () => void | Promise<void>,
): Promise<T> {
  let value: T;
  try {
    value = await work();
  } catch (failure) {
    try {
      await cleanup();
    } catch (cleanupFailure) {
      throw combined([failure, cleanupFailure]);
    }
    throw failure;
  }
  await cleanup();
  return value;
}

export const docker = (...args: string[]) =>
  execFileSync("docker", args, {
    timeout: 20000,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

function initializing(error: unknown): error is Error & { stdout: string } {
  if (!(error instanceof Error)) return false;
  const { status, stdout } = error as { status?: number; stdout?: string };
  // Docker itself can return 1, so require a pg_isready status line too.
  return (
    (status === 1 || status === 2) &&
    / - (rejecting connections|no response)/.test(String(stdout))
  );
}

function waitForServer(target: string) {
  const deadline = Date.now() + 30000;
  while (!docker("logs", target).includes("init process complete")) {
    assert.ok(Date.now() < deadline, "PostgreSQL initialization timeout");
  }
  waitForReadiness(target, deadline);
}

/** Docker published no loopback port for the container's 5432/tcp. */
class PortUnpublished extends Error {
  override name = "PortUnpublished";
  constructor(target: string, output: string) {
    super(`Docker published no port for ${target}/5432/tcp: ${output}`);
  }
}

class ReadinessTimeout extends Error {
  readonly code = "ETIMEDOUT";
  constructor(cause: Error & { stdout: string }) {
    super(
      `PostgreSQL readiness timeout: ${cause.message} ${cause.stdout.trim()}`,
      { cause },
    );
  }
}

function waitForReadiness(target: string, deadline: number) {
  for (;;) {
    try {
      docker("exec", target, "pg_isready", "-U", "postgres");
      return;
    } catch (cause) {
      if (!initializing(cause)) throw cause;
      if (Date.now() >= deadline) throw new ReadinessTimeout(cause);
    }
  }
}

/** Arguments that start the trial container (no network) or the benchmark
 * container (loopback port, password, byte-order collation). */
function containerArgs(mode: "trial" | "bench", name: string, secret: string) {
  const image = [
    "--rm",
    "--pull=never",
    "-d",
    "--name",
    name,
    "--label",
    `jig.runner=${name}`,
  ];
  if (mode === "trial")
    return [
      "run",
      ...image,
      "--network=none",
      "-e",
      "POSTGRES_HOST_AUTH_METHOD=trust",
      "postgres:18-alpine",
      "-c",
      "listen_addresses=",
    ];
  return [
    "run",
    ...image,
    "-p",
    "127.0.0.1::5432",
    "-e",
    `POSTGRES_PASSWORD=${secret}`,
    "-e",
    "POSTGRES_INITDB_ARGS=--locale=C --encoding=UTF8",
    "postgres:18-alpine",
    "-c",
    "listen_addresses=*",
    "-c",
    "statement_timeout=10000",
  ];
}

/** The host port Docker published for `target`'s 5432/tcp, validated. */
function publishedPort(target: string): string {
  const output = docker("port", target, "5432/tcp");
  for (const line of output.split("\n")) {
    const port = line.trim().split(":").at(-1) ?? "";
    const number = Number(port);
    if (/^\d+$/.test(port) && number > 0 && number <= 65535) return port;
  }
  throw new PortUnpublished(target, output);
}

/** Run `work` against a disposable PostgreSQL container. The trial mode has no
 * network; the benchmark mode also receives a loopback connection URL. */
export async function isolatedPostgres(
  mode: "trial" | "bench",
  run: (target: string, url: string) => Promise<void>,
) {
  const name = `jig-${mode}-${crypto.randomUUID()}`;
  const label = `jig.runner=${name}`;
  const secret = crypto.randomUUID().replaceAll("-", "");
  let id = "";
  await withCleanup(
    async () => {
      id = docker(...containerArgs(mode, name, secret));
      waitForServer(name);
      const url =
        mode === "bench"
          ? `postgres://postgres:${secret}@127.0.0.1:${publishedPort(name)}/postgres`
          : "";
      await run(name, url);
    },
    () => {
      // A timed-out client may have created a container without returning its ID.
      const owned =
        id || docker("ps", "-aq", "--no-trunc", "--filter", `label=${label}`);
      if (owned) docker("rm", "-fv", owned);
    },
  );
}
