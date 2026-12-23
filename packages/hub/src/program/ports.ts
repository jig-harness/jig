import { chmodSync } from "node:fs";
import { createServer, type Server } from "node:net";
import type { HubAddress, HubListener } from "../server/types.ts";
import { prepareUnixSocket } from "../server/unix-socket.ts";
import { Refusal } from "./failure.ts";

function closeServer(server: Server) {
  return new Promise<void>((resolve) => {
    try {
      server.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

/** Listening sockets held for the whole start. Starting moves the recovery
 * fence, which stops a running hub, so a start that cannot listen must refuse
 * before it, and no other process may take a port between the check and the
 * hub's own listeners. They refuse connections until the hub takes them over. */
export interface Reservations {
  readonly servers: Readonly<Partial<Record<HubListener, Server>>>;
  [Symbol.asyncDispose](): Promise<void>;
}

export async function reserveListeners(
  listeners: Readonly<Partial<Record<HubListener, HubAddress>>>,
  options?: { readonly chmod?: (path: string, mode: number) => void },
): Promise<Reservations> {
  const chmod = options?.chmod ?? chmodSync;
  const servers: Partial<Record<HubListener, Server>> = {};
  const release = async () => {
    await Promise.all(Object.values(servers).map(closeServer));
  };
  try {
    for (const [name, address] of Object.entries(listeners) as [
      HubListener,
      HubAddress,
    ][]) {
      const server = createServer();
      server.maxConnections = 0;
      servers[name] = server;
      try {
        if ("path" in address) await prepareUnixSocket(address.path);
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          if ("path" in address) {
            server.listen(address.path, () => {
              server.off("error", reject);
              resolve();
            });
          } else {
            server.listen(
              { host: address.hostname, port: address.port },
              () => {
                server.off("error", reject);
                resolve();
              },
            );
          }
        });
        if ("path" in address) chmod(address.path, 0o600);
      } catch (cause) {
        throw new Refusal(
          "listener-bind-failed",
          cause,
          `Could not bind the ${name} listener`,
        );
      }
    }
  } catch (error) {
    await release();
    throw error;
  }
  return { servers, [Symbol.asyncDispose]: release };
}
