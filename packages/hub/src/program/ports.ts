import { once } from "node:events";
import { createServer } from "node:net";
import type { HubAddress } from "../server/types.ts";
import { Refusal } from "./failure.ts";

/** Bind every listener address and release it. An address in use refuses the
 * start here, before it can take the fence of the Hub that holds it. */
export async function requirePorts(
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
}
