// Scope: the one way out of the isolation that installs dependencies. It has
// no network but a loopback interface; a small program inside passes each
// connection on over a socket file, and this host connects it to a package
// registry it knows or refuses it. What is asked for is the repository's
// choice, so nothing inside may reach this host's own services or network.
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { connect, createServer, isIPv6, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HEAD_END = "\r\n\r\n";
const HEAD_BYTES = 8 * 1024;
const IDLE_MS = 30_000;
const MAX_REFUSED = 8;
const CONNECT_LINE = /^CONNECT ([^\s]+) HTTP\/1\.1$/;
const HOST_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const IPV6_LITERAL = /^[0-9A-Fa-f:.]{2,45}$/;
const PORT_NUMBER = /^[1-9]\d{0,4}$/;
export const MALFORMED_REQUEST = "a malformed request";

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

function isWellFormedHost(host: string): boolean {
  if (host.startsWith("[") && host.endsWith("]")) {
    const inner = host.slice(1, -1);
    return IPV6_LITERAL.test(inner) && isIPv6(inner);
  }
  return (
    host.length >= 1 &&
    host.length <= 253 &&
    host.split(".").every((label) => HOST_LABEL.test(label))
  );
}

/** Extract `host:port` from a well-formed `CONNECT host:port HTTP/1.1` line,
 * or return the fixed malformed-request marker without any request text. */
function refusedTarget(line: string): string {
  const matched = CONNECT_LINE.exec(line);
  if (!matched) return MALFORMED_REQUEST;
  const authority = matched[1] ?? "";
  const colon = authority.lastIndexOf(":");
  if (colon <= 0) return MALFORMED_REQUEST;
  const host = authority.slice(0, colon);
  const port = authority.slice(colon + 1);
  if (!PORT_NUMBER.test(port) || Number(port) > 65_535)
    return MALFORMED_REQUEST;
  return isWellFormedHost(host) ? `${host}:${port}` : MALFORMED_REQUEST;
}

/** Read what a client asks for, and connect it only to one of `registries`. */
function admit(
  client: Socket,
  registries: readonly string[],
  recordRefusal: (entry: string) => void,
) {
  let held = Buffer.alloc(0);
  const read = (chunk: Buffer) => {
    held = Buffer.concat([held, chunk]);
    const end = held.indexOf(HEAD_END);
    if (end < 0 && held.length <= HEAD_BYTES) return;
    client.off("data", read);
    client.pause();
    const head = end >= 0 ? held.toString("latin1", 0, end) : "";
    const [line = ""] = head.split("\r\n");
    const target = registries.find(
      (each) => line === `CONNECT ${each} HTTP/1.1`,
    );
    if (target && end >= 0)
      connectTo(target, client, held.subarray(end + HEAD_END.length));
    else {
      recordRefusal(end >= 0 ? refusedTarget(line) : MALFORMED_REQUEST);
      client.end(`HTTP/1.1 403 Forbidden${HEAD_END}`);
    }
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
  const denied = new Set<string>();
  const recordRefusal = (entry: string) => {
    if (denied.size < MAX_REFUSED) denied.add(entry);
  };
  const server = createServer((client) => {
    clients.add(client);
    client.once("close", () => clients.delete(client));
    admit(client, registries, recordRefusal);
  });
  server.listen(path);
  await once(server, "listening");
  return {
    path,
    /** What was refused since the last call, which starts the count anew. */
    takeRefused(): readonly string[] {
      const taken = [...denied];
      denied.clear();
      return taken;
    },
    [Symbol.dispose]() {
      server.close();
      for (const client of clients) client.destroy();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
