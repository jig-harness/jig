// Scope: the one way from an isolated OpenCode agent to its provider and any
// operator-listed hosts. OpenCode sends model requests to the local gateway
// with a placeholder key; the harness outside injects the real API key from
// the key file and forwards them to the provider's base URL alone, without
// following redirects. CONNECT tunnels admit only the base URL's host and
// operator-listed extra hosts, with no key injected, and refuse every other host.
import { once } from "node:events";
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  request as plain,
  type ServerResponse,
} from "node:http";
import { request as encrypted } from "node:https";
import { connect } from "node:net";
import type { Duplex } from "node:stream";
import { swallow } from "../../../plugin/shared/errors.ts";
import { parseHttpDateMs } from "../../../plugin/shared/time.ts";
import { resetAt, resetText } from "./codex-sign-in.ts";
import type { ModelHost } from "./model-gateway.ts";
import {
  errorName,
  limitReached,
  ok,
  type Outcome,
  type Refusal,
  refuse,
} from "./refusal.ts";
import { type Fields, fields, parseJson } from "./shape.ts";
import { now } from "./time.ts";

const BEGIN_MS = 120_000;
const CONNECT_MS = 30_000;
const MOST_CLIENTS = 64;
const REFUSAL_BYTES = 64 * 1024;
const HELD_BYTES = 64 * 1024 * 1024;
const ARRIVE_MS = 30_000;
const HEAD_BYTES = 8 * 1024;
const HEAD_END = "\r\n\r\n";

const HOP_BY_HOP = new Set([
  "authorization",
  "connection",
  "cookie",
  "host",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "x-api-key",
  "x-goog-api-key",
]);
const NOT_PASSED_BACK = new Set(["connection", "keep-alive", "set-cookie"]);
const ALLOWED_METHODS = new Set(["GET", "POST"]);
const AUTH_ERROR_TYPES = new Set(["AuthError", "EntitlementError"]);

export interface OpencodeGateway {
  /** Why the provider turned the agent away on the latest request, or undefined. */
  refusal(): Refusal | undefined;
  close(): void;
}

const numberOf = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

function retryAfterSeconds(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
  const parsed = parseHttpDateMs(trimmed);
  return parsed !== null && Number.isFinite(parsed)
    ? Math.max(0, (parsed - now()) / 1_000)
    : undefined;
}

function resetsAt(
  headers: IncomingHttpHeaders,
  error: Fields,
): number | undefined {
  const retryMs = numberOf(error.retryAfterMs);
  const left =
    numberOf(error.resets_in_seconds) ??
    (retryMs === undefined ? undefined : retryMs / 1_000) ??
    retryAfterSeconds(headers["retry-after"]);
  return (
    resetAt(numberOf(error.resets_at)) ??
    resetAt(left === undefined ? undefined : now() / 1_000 + left)
  );
}

function refusalOf(
  { statusCode, headers }: IncomingMessage,
  body: string,
): Refusal | undefined {
  const parsed = parseJson(body, fields, "refusal");
  const held = fields(parsed.ok ? parsed.value.error : undefined, "error");
  const error = held.ok ? held.value : {};
  const errorType = typeof error.type === "string" ? error.type : "";
  if (
    statusCode === 401 ||
    (statusCode === 403 && AUTH_ERROR_TYPES.has(errorType))
  )
    return refuse(
      "unauthorized",
      "the model's service refused the opencode sign-in while the agent ran",
    );
  if (statusCode === 402)
    return limitReached(
      "budget-exhausted",
      "the opencode account's balance or entitlement was refused while the agent ran; it named no time at which it resets",
      undefined,
    );
  if (statusCode === 429) {
    const until = resetsAt(headers, error);
    return limitReached(
      "budget-exhausted",
      `the opencode account's usage limit was reached while the agent ran; ${resetText(until)}`,
      until,
    );
  }
  return undefined;
}

/** Validates `rawUrl` as a clean relative path under `baseUrl` (no traversal, no control chars). */
function upstreamUrlFor(
  baseUrl: URL,
  rawUrl: string | undefined,
): URL | undefined {
  if (!rawUrl?.startsWith("/") || /\p{Cc}|\\/u.test(rawUrl)) return undefined;
  const qIndex = rawUrl.indexOf("?");
  const pathname = qIndex < 0 ? rawUrl : rawUrl.slice(0, qIndex);
  const search = qIndex < 0 ? "" : rawUrl.slice(qIndex);
  if (
    pathname.startsWith("//") ||
    pathname.includes("//") ||
    pathname.split("/").some((part) => part === "." || part === "..")
  )
    return undefined;
  const prefix = baseUrl.pathname.replace(/\/+$/, "");
  return new URL(`${baseUrl.origin}${prefix}${pathname}${search}`);
}

/** Copies safe client headers and injects the real key into whichever auth header the client used. */
function forwardedHeaders(
  incoming: IncomingHttpHeaders,
  key: string,
): IncomingHttpHeaders {
  const out: IncomingHttpHeaders = {};
  for (const [name, value] of Object.entries(incoming)) {
    if (value !== undefined && !HOP_BY_HOP.has(name.toLowerCase()))
      out[name] = value;
  }
  let injected = false;
  if (incoming["x-api-key"] !== undefined) {
    out["x-api-key"] = key;
    injected = true;
  }
  if (incoming["x-goog-api-key"] !== undefined) {
    out["x-goog-api-key"] = key;
    injected = true;
  }
  if (incoming.authorization !== undefined || !injected)
    out.authorization = `Bearer ${key}`;
  return out;
}

function responseHeaders(incoming: IncomingHttpHeaders): IncomingHttpHeaders {
  return Object.fromEntries(
    Object.entries(incoming).filter(
      ([name]) => !NOT_PASSED_BACK.has(name.toLowerCase()),
    ),
  );
}

function bodyReader(): (
  client: IncomingMessage,
) => Promise<Buffer | undefined> {
  let held = 0;
  return async (client) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const late = setTimeout(() => client.destroy(), ARRIVE_MS);
    try {
      for await (const chunk of client as AsyncIterable<Buffer>) {
        size += chunk.length;
        held += chunk.length;
        if (held > HELD_BYTES) return undefined;
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    } catch (error) {
      swallow(error, "a request that breaks off is not passed on");
      return undefined;
    } finally {
      clearTimeout(late);
      held -= size;
    }
  };
}

function forwardRequest(
  client: IncomingMessage,
  body: Buffer,
  reply: ServerResponse,
  target: URL,
  key: string,
  heard: (refusal: Refusal | undefined) => void,
): void {
  const headers = forwardedHeaders(client.headers, key);
  if (client.method === "POST")
    headers["content-length"] = String(body.byteLength);
  const ask = (target.protocol === "https:" ? encrypted : plain)(target, {
    method: client.method,
    headers,
  });
  const giveUp = (): void => {
    ask.destroy();
    if (reply.headersSent) reply.destroy();
    else reply.writeHead(502).end();
  };
  ask.setTimeout(BEGIN_MS, giveUp);
  ask.once("error", giveUp);
  reply.once("close", () => ask.destroy());
  ask.once("response", (answer) => {
    ask.setTimeout(0);
    answer.once("error", giveUp);
    reply.writeHead(answer.statusCode ?? 502, responseHeaders(answer.headers));
    if ((answer.statusCode ?? 0) >= 400) {
      let said = "";
      answer.on("data", (chunk: Buffer) => {
        if (said.length < REFUSAL_BYTES) said += chunk.toString("utf8");
      });
      answer.once("end", () => heard(refusalOf(answer, said)));
    } else heard(undefined);
    answer.pipe(reply);
  });
  if (client.method === "POST") ask.end(body);
  else ask.end();
}

function joinSockets(a: Duplex, b: Duplex): void {
  for (const [from, to] of [
    [a, b],
    [b, a],
  ] as const) {
    from.on("error", () => to.destroy());
    from.on("close", () => to.end());
    from.pipe(to);
  }
}

function tunnelTo(
  target: ModelHost,
  client: Duplex,
  head: Buffer,
  tracked: Set<Duplex>,
): void {
  const upstream = connect(target.port, target.host);
  tracked.add(client);
  tracked.add(upstream);
  client.once("close", () => {
    tracked.delete(client);
    upstream.destroy();
  });
  upstream.once("close", () => tracked.delete(upstream));
  const giveUp = (): void => {
    client.destroy();
  };
  upstream.setTimeout(CONNECT_MS, giveUp);
  upstream.once("close", giveUp);
  upstream.once("error", giveUp);
  upstream.once("connect", () => {
    upstream.setTimeout(0);
    upstream.off("close", giveUp);
    client.write(`HTTP/1.1 200 Connection Established${HEAD_END}`);
    if (head.length > 0) upstream.write(head);
    joinSockets(client, upstream);
  });
}

/** Listens on the Unix socket `path` for OpenCode's model requests and CONNECT tunnels. */
export async function openOpencodeGateway(
  path: string,
  baseUrl: URL,
  key: string,
  allowedHosts: readonly ModelHost[],
): Promise<Outcome<OpencodeGateway>> {
  let last: Refusal | undefined;
  let asked = 0;
  let heard = 0;
  const noteFor = (turn: number) => (refusal: Refusal | undefined) => {
    if (turn < heard) return;
    heard = turn;
    last = refusal;
  };
  const bodyOf = bodyReader();
  const tunnels = new Set<Duplex>();

  const answer = async (
    client: IncomingMessage,
    reply: ServerResponse,
  ): Promise<void> => {
    const target =
      client.method && ALLOWED_METHODS.has(client.method)
        ? upstreamUrlFor(baseUrl, client.url)
        : undefined;
    if (target === undefined) {
      reply.writeHead(403).end();
      return;
    }
    const body =
      client.method === "POST" ? await bodyOf(client) : Buffer.alloc(0);
    if (body === undefined) {
      reply.writeHead(413).end();
      return;
    }
    asked += 1;
    forwardRequest(client, body, reply, target, key, noteFor(asked));
  };

  const server = createServer(
    { maxHeaderSize: HEAD_BYTES },
    (client, reply) => {
      void answer(client, reply);
    },
  );
  server.on("connect", (request, socket, head) => {
    socket.on("error", () => socket.destroy());
    const matched = allowedHosts.find(
      ({ host, port }) => request.url === `${host}:${port}`,
    );
    if (matched === undefined) {
      socket.end(`HTTP/1.1 403 Forbidden${HEAD_END}`);
      return;
    }
    tunnelTo(matched, socket, head, tunnels);
  });
  server.maxConnections = MOST_CLIENTS;
  server.listen(path);
  try {
    await once(server, "listening");
  } catch (error) {
    return refuse(
      "dependency-unavailable",
      `the way to the model could not be opened (${errorName(error)})`,
    );
  }
  return ok({
    refusal: () => last,
    close: () => {
      server.close();
      server.closeAllConnections();
      for (const socket of tunnels) socket.destroy();
    },
  });
}
