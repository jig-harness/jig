// Scope: observing model gateways used during candidate client checks. They
// enforce the exact same host allow-list as the live gateways while recording
// every disallowed host the candidate tries to contact (ignoring the single
// pre-launch forge probe `isolation-check.ts` makes per configured forge).
import { once } from "node:events";
import {
  createServer as createHttpServer,
  request as plainRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { request as encryptedRequest } from "node:https";
import { connect, createServer, type Server, type Socket } from "node:net";
import type { ModelHost } from "../model-gateway.ts";
import { errorName, ok, type Outcome, refuse } from "../refusal.ts";

const HEAD_BYTES = 8 * 1024;
const HEAD_MS = 10_000;
const CONNECT_MS = 30_000;
const HEAD_END = "\r\n\r\n";

const answer = (status: string): string => `HTTP/1.1 ${status}${HEAD_END}`;

export interface ObservingGateway {
  /** Called once `isolated-agent` has emitted `isolation verified:`. */
  markAgentStarted(): void;
  /** Disallowed `host:port` (or URL) targets the candidate tried to contact. */
  disallowedHosts(): readonly string[];
  close(): void;
}

function joinSockets(a: Socket, b: Socket): void {
  for (const [from, to] of [
    [a, b],
    [b, a],
  ] as const) {
    from.on("error", () => to.destroy());
    from.on("close", () => to.end());
    from.pipe(to);
  }
}

function connectUpstream(model: ModelHost, client: Socket, rest: Buffer): void {
  const upstream = connect(model.port, model.host);
  const giveUp = (): void => {
    client.destroy();
  };
  client.once("close", () => upstream.destroy());
  upstream.setTimeout(CONNECT_MS, giveUp);
  upstream.once("close", giveUp);
  upstream.once("error", giveUp);
  upstream.once("connect", () => {
    upstream.setTimeout(0);
    upstream.off("close", giveUp);
    client.write(answer("200 Connection Established"));
    upstream.write(rest);
    joinSockets(client, upstream);
  });
}

function makeProbeTracker(expectedForgeProbes: readonly string[]) {
  const remaining = new Map<string, number>();
  for (const forge of expectedForgeProbes)
    remaining.set(forge, (remaining.get(forge) ?? 0) + 1);
  let started = false;
  const disallowed: string[] = [];
  return {
    markStarted: () => {
      started = true;
    },
    recordDenied: (target: string) => {
      if (!started) {
        const left = remaining.get(target) ?? 0;
        if (left > 0) {
          remaining.set(target, left - 1);
          return;
        }
      }
      if (!disallowed.includes(target)) disallowed.push(target);
    },
    disallowed: (): readonly string[] => [...disallowed],
  };
}

/** Observing CONNECT gateway for Claude Code and Antigravity candidate checks. */
export async function openObservingConnectGateway(
  socketPath: string,
  allowed: readonly ModelHost[],
  expectedForgeProbes: readonly string[],
): Promise<Outcome<ObservingGateway>> {
  const tracker = makeProbeTracker(expectedForgeProbes);
  const clients = new Set<Socket>();
  const server: Server = createServer((client) => {
    clients.add(client);
    client.once("close", () => clients.delete(client));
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
      const model =
        target === undefined
          ? undefined
          : allowed.find(({ host, port }) => target === `${host}:${port}`);
      if (model !== undefined && end >= 0 && end <= HEAD_BYTES) {
        connectUpstream(model, client, held.subarray(end + HEAD_END.length));
        return;
      }
      tracker.recordDenied(target ?? (line.slice(0, 120) || "unknown"));
      client.end(answer("403 Forbidden"));
    };
    client.setTimeout(HEAD_MS, () => client.destroy());
    client.on("error", () => client.destroy());
    client.on("data", read);
  });
  server.maxConnections = 64;
  server.listen(socketPath);
  try {
    await once(server, "listening");
  } catch (error) {
    return refuse(
      "dependency-unavailable",
      `cannot open candidate check gateway (${errorName(error)})`,
    );
  }
  return ok({
    markAgentStarted: tracker.markStarted,
    disallowedHosts: tracker.disallowed,
    close: () => {
      server.close();
      for (const client of clients) client.destroy();
    },
  });
}

function forwardCodex(
  client: IncomingMessage,
  reply: ServerResponse,
  toUrl: URL,
  access?: { readonly token: string; readonly account: string },
): void {
  const reqFn = toUrl.protocol === "https:" ? encryptedRequest : plainRequest;
  const headers: Record<string, string> = {
    "content-type": String(
      client.headers["content-type"] ?? "application/json",
    ),
    ...(access === undefined
      ? {}
      : {
          authorization: `Bearer ${access.token}`,
          "chatgpt-account-id": access.account,
        }),
  };
  const upstream = reqFn(toUrl, { method: "POST", headers });
  const fail = (): void => {
    upstream.destroy();
    if (reply.headersSent) reply.destroy();
    else reply.writeHead(502).end();
  };
  upstream.setTimeout(30_000, fail);
  upstream.once("error", fail);
  reply.once("close", () => upstream.destroy());
  upstream.once("response", (res) => {
    upstream.setTimeout(0);
    reply.writeHead(res.statusCode ?? 502, res.headers);
    res.pipe(reply);
  });
  client.pipe(upstream);
}

/** Observing HTTP/CONNECT gateway for Codex candidate checks. */
export async function openObservingCodexGateway(
  socketPath: string,
  toUrl: URL,
  expectedForgeProbes: readonly string[],
  access?: { readonly token: string; readonly account: string },
): Promise<Outcome<ObservingGateway>> {
  const tracker = makeProbeTracker(expectedForgeProbes);
  const server = createHttpServer((client, reply) => {
    if (client.method === "POST" && client.url === "/responses") {
      forwardCodex(client, reply, toUrl, access);
      return;
    }
    tracker.recordDenied(`${client.method ?? "REQ"} ${client.url ?? "/"}`);
    reply.writeHead(403).end("jig refuses this request");
  });
  server.on("connect", (req, socket) => {
    tracker.recordDenied(req.url || "unknown");
    socket.on("error", () => socket.destroy());
    socket.end(answer("403 Forbidden"));
  });
  server.maxConnections = 64;
  server.listen(socketPath);
  try {
    await once(server, "listening");
  } catch (error) {
    return refuse(
      "dependency-unavailable",
      `cannot open Codex check gateway (${errorName(error)})`,
    );
  }
  return ok({
    markAgentStarted: tracker.markStarted,
    disallowedHosts: tracker.disallowed,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  });
}
