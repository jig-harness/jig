import type { Server } from "node:net";
import { expect, test } from "bun:test";
import { reserveListeners } from "../ports.ts";

const loopback = (port: number) => ({ hostname: "127.0.0.1", port });

/**
 * Binds again the port `use` held and released. A released port is anyone's, so
 * the scenario starts over on a new one when another process took it; a release
 * that freed nothing fails every attempt.
 */
async function freesItsPort(use: () => Promise<number>) {
  for (let attempt = 1; ; attempt++) {
    const port = await use();
    try {
      await using again = await reserveListeners({ host: loopback(port) });
      expect(again.servers.host).toBeDefined();
      return;
    } catch (error) {
      const { code } = error as { code?: string };
      if (code !== "listener-bind-failed" || attempt === 5) throw error;
    }
  }
}

/** Holds listeners on ports the system picks, and answers the host's. */
async function holding<T>(use: (port: number) => Promise<T>) {
  await using held = await reserveListeners({
    host: loopback(0),
    feed: loopback(0),
  });
  const { port } = (held.servers.host as Server).address() as { port: number };
  await use(port);
  return port;
}

test("listeners are held together until the start releases them", async () => {
  await freesItsPort(() =>
    // Another start on the same port is refused while the first holds it.
    holding((port) =>
      expect(reserveListeners({ host: loopback(port) })).rejects.toMatchObject({
        code: "listener-bind-failed",
      }),
    ),
  );
  // Two listeners on one address are refused, and nothing stays held.
  await freesItsPort(async () => {
    const port = await holding(async () => undefined);
    await expect(
      reserveListeners({ host: loopback(port), feed: loopback(port) }),
    ).rejects.toMatchObject({ code: "listener-bind-failed" });
    return port;
  });
});
