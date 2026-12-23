// Scope: safely bind a Unix domain socket path. An existing socket with a live
// listener (including a zero-capacity reservation) is refused; only a stale
// socket whose connect probe reports ECONNREFUSED is unlinked. One lock beside
// the socket covers the probe, the unlink and the bind, so no start can unlink
// the socket another start has just bound.
import { Database, SQLiteError } from "bun:sqlite";
import { chmodSync, lstatSync, rmSync } from "node:fs";
import { connect } from "node:net";

const PROBE_TIMEOUT_MS = 2_000;

class UnixSocketError extends Error {
  override name = "UnixSocketError";
}

type ProbeResult = "live" | "stale" | "missing" | "unverified";

function probeUnixSocket(socketPath: string): Promise<ProbeResult> {
  return new Promise((resolve) => {
    let settled = false;
    const client = connect({ path: socketPath });
    const finish = (result: ProbeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => finish("unverified"), PROBE_TIMEOUT_MS);
    client.once("connect", () => finish("live"));
    client.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNREFUSED") finish("stale");
      else if (error.code === "ENOENT") finish("missing");
      else finish("unverified");
    });
  });
}

/** SQLITE_BUSY: another connection, here or in another process, holds the lock. */
const lockHeld = (error: unknown) =>
  error instanceof SQLiteError && (error.errno & 0xff) === 5;

/** Take the lock that every start on this path needs, or refuse at once. The
 * system releases it with the process that holds it. The file stays: a start
 * that removed it could leave two starts holding locks on different files. */
function lockUnixSocket(socketPath: string): Database {
  const lockPath = `${socketPath}.lock`;
  const lock = new Database(lockPath);
  try {
    lock.run("PRAGMA busy_timeout = 0");
    lock.run("BEGIN EXCLUSIVE");
    chmodSync(lockPath, 0o600);
    return lock;
  } catch (error) {
    lock.close();
    if (!lockHeld(error)) throw error;
    throw new UnixSocketError(`${socketPath} is being bound by another start`);
  }
}

/** Verify an existing path is not a live listener before unlinking a stale socket. */
async function prepareUnixSocket(socketPath: string): Promise<void> {
  const left = lstatSync(socketPath, { throwIfNoEntry: false });
  if (left === undefined) return;
  if (!left.isSocket())
    throw new UnixSocketError(`${socketPath} is not a socket`);
  const state = await probeUnixSocket(socketPath);
  if (state === "missing") return;
  if (state === "live")
    throw new UnixSocketError(`${socketPath} is already in use`);
  if (state !== "stale")
    throw new UnixSocketError(`${socketPath} could not be verified as stale`);
  const again = lstatSync(socketPath, { throwIfNoEntry: false });
  if (again === undefined) return;
  if (!again.isSocket() || again.dev !== left.dev || again.ino !== left.ino)
    throw new UnixSocketError(`${socketPath} changed while checking`);
  rmSync(socketPath, { force: true });
}

/** Replace a stale socket and bind the path as one step among all starts.
 * `listen` resolves once the new listener accepts connections. */
export async function bindUnixSocket(
  socketPath: string,
  listen: () => Promise<void>,
): Promise<void> {
  using _lock = lockUnixSocket(socketPath);
  await prepareUnixSocket(socketPath);
  await listen();
}
