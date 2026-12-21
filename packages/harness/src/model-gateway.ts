// Scope: the one way out of an isolated agent's network. The agent runs in a
// network namespace of its own with nothing but a loopback interface; a
// program inside passes each connection on over a socket file, and the
// harness outside admits it for one of the model's own hosts or refuses it.
// An admitted connection reaches the harness's own server for that host,
// which passes on only the requests addressed to it (held-hosts.ts).
import { once } from "node:events";
import { connect, createServer, type Server, type Socket } from "node:net";
import { dirname } from "node:path";
import type { Duplex } from "node:stream";
import type { Environment } from "./agent-env.ts";
import { gatewayCertificate, type HeldTls, holdHosts } from "./held-hosts.ts";
import { errorName, ok, type Outcome, refuse } from "./refusal.ts";

export interface ModelHost {
  readonly host: string;
  readonly port: number;
  /** The harness's own socket file that stands for this host, when it is not connected to itself. */
  readonly socket?: string | undefined;
  /** How long one connection to it may last, for a host that is asked one short question. */
  readonly mostMs?: number | undefined;
}

const ANTHROPIC = "https://api.anthropic.com";
/** The longest request head that is read, and how long it and the connection to the model may take. */
const HEAD_BYTES = 8 * 1024;
const HEAD_MS = 10_000;
const CONNECT_MS = 30_000;
/** How many connections an agent has at once; a further one is closed. */
const MOST_CLIENTS = 64;
const HEAD_END = "\r\n\r\n";
/** Where the agent reaches its model inside: the loopback interface there is the isolation's own, so the port is free. */
export const MODEL_PORT = 8377;

const answer = (status: string): string => `HTTP/1.1 ${status}${HEAD_END}`;

/**
 * Where Claude Code sends its requests: the operator's own base address, or
 * the provider's. Only `https`, so that the harness checks who answers. What
 * an agent may say there, once a request names that host, is for the service
 * at that address to decide.
 */
export function modelHostOf(env: Environment): Outcome<ModelHost> {
  const written = env.ANTHROPIC_BASE_URL || ANTHROPIC;
  const url = URL.canParse(written) ? new URL(written) : undefined;
  return url?.protocol === "https:"
    ? ok({ host: url.hostname, port: Number(url.port || "443") })
    : refuse(
        "dependency-unavailable",
        "ANTHROPIC_BASE_URL is not an https address",
      );
}

/** The `host:port` authority a CONNECT request names, with brackets around an IPv6 literal. */
export const authorityOf = ({ host, port }: ModelHost): string =>
  `${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}:${port}`;

/** Passes bytes both ways until either side ends, and then ends both. */
function join(a: Duplex, b: Duplex): void {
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

/** Connects `client` to `model` for a CONNECT tunnel, tracking both ends when `tracked` is given. */
export function tunnelConnect(
  model: ModelHost,
  client: Duplex,
  rest: Buffer,
  tracked?: Set<Duplex>,
): void {
  const upstream =
    model.socket === undefined
      ? connect(model.port, model.host.replace(/^\[|\]$/g, ""))
      : connect(model.socket);
  if (tracked !== undefined) {
    tracked.add(client);
    tracked.add(upstream);
    client.once("close", () => tracked.delete(client));
    upstream.once("close", () => tracked.delete(upstream));
  }
  const giveUp = (): void => {
    client.destroy();
  };
  client.once("close", () => upstream.destroy());
  if (model.mostMs !== undefined) {
    const late = setTimeout(() => {
      client.destroy();
      upstream.destroy();
    }, model.mostMs);
    client.once("close", () => clearTimeout(late));
  }
  upstream.setTimeout(CONNECT_MS, giveUp);
  upstream.once("close", giveUp);
  upstream.once("error", giveUp);
  upstream.once("connect", () => {
    upstream.setTimeout(0);
    // From here on, what the model said last still reaches the client.
    upstream.off("close", giveUp);
    client.write(answer("200 Connection Established"));
    if (rest.length > 0) upstream.write(rest);
    join(client, upstream);
  });
}

/** Reads the request's head, then connects it to one of the model's hosts or refuses it. */
function admit(
  client: Socket,
  models: readonly ModelHost[],
  heldAt: readonly ModelHost[],
  onDenied?: (target: string) => void,
): void {
  let held = Buffer.alloc(0);
  const read = (chunk: Buffer): void => {
    held = Buffer.concat([held, chunk]);
    const end = held.indexOf(HEAD_END);
    if (end < 0 && held.length <= HEAD_BYTES) return;
    client.off("data", read);
    client.pause();
    client.setTimeout(0);
    const [line = ""] = held
      .toString("latin1", 0, Math.max(end, 0))
      .split("\r\n");
    const matched = /^CONNECT\s+([^\s]+)\s+HTTP\/1\.[01]$/.exec(line);
    const target = matched?.[1];
    const at =
      target === undefined
        ? -1
        : models.findIndex((entry) => target === authorityOf(entry));
    const model = heldAt[at];
    if (model !== undefined && end >= 0 && end <= HEAD_BYTES)
      tunnelConnect(model, client, held.subarray(end + HEAD_END.length));
    else {
      onDenied?.(target ?? (line.slice(0, 120) || "unknown"));
      client.end(answer("403 Forbidden"));
    }
  };
  client.setTimeout(HEAD_MS, () => client.destroy());
  client.on("error", () => client.destroy());
  client.on("data", read);
}

/** Closes `server` and every connection it took. */
function closing(server: Server): () => void {
  const clients = new Set<Socket>();
  server.on("connection", (client: Socket) => {
    clients.add(client);
    client.once("close", () => clients.delete(client));
  });
  return () => {
    server.close();
    for (const client of clients) client.destroy();
  };
}

export interface GatewayOptions {
  /** What the gateway answers with for the hosts it holds. */
  readonly tls: HeldTls;
  /** Told of each address or request it refuses. */
  readonly onDenied?: ((target: string) => void) | undefined;
  /** The certificates trusted on the way on instead of the system's, for the suites. */
  readonly trust?: string | undefined;
}

/** Listens on the socket file at `path`; the function it gives ends every connection. */
export async function openGateway(
  path: string,
  models: readonly ModelHost[],
  { tls, onDenied, trust }: GatewayOptions,
): Promise<Outcome<() => void>> {
  const held = await holdHosts(path, models, tls, { trust, onDenied });
  if (!held.ok) return held;
  const server = createServer((client) =>
    admit(client, models, held.value.hosts, onDenied),
  );
  server.maxConnections = MOST_CLIENTS;
  const close = closing(server);
  server.listen(path);
  try {
    await once(server, "listening");
  } catch (error) {
    held.value.close();
    return refuse(
      "dependency-unavailable",
      `the way to the model could not be opened (${errorName(error)})`,
    );
  }
  return ok(() => {
    close();
    held.value.close();
  });
}

/** `openGateway` with a certificate for `models`, written beside `path` where the client finds it. */
export async function openHeldGateway(
  path: string,
  models: readonly ModelHost[],
  onDenied?: (target: string) => void,
  trust?: string,
): Promise<Outcome<() => void>> {
  const tls = gatewayCertificate(
    dirname(path),
    models.map(({ host }) => host),
  );
  return tls.ok
    ? openGateway(path, models, { tls: tls.value, onDenied, trust })
    : tls;
}

/** Opens a UNIX trap socket at `path` that records and immediately closes any connection. */
export async function openTrapSocket(
  path: string,
  onTouch: () => void,
): Promise<Outcome<() => void>> {
  const server = createServer((socket) => {
    onTouch();
    socket.destroy();
  });
  server.listen(path);
  try {
    await once(server, "listening");
  } catch (error) {
    return refuse(
      "dependency-unavailable",
      `cannot open trap socket (${errorName(error)})`,
    );
  }
  return ok(() => server.close());
}

/** Inside the isolation: passes connections to the loopback `port` on to the socket file until it is ended. */
export async function forwardTo(
  path: string,
  port: number,
): Promise<{ readonly proxy: string; end(): void }> {
  const server = createServer((client) => join(client, connect(path)));
  const end = closing(server);
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return { proxy: `http://127.0.0.1:${port}`, end };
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
    let heard = "";
    socket.on("data", (chunk: Buffer) => {
      heard += chunk.toString("latin1");
      if (heard.includes(HEAD_END)) settle(heard.split(" ")[1]);
      else if (heard.length > HEAD_BYTES) settle(undefined);
    });
    socket.write(`CONNECT ${target} HTTP/1.1${HEAD_END}`);
  });
}

/** Test the TCP route from inside the isolated network namespace. */
export function reachSocket(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port, timeout: 1_500 });
    const finish = (connected: boolean) => {
      socket.destroy();
      resolve(connected);
    };
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}
