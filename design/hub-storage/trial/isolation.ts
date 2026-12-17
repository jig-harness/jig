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

export async function withCleanup(
  work: () => Promise<void>,
  cleanup: () => void | Promise<void>,
) {
  try {
    await work();
  } catch (failure) {
    try {
      await cleanup();
    } catch (cleanupFailure) {
      throw combined([failure, cleanupFailure]);
    }
    throw failure;
  }
  await cleanup();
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

export async function isolatedPostgres(
  mode: "trial" | "bench",
  run: (target: string) => Promise<void>,
) {
  const name = `jig-${mode}-${crypto.randomUUID()}`;
  const label = `jig.runner=${name}`;
  let id = "";
  await withCleanup(
    async () => {
      id = docker(
        "run",
        "--rm",
        "--pull=never",
        "-d",
        "--network=none",
        "--name",
        name,
        "--label",
        label,
        "-e",
        "POSTGRES_HOST_AUTH_METHOD=trust",
        "postgres:18-alpine",
        "-c",
        "listen_addresses=",
        ...(mode === "bench" ? ["-c", "statement_timeout=10000"] : []),
      );
      waitForServer(name);
      await run(name);
    },
    () => {
      // A timed-out client may have created a container without returning its ID.
      const owned =
        id || docker("ps", "-aq", "--no-trunc", "--filter", `label=${label}`);
      if (owned) docker("rm", "-fv", owned);
    },
  );
}
