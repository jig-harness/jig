import { chmodSync, lstatSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import type { HubAddress, HubListener } from "../server/types.ts";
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
): Promise<Reservations> {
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
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          if ("path" in address) {
            const left = lstatSync(address.path, { throwIfNoEntry: false });
            if (left !== undefined) {
              if (!left.isSocket()) {
                reject(new Error(`${address.path} is not a socket`));
                return;
              }
              rmSync(address.path, { force: true });
            }
            server.listen(address.path, () => {
              chmodSync(address.path, 0o600);
              resolve();
            });
          } else {
            server.listen(
              { host: address.hostname, port: address.port },
              resolve,
            );
          }
        });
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
