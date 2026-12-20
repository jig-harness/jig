// Scope: the one way out of an isolated agent's network. The agent runs in a
// network namespace of its own with nothing but a loopback interface; a
// program inside passes each connection on over a socket file, and the
// harness outside connects it to the model's own host and port or refuses it.
// The harness sees which host is asked for and never what is said to it.
import { once } from "node:events";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import type { Environment } from "./agent-env.ts";
import { errorName, ok, type Outcome, refuse } from "./refusal.ts";

export interface ModelHost {
  readonly host: string;
  readonly port: number;
}

const ANTHROPIC = "https://api.anthropic.com";
/** The longest request head that is read. */
const HEAD_BYTES = 8 * 1024;
const HEAD_END = "\r\n\r\n";

const answer = (status: string): string => `HTTP/1.1 ${status}${HEAD_END}`;

/** Where Claude Code sends its requests: the account's own base address, or the provider's. */
export function modelHostOf(env: Environment): Outcome<ModelHost> {
  const written = env.ANTHROPIC_BASE_URL || ANTHROPIC;
  if (!URL.canParse(written))
    return refuse("dependency-unavailable", "ANTHROPIC_BASE_URL is not a URL");
  const { hostname, port, protocol } = new URL(written);
  const usual = protocol === "http:" ? 80 : 443;
  return ok({ host: hostname, port: port === "" ? usual : Number(port) });
}

/** Passes bytes both ways until either side ends, and then ends both. */
function join(a: Socket, b: Socket): void {
  for (const [from, to] of [
    [a, b],
    [b, a],
  ] as const) {
    from.on("error", () => to.destroy());
    // What was read before the end is still on its way to the other side.
    from.on("close", () => to.end());
    from.pipe(to);
  }
}

/** Reads the request's head, then connects it to the model or refuses it. */
function admit(client: Socket, model: ModelHost): void {
  let held = Buffer.alloc(0);
  const read = (chunk: Buffer): void => {
    held = Buffer.concat([held, chunk]);
    const end = held.indexOf(HEAD_END);
    if (end < 0 && held.length <= HEAD_BYTES) return;
    client.off("data", read);
    client.pause();
    const asked = `CONNECT ${model.host}:${model.port} HTTP/1.1`;
    const [line] = held.toString("latin1", 0, Math.max(end, 0)).split("\r\n");
    if (line !== asked) {
      client.end(answer("403 Forbidden"));
      return;
    }
    const upstream = connect(model.port, model.host);
    upstream.once("connect", () => {
      client.write(answer("200 Connection Established"));
      upstream.write(held.subarray(end + HEAD_END.length));
      join(client, upstream);
    });
    upstream.once("error", () => client.destroy());
  };
  client.on("error", () => client.destroy());
  client.on("data", read);
}

/** Listens on the socket file at `path`; the function it gives ends every connection. */
export async function openGateway(
  path: string,
  model: ModelHost,
): Promise<Outcome<() => void>> {
  const clients = new Set<Socket>();
  const server = createServer((client) => {
    clients.add(client);
    client.once("close", () => clients.delete(client));
    admit(client, model);
  });
  server.listen(path);
  try {
    await once(server, "listening");
  } catch (error) {
    return refuse(
      "dependency-unavailable",
      `the way to the model could not be opened (${errorName(error)})`,
    );
  }
  return ok(() => {
    server.close();
    for (const client of clients) client.destroy();
  });
}

/** Inside the isolation: passes loopback connections on to the socket file, and gives the proxy's address. */
export async function forwardTo(path: string): Promise<string> {
  const server = createServer((client) => join(client, connect(path)));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  // The agent holds the process, not the way to its model.
  server.unref();
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** The status the gateway at `path` answers when it is asked for `target`, or undefined when it answers nothing. */
export function askGateway(
  path: string,
  target: string,
  withinMs: number,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    const socket = connect(path);
    const settle = (status: string | undefined): void => {
      socket.destroy();
      resolve(status);
    };
    socket.setTimeout(withinMs, () => settle(undefined));
    socket.once("error", () => settle(undefined));
    socket.once("close", () => settle(undefined));
    socket.once("data", (chunk: Buffer) =>
      settle(chunk.toString("latin1").split(" ")[1]),
    );
    socket.write(`CONNECT ${target} HTTP/1.1${HEAD_END}`);
  });
}
