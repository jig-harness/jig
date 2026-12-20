// The compiled harness enters the same namespace as a managed agent. The
// parent supplies its actual namespace so a probe must establish the boundary.
import { existsSync, readlinkSync } from "node:fs";
import { connect } from "node:net";

export const MERGE_ISOLATION_INSIDE = "merge-isolation-inside";

function reachable(address: URL): Promise<boolean> {
  const host = address.hostname.replace(/^\[|\]$/g, "");
  const port = Number(address.port || 443);
  return new Promise((resolve) => {
    const socket = connect({ host, port, timeout: 1_500 });
    const finish = (connected: boolean) => {
      socket.destroy();
      resolve(connected);
    };
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

export function mergeReachable(args: readonly string[]) {
  const [outside, origin, ...paths] = args;
  const address = origin && URL.parse(origin);
  if (
    !outside ||
    !address ||
    paths.length !== 3 ||
    readlinkSync("/proc/self/ns/net") === outside ||
    paths.some(existsSync)
  )
    return true;
  return reachable(address);
}
