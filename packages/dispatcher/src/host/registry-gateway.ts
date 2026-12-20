// Scope: the one way out of the isolation that installs dependencies. It has
// no network but a loopback interface; a small program inside passes each
// connection on over a socket file, and this host connects it to a package
// registry it knows or refuses it. What is asked for is the repository's
// choice, so nothing inside may reach this host's own services or network.
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HEAD_END = "\r\n\r\n";
const HEAD_BYTES = 8 * 1024;
const IDLE_MS = 30_000;

/** Run inside: `<socket file> <directory> <program> <argument>...`. It starts
 * the program with a proxy that leads to the socket file, and ends with it. */
export const RELAY = `
const { spawn } = require("node:child_process");
const { connect, createServer } = require("node:net");
const [way, cwd, program, ...args] = process.argv.slice(1);
const server = createServer((client) => {
  const out = connect(way);
  client.on("error", () => out.destroy());
  out.on("error", () => client.destroy());
  client.pipe(out).pipe(client);
});
server.listen(0, "127.0.0.1", () => {
  const proxy = "http://127.0.0.1:" + server.address().port;
  const env = { ...process.env, HTTPS_PROXY: proxy, HTTP_PROXY: proxy };
  const child = spawn(program, args, { cwd, env, stdio: "inherit" });
  child.on("error", (error) => {
    console.error(error.message);
    process.exit(1);
  });
  child.on("exit", (code) => process.exit(code ?? 1));
});
`;

function connectTo(target: string, client: Socket, rest: Buffer) {
  const { hostname, port } = new URL(`tcp://${target}`);
  const registry = connect(Number(port), hostname);
  registry.setTimeout(IDLE_MS, () => registry.destroy());
  registry.on("error", () => client.destroy());
  client.on("close", () => registry.destroy());
  registry.once("connect", () => {
    client.write(`HTTP/1.1 200 Connection Established${HEAD_END}`);
    registry.write(rest);
    client.pipe(registry).pipe(client);
  });
}

/** Read what a client asks for, and connect it only to one of `registries`. */
function admit(client: Socket, registries: readonly string[]) {
  let held = Buffer.alloc(0);
  const read = (chunk: Buffer) => {
    held = Buffer.concat([held, chunk]);
    const end = held.indexOf(HEAD_END);
    if (end < 0 && held.length <= HEAD_BYTES) return;
    client.off("data", read);
    client.pause();
    const [line] = held.toString("latin1").split("\r\n");
    const target = registries.find(
      (each) => line === `CONNECT ${each} HTTP/1.1`,
    );
    if (target && end >= 0)
      connectTo(target, client, held.subarray(end + HEAD_END.length));
    else client.end(`HTTP/1.1 403 Forbidden${HEAD_END}`);
  };
  client.setTimeout(IDLE_MS, () => client.destroy());
  client.on("error", () => client.destroy());
  client.on("data", read);
}

/** Listen on a socket file of its own until this is disposed. Each registry is
 * `host:port`, and whoever asks speaks TLS with it. */
export async function openRegistryGateway(registries: readonly string[]) {
  // A path below the attempt could be longer than a socket's may be.
  const directory = mkdtempSync(join(tmpdir(), "jig-registry-"));
  const path = join(directory, "way");
  const clients = new Set<Socket>();
  const server = createServer((client) => {
    clients.add(client);
    client.once("close", () => clients.delete(client));
    admit(client, registries);
  });
  server.listen(path);
  await once(server, "listening");
  return {
    path,
    [Symbol.dispose]() {
      server.close();
      for (const client of clients) client.destroy();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
