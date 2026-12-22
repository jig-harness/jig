// Scope: the one way from an isolated OpenCode agent to its provider and any
// operator-listed hosts. OpenCode sends model requests to the local gateway
// with a placeholder key; the harness outside injects the real API key from
// the key file and forwards them to the provider's base URL alone, without
// following redirects. CONNECT tunnels admit only the base URL's host and
// operator-listed extra hosts, with no key injected, and refuse every other host;
// an admitted tunnel passes on only the requests addressed to its own host
// (held-hosts.ts).
import { dirname } from "node:path";
import type { Duplex } from "node:stream";
import { parseHttpDateMs } from "../../../plugin/shared/time.ts";
import {
  boundedBodyReader,
  type HttpHeaders,
  type HttpRequest,
  type HttpResponse,
  openUnixHttpServer,
  sendUpstreamHttp,
} from "./codex-gateway.ts";
import { resetAt, resetText } from "./codex-sign-in.ts";
import { gatewayCertificate, holdHosts } from "./held-hosts.ts";
import { authorityOf, type ModelHost, tunnelConnect } from "./model-gateway.ts";
import {
  limitReached,
  ok,
  type Outcome,
  type Refusal,
  refuse,
} from "./refusal.ts";
import { type Fields, fields, parseJson } from "./shape.ts";
import { now } from "./time.ts";

const REFUSAL_BYTES = 64 * 1024;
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
const ALLOWED_METHODS = new Set(["GET", "POST"]);
const AUTH_ERROR_TYPES = new Set(["AuthError", "EntitlementError"]);
const ENCODED_TRAVERSAL_RE = /%(?:2[ef]|5c)/i;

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

function resetsAt(headers: HttpHeaders, error: Fields): number | undefined {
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
  { statusCode, headers }: HttpRequest,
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

/** Validates `rawUrl` as a clean relative path staying strictly beneath `baseUrl`'s prefix. */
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
    ENCODED_TRAVERSAL_RE.test(pathname) ||
    pathname.split("/").some((part) => part === "." || part === "..")
  )
    return undefined;
  const prefix = baseUrl.pathname.replace(/\/+$/, "");
  const built = new URL(`${baseUrl.origin}${prefix}${pathname}${search}`);
  const staysUnderPrefix =
    prefix === "" ||
    built.pathname === prefix ||
    built.pathname.startsWith(`${prefix}/`);
  return built.origin === baseUrl.origin && staysUnderPrefix
    ? built
    : undefined;
}

/** Copies safe client headers and injects the real key into whichever auth header the client used. */
function forwardedHeaders(incoming: HttpHeaders, key: string): HttpHeaders {
  const out: HttpHeaders = {};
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

function forwardRequest(
  client: HttpRequest,
  body: Buffer,
  reply: HttpResponse,
  target: URL,
  key: string,
  heard: (refusal: Refusal | undefined) => void,
): void {
  const method = client.method ?? "POST";
  const headers = forwardedHeaders(client.headers, key);
  if (method === "POST") headers["content-length"] = String(body.byteLength);
  sendUpstreamHttp(
    target,
    method,
    headers,
    method === "POST" ? body : undefined,
    reply,
    (answer) => {
      if ((answer.statusCode ?? 0) >= 400) {
        let said = "";
        answer.on("data", (chunk: Buffer) => {
          if (said.length < REFUSAL_BYTES) said += chunk.toString("utf8");
        });
        answer.once("end", () => heard(refusalOf(answer, said)));
      } else heard(undefined);
    },
  );
}

/** Listens on the Unix socket `path` for OpenCode's model requests and CONNECT tunnels. */
export async function openOpencodeGateway(
  path: string,
  baseUrl: URL,
  key: string,
  allowedHosts: readonly ModelHost[],
  trust?: string,
): Promise<Outcome<OpencodeGateway>> {
  const tls = gatewayCertificate(
    dirname(path),
    allowedHosts.map(({ host }) => host),
  );
  if (!tls.ok) return tls;
  const held = await holdHosts(path, allowedHosts, tls.value, {
    trust,
  });
  if (!held.ok) return held;
  let last: Refusal | undefined;
  let asked = 0;
  let heard = 0;
  const noteFor = (turn: number) => (refusal: Refusal | undefined) => {
    if (turn < heard) return;
    heard = turn;
    last = refusal;
  };
  const bodyOf = boundedBodyReader();
  const tunnels = new Set<Duplex>();

  const answer = async (
    client: HttpRequest,
    reply: HttpResponse,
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

  const closeServer = await openUnixHttpServer(
    path,
    (client, reply) => void answer(client, reply),
    (request, socket, head) => {
      socket.on("error", () => socket.destroy());
      const matched =
        held.value.hosts[
          allowedHosts.findIndex((entry) => request.url === authorityOf(entry))
        ];
      if (matched === undefined) {
        socket.end(`HTTP/1.1 403 Forbidden${HEAD_END}`);
        return;
      }
      tunnelConnect(matched, socket, head, tunnels);
    },
    { maxHeaderSize: HEAD_BYTES },
  );
  if (!closeServer.ok) {
    held.value.close();
    return closeServer;
  }
  return ok({
    refusal: () => last,
    close: () => {
      closeServer.value();
      held.value.close();
      for (const socket of tunnels) socket.destroy();
    },
  });
}
