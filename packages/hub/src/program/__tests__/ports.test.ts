import { createServer } from "node:net";
import { expect, test } from "bun:test";
import { reserveListeners } from "../ports.ts";

const loopback = (port: number) => ({ hostname: "127.0.0.1", port });

async function freePort() {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as { port: number };
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

test("listeners are held together until the start releases them", async () => {
  const port = await freePort();
  const other = await freePort();
  {
    await using held = await reserveListeners({
      host: loopback(port),
      feed: loopback(0),
    });
    expect(held.servers.host?.address()).toMatchObject({ port });
    // Another start on the same port is refused while the first holds it.
    await expect(
      reserveListeners({ host: loopback(port) }),
    ).rejects.toMatchObject({ code: "listener-bind-failed" });
  }
  // Releasing frees the port again.
  await using again = await reserveListeners({ host: loopback(port) });
  expect(again.servers.host).toBeDefined();
  // Two listeners on one address are refused, and nothing stays held.
  await expect(
    reserveListeners({ host: loopback(other), feed: loopback(other) }),
  ).rejects.toMatchObject({ code: "listener-bind-failed" });
  await using free = await reserveListeners({ host: loopback(other) });
  expect(free.servers.host).toBeDefined();
});
