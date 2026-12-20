import { once } from "node:events";
import { createServer } from "node:http";
import type { HubAddress } from "../server/types.ts";
import { Refusal } from "./failure.ts";

/** Hold every listener address until the Hub is about to bind it. An address
 * in use refuses the start here, before it can take the fence of the Hub that
 * serves there, and no second start can take an address during recovery. */
export async function holdPorts(
  listeners: Readonly<Record<string, HubAddress>>,
) {
  await using held = new AsyncDisposableStack();
  for (const [listener, { hostname, port }] of Object.entries(listeners)) {
    const server = createServer();
    try {
      server.listen({ host: hostname, port });
      await once(server, "listening");
    } catch (cause) {
      throw new Refusal(
        "listener-bind-failed",
        cause,
        `Could not bind the ${listener} listener`,
      );
    }
    held.defer(async () => {
      server.close();
      await once(server, "close");
    });
  }
  return held.move();
}
