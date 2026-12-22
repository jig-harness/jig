// Scope: the front under a name the owner owns. It serves HTTPS itself, and
// asks Tailscale who is at the other end of each connection.
import { createServer, type Server } from "node:https";
import { followCertificate, readCertificate } from "./certificate.ts";
import type { OwnNameConfig } from "./config.ts";
import { FrontError } from "./files.ts";
import { serveThrough } from "./front.ts";
import { deviceAt, personByConnection } from "./tailscale.ts";

type OwnNameOptions = Omit<OwnNameConfig, "listenAddress">;

/** Serves until it is closed. `renewalMs` is how often it looks for a renewed
 * certificate. */
export function createOwnNameFront(
  options: OwnNameOptions,
  renewalMs?: number,
): Server {
  const { hostname } = new URL(options.dashboardOrigin);
  const certificate = readCertificate(options, hostname);
  const server = createServer(
    certificate,
    serveThrough(options, {
      trusted: ["host"],
      opened: "host",
      person: personByConnection(options.tailscaleSocket),
      nobody:
        "Open this address from another device you signed in to your tailnet.",
    }),
  );
  followCertificate(server, options, hostname, certificate, renewalMs);
  return server;
}

/** Where to listen: the port people open, on this machine's address in the
 * private network. Tailscale knows no device at an address for everyone. */
export async function privateAddress(config: OwnNameConfig) {
  const { dashboardOrigin, listenAddress, tailscaleSocket } = config;
  const port = Number(new URL(dashboardOrigin).port || 443);
  if (!(await deviceAt(tailscaleSocket, listenAddress, port)))
    throw new FrontError(
      `Tailscale does not know ${listenAddress}: it must run, and listenAddress must be this machine's address in the tailnet`,
    );
  return { host: listenAddress, port };
}
