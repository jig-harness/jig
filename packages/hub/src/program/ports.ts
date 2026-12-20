import { createServer } from "node:net";
import type { HubAddress } from "../server/types.ts";
import { Refusal } from "./failure.ts";

/** Binds and releases each configured port. Starting moves the recovery
 * fence, which stops a running hub, so a start that cannot listen must refuse
 * before it. Port 0 always binds. */
export async function requireBindable(
  listeners: Readonly<Record<string, HubAddress>>,
) {
  for (const [name, { hostname, port }] of Object.entries(listeners)) {
    if (port === 0) continue;
    const probe = createServer();
    try {
      await new Promise<void>((resolve, reject) => {
        probe.once("error", reject);
        probe.listen({ host: hostname, port }, resolve);
      });
    } catch (cause) {
      throw new Refusal(
        "listener-bind-failed",
        cause,
        `Could not bind the ${name} listener`,
      );
    } finally {
      await new Promise<void>((resolve) => probe.close(() => resolve()));
    }
  }
}
