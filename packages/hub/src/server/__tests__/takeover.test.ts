import { expect, test } from "bun:test";
import { createServer } from "node:http";
import { connect, createServer as createNet } from "node:net";
import { takeOver } from "../takeover.ts";

test("a taken-over socket still ends a connection that is slow to send its headers", async () => {
  const http = createServer(
    {
      headersTimeout: 300,
      requestTimeout: 600,
      connectionsCheckingInterval: 50,
    },
    (_request, response) => response.end("ok"),
  );
  const reservation = createNet();
  reservation.maxConnections = 0;
  await new Promise<void>((resolve) =>
    reservation.listen(0, "127.0.0.1", resolve),
  );
  takeOver(http, reservation);
  const { port } = reservation.address() as { port: number };
  const client = connect(port, "127.0.0.1");
  await new Promise((resolve) => client.once("connect", resolve));
  client.on("data", () => undefined);
  client.write("GET / HTTP/1.1\r\nHost: hub.test\r\n");
  const closed = Promise.withResolvers<void>();
  client.once("close", () => closed.resolve());
  const outcome = await Promise.race([
    closed.promise.then(() => "closed"),
    Bun.sleep(5000).then(() => "open"),
  ]);
  client.destroy();
  http.close();
  await new Promise((resolve) => reservation.close(resolve));
  expect(outcome).toBe("closed");
}, 15000);
