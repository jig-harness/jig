// Scope: safely prepare a Unix domain socket path before binding. An existing
// socket with a live listener (including a zero-capacity reservation) is
// refused; only a stale socket whose connect probe reports ECONNREFUSED is
// unlinked.
import { lstatSync, rmSync } from "node:fs";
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

/** Verify an existing path is not a live listener before unlinking a stale socket. */
export async function prepareUnixSocket(socketPath: string): Promise<void> {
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
