// Scope: holds each request of an isolated agent to the host its connection
// was admitted for. A provider may serve many services behind one shared
// front, which routes each request by the name inside the encryption, so a
// tunnel to an allowed host could ask that front for another service. The
// harness therefore ends the encryption itself, with a certificate for the
// allowed names that only this run's client trusts, checks that the TLS name
// and each request's `Host` or `:authority` are the admitted host's, and asks
// the real host anew, checking the host's own certificate.
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import {
  createSecureServer,
  type Http2SecureServer,
  type Http2ServerRequest,
  type Http2ServerResponse,
} from "node:http2";
import { Agent, request as encrypted } from "node:https";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import type { TLSSocket } from "node:tls";
import type { ModelHost } from "./model-gateway.ts";
import { errorName, ok, type Outcome, refuse } from "./refusal.ts";
import { now } from "./time.ts";

/** A key and the certificate the gateway answers with for the names it holds. */
export interface HeldTls {
  readonly key: string;
  readonly cert: string;
}

/** The certificate's place in the attempt's scratch directory. */
const CERTIFICATE_FILE = "gateway.pem";
const DAY_MS = 86_400_000;

/** One DER element: its tag, its length and what it holds. */
function der(tag: number, ...parts: readonly Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  // The shortest form of a length is the only one a strict reader takes.
  const length =
    body.length < 0x80
      ? [body.length]
      : body.length < 0x100
        ? [0x81, body.length]
        : [0x82, body.length >> 8, body.length & 0xff];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
}
const SEQUENCE = 0x30;
const hex = (text: string): Buffer => Buffer.from(text, "hex");
const ECDSA_WITH_SHA256 = der(SEQUENCE, hex("06082a8648ce3d040302"));
const COMMON_NAME = hex("0603550403");
const SUBJECT_ALT_NAME = hex("0603551d11");

/** `atMs` as a certificate writes it, `YYMMDDHHMMSSZ`. */
const utcTime = (atMs: number): Buffer =>
  der(
    0x17,
    Buffer.from(
      `${new Date(atMs).toISOString().slice(2, 19).replace(/\D/g, "")}Z`,
    ),
  );

/** Whether `name` is an address: four dotted numbers, or anything with a colon (IPv6). */
const isIPv4 = (name: string): boolean =>
  /^\d{1,3}(?:\.\d{1,3}){3}$/.test(name);
const isIPv6 = (name: string): boolean => name.includes(":");
const isIP = (name: string): boolean => isIPv4(name) || isIPv6(name);

/** The bytes of an IPv6 address, `::` expanded. */
function ipv6Bytes(address: string): Buffer {
  const [head = "", tail] = address.split("::");
  const groups = (part: string): string[] =>
    part === "" ? [] : part.split(":");
  const before = groups(head);
  const after = tail === undefined ? [] : groups(tail);
  const zeros = Array.from(
    { length: 8 - before.length - after.length },
    () => "0",
  );
  return Buffer.from(
    [...before, ...zeros, ...after].flatMap((group) => {
      const value = Number.parseInt(group, 16);
      return [value >> 8, value & 0xff];
    }),
  );
}

/** One subject alternative name: an address for an address, else a DNS name. */
function altName(name: string): Buffer {
  const bare = name.replace(/^\[|\]$/g, "");
  if (isIPv4(bare)) return der(0x87, Buffer.from(bare.split(".").map(Number)));
  if (isIPv6(bare)) return der(0x87, ipv6Bytes(bare));
  return der(0x82, Buffer.from(bare));
}

/**
 * A key and a certificate for `names` alone. It signs itself and vouches for
 * no other name, so a client that trusts it is told nothing about any other
 * host.
 */
export function certificateFor(names: readonly string[]): HeldTls {
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const name = der(
    SEQUENCE,
    der(
      0x31,
      der(SEQUENCE, COMMON_NAME, der(0x0c, Buffer.from("jig isolation"))),
    ),
  );
  const alt = der(SEQUENCE, ...[...new Set(names)].map(altName));
  const signed = der(
    SEQUENCE,
    der(0xa0, hex("020102")),
    der(0x02, Buffer.from([1]), randomBytes(15)),
    ECDSA_WITH_SHA256,
    name,
    der(SEQUENCE, utcTime(now() - DAY_MS), utcTime(now() + 7 * DAY_MS)),
    name,
    pair.publicKey.export({ type: "spki", format: "der" }),
    der(0xa3, der(SEQUENCE, der(SEQUENCE, SUBJECT_ALT_NAME, der(0x04, alt)))),
  );
  const signature = sign("sha256", signed, pair.privateKey);
  const whole = der(
    SEQUENCE,
    signed,
    ECDSA_WITH_SHA256,
    der(0x03, Buffer.from([0]), signature),
  );
  const lines = whole.toString("base64").replace(/.{64}(?=.)/g, "$&\n");
  return {
    key: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    cert: `-----BEGIN CERTIFICATE-----\n${lines}\n-----END CERTIFICATE-----\n`,
  };
}

/** Where the certificate the client is to trust is in `scratch`. */
export const certificateIn = (scratch: string): string =>
  join(scratch, CERTIFICATE_FILE);

/** A certificate for `names`, written where the run's client finds it in `scratch`. */
export function gatewayCertificate(
  scratch: string,
  names: readonly string[],
): Outcome<HeldTls> {
  const made = certificateFor(names);
  try {
    writeFileSync(certificateIn(scratch), made.cert, { flag: "wx" });
  } catch (error) {
    return refuse(
      "dependency-unavailable",
      `the way to the model could not be opened (${errorName(error)})`,
    );
  }
  return ok(made);
}

/** How long the host may stay silent before its answer: as long as the clients wait for one that is not streamed. */
const BEGIN_MS = 600_000;
const MOST_CLIENTS = 64;
/** What speaks of one connection alone, or names a host or address other than the one asked. */
const NOT_PASSED_ON = new Set([
  "connection",
  "forwarded",
  "host",
  "http2-settings",
  "keep-alive",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-host",
  "x-original-url",
  "x-rewrite-url",
]);
const NOT_PASSED_BACK = new Set([
  "connection",
  "http2-settings",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "upgrade",
]);

const kept = (
  headers: IncomingHttpHeaders,
  dropped: ReadonlySet<string>,
): IncomingHttpHeaders =>
  Object.fromEntries(
    Object.entries(headers).filter(
      ([name]) => !name.startsWith(":") && !dropped.has(name),
    ),
  );

/** `host:port` as a request names it, the port left out where it is the default. */
const authorityNamed = ({ host, port }: ModelHost): string => {
  const bare = host.replace(/^\[|\]$/g, "");
  const written = isIPv6(bare) ? `[${bare}]` : bare;
  return port === 443 ? written : `${written}:${port}`;
};

/** Whether `named`, a request's `Host` or `:authority`, is `model`'s. */
function namesHost(named: string | undefined, model: ModelHost): boolean {
  if (named === undefined) return false;
  const said = named.toLowerCase();
  const own = authorityNamed(model).toLowerCase();
  return said === own || (model.port === 443 && said === `${own}:443`);
}

/** Whether the TLS name a client gave is `model`'s; an address is given none. */
function namedInTls(socket: TLSSocket | undefined, model: ModelHost): boolean {
  const bare = model.host.replace(/^\[|\]$/g, "");
  const given = socket?.servername;
  return !isIP(bare)
    ? typeof given === "string" && given.toLowerCase() === bare.toLowerCase()
    : given === undefined || given === false || given === "" || given === bare;
}

/** What a request asks of whom: its own words, read the way both HTTP versions write them. */
interface Asked {
  readonly method: string;
  readonly path: string;
  readonly authority: string | undefined;
  /** How many `Host` headers it wrote; a second one may be read by a front instead. */
  readonly hosts: number;
  readonly tls: TLSSocket | undefined;
}

function askedOf(request: IncomingMessage | Http2ServerRequest): Asked {
  const h2 = request.httpVersionMajor === 2;
  const raw = request.rawHeaders;
  let hosts = 0;
  for (let at = 0; at < raw.length; at += 2)
    if (raw[at]?.toLowerCase() === "host") hosts += 1;
  const tls = (
    h2
      ? (request as Http2ServerRequest).stream?.session?.socket
      : request.socket
  ) as TLSSocket | undefined;
  const authority = h2
    ? (request.headers[":authority"] as string | undefined)
    : request.headers.host;
  return {
    method: request.method ?? "",
    path: request.url ?? "",
    authority,
    // HTTP/2 names the host in `:authority`; a `host` beside it is a second name.
    hosts: h2 ? hosts + (authority === undefined ? 0 : 1) : hosts,
    tls,
  };
}

/** `named` as `host:port`, the way a refused connection is named. */
const withPort = (named: string, { port }: ModelHost): string =>
  /:\d{1,5}$/.test(named) ? named : `${named}:${port}`;

/** Why a request may not leave for `model`, or undefined when it may: the host it named instead. */
function misdirected(asked: Asked, model: ModelHost): string | undefined {
  if (!namedInTls(asked.tls, model))
    return withPort(asked.tls?.servername || "unnamed", model);
  if (asked.hosts !== 1 || !namesHost(asked.authority, model))
    return withPort(asked.authority ?? "unnamed", model);
  if (asked.method === "CONNECT" || !asked.path.startsWith("/"))
    return asked.path.slice(0, 120) || "unnamed";
  return undefined;
}

const REFUSED =
  "jig passes a request on only to the host its connection was opened for";

/** Where a request is passed on: the admitted host itself, under its own name. */
function upstreamOf(
  model: ModelHost,
  asked: Asked,
  headers: IncomingHttpHeaders,
  agent: Agent,
  trust: string | undefined,
) {
  const bare = model.host.replace(/^\[|\]$/g, "");
  return encrypted({
    host: bare,
    port: model.port,
    ...(!isIP(bare) ? { servername: bare } : {}),
    method: asked.method,
    path: asked.path,
    headers: { ...headers, host: authorityNamed(model) },
    agent,
    ...(trust === undefined ? {} : { ca: trust }),
  });
}

/** A response head for a raw socket, as HTTP/1.1 writes it. */
function rawHead(
  status: number,
  message: string,
  raw: readonly string[],
  dropped: ReadonlySet<string>,
  extra = "",
): string {
  let lines = `HTTP/1.1 ${status} ${message}\r\n`;
  for (let at = 0; at + 1 < raw.length; at += 2)
    if (!dropped.has(raw[at]?.toLowerCase() ?? ""))
      lines += `${raw[at]}: ${raw[at + 1]}\r\n`;
  return `${lines}${extra}\r\n`;
}

/**
 * How a request's body is marked off on the way on. Node and Bun write the
 * body of a GET, HEAD, DELETE, OPTIONS or TRACE without a length as it is,
 * and a host would read it as a further request, unchecked and naming
 * whatever host it likes. The two servers hold a length the client gives.
 */
function framing(
  request: IncomingMessage | Http2ServerRequest,
): IncomingHttpHeaders | undefined {
  if (request.headers["content-length"] !== undefined) return {};
  const none =
    request.httpVersionMajor === 2
      ? (request as Http2ServerRequest).stream.endAfterHeaders
      : request.headers["transfer-encoding"] === undefined;
  return none ? undefined : { "transfer-encoding": "chunked" };
}

/** Passes `asked` on to `model` and its answer back on `reply`. */
function passOn(
  model: ModelHost,
  request: IncomingMessage | Http2ServerRequest,
  reply: Http2ServerResponse,
  agent: Agent,
  trust: string | undefined,
): void {
  const asked = askedOf(request);
  const framed = framing(request);
  const ask = upstreamOf(
    model,
    asked,
    { ...kept(request.headers, NOT_PASSED_ON), ...framed },
    agent,
    trust,
  );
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
    reply.writeHead(
      answer.statusCode ?? 502,
      kept(answer.headers, NOT_PASSED_BACK),
    );
    answer.once("end", () => {
      if (Object.keys(answer.trailers).length > 0)
        reply.addTrailers(answer.trailers);
    });
    answer.pipe(reply);
  });
  if (framed === undefined) {
    request.resume();
    ask.end();
  } else request.pipe(ask);
}

/** Passes an HTTP/1.1 upgrade on to `model`; what follows a switch is the host's. */
function upgradeOn(
  model: ModelHost,
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  agent: Agent,
  trust: string | undefined,
): void {
  const asked = askedOf(request);
  const headers = {
    // No body goes along, so none is announced: the host would take the next
    // request on this connection for it.
    ...kept(request.headers, new Set([...NOT_PASSED_ON, "content-length"])),
    connection: "upgrade",
    upgrade: request.headers.upgrade ?? "",
  };
  const ask = upstreamOf(model, asked, headers, agent, trust);
  socket.on("error", () => ask.destroy());
  socket.once("close", () => ask.destroy());
  ask.setTimeout(BEGIN_MS, () => socket.destroy());
  ask.once("error", () => socket.destroy());
  ask.once("upgrade", (answer, upstream: Duplex, rest: Buffer) => {
    ask.setTimeout(0);
    socket.write(
      rawHead(
        answer.statusCode ?? 101,
        answer.statusMessage ?? "Switching Protocols",
        answer.rawHeaders,
        new Set(),
      ),
    );
    if (rest.length > 0) socket.write(rest);
    if (head.length > 0) upstream.write(head);
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
    upstream.once("close", () => socket.end());
    socket.once("close", () => upstream.destroy());
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  // Refused: the connection ends with the answer, so no request follows on it
  // that the gateway would not read.
  ask.once("response", (answer) => {
    ask.setTimeout(0);
    socket.write(
      rawHead(
        answer.statusCode ?? 502,
        answer.statusMessage ?? "",
        answer.rawHeaders,
        new Set([...NOT_PASSED_BACK, "content-length"]),
        "connection: close\r\n",
      ),
    );
    answer.pipe(socket);
  });
  ask.end();
}

/** One server that answers for `model` and passes on only what is addressed to it. */
function holdOne(
  model: ModelHost,
  tls: HeldTls,
  trust: string | undefined,
  onDenied: ((target: string) => void) | undefined,
): { readonly server: Http2SecureServer; close(): void } {
  const agent = new Agent({ keepAlive: true, maxSockets: MOST_CLIENTS });
  const server = createSecureServer(
    {
      ...tls,
      allowHTTP1: true,
      maxSessionMemory: 64,
      settings: { enableConnectProtocol: false },
      maxHeaderListPairs: 256,
      // A name other than the admitted host's ends the handshake.
      SNICallback: (name, done) => {
        if (namedInTls({ servername: name } as TLSSocket, model)) {
          done(null, undefined);
          return;
        }
        onDenied?.(withPort(name, model));
        done(new Error("misdirected"), undefined);
      },
    },
    (request, reply) => {
      const refused = misdirected(askedOf(request), model);
      if (refused === undefined) {
        passOn(model, request, reply, agent, trust);
        return;
      }
      onDenied?.(refused);
      request.resume();
      reply.writeHead(403, { "content-type": "text/plain" }).end(REFUSED);
    },
  );
  server.maxConnections = MOST_CLIENTS;
  server.on(
    "upgrade",
    (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      // After a switch the gateway reads no more of the connection, so only
      // WebSocket, whose frames a front cannot send to another host, is passed
      // on; after HTTP/2 (h2c) or another protocol a request could name one.
      const to = request.headers.upgrade?.trim().toLowerCase();
      const refused =
        to === "websocket"
          ? misdirected(askedOf(request), model)
          : `upgrade:${(to ?? "").slice(0, 40)}`;
      if (refused === undefined) {
        upgradeOn(model, request, socket, head, agent, trust);
        return;
      }
      onDenied?.(refused);
      socket.on("error", () => socket.destroy());
      socket.end(
        `HTTP/1.1 403 Forbidden\r\nconnection: close\r\ncontent-length: ${REFUSED.length}\r\n\r\n${REFUSED}`,
      );
    },
  );
  // A tunnel inside, by HTTP/1.1 or as an HTTP/2 stream, is never passed on.
  server.on(
    "connect",
    (request: IncomingMessage, inner: Duplex | Http2ServerResponse) => {
      onDenied?.(withPort(request.url || "CONNECT", model));
      if ("writeHead" in inner) {
        inner.writeHead(403).end();
        return;
      }
      inner.on("error", () => inner.destroy());
      inner.end("HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n");
    },
  );
  server.on("tlsClientError", (_error, socket) => socket.destroy());
  server.on("sessionError", () => undefined);
  const clients = new Set<Duplex>();
  server.on("connection", (client: Duplex) => {
    clients.add(client);
    client.once("close", () => clients.delete(client));
  });
  return {
    server,
    close: () => {
      server.close();
      agent.destroy();
      for (const client of clients) client.destroy();
    },
  };
}

/**
 * Opens, beside the gateway's socket file `gateway`, a socket file for each
 * host of `hosts` that has none of its own, where the harness answers for
 * that host and passes on only the requests addressed to it. The hosts it
 * gives back name those socket files.
 */
export async function holdHosts(
  gateway: string,
  hosts: readonly ModelHost[],
  tls: HeldTls,
  {
    trust,
    onDenied,
  }: {
    readonly trust?: string | undefined;
    readonly onDenied?: ((target: string) => void) | undefined;
  } = {},
): Promise<Outcome<{ readonly hosts: readonly ModelHost[]; close(): void }>> {
  const ends: (() => void)[] = [];
  const close = (): void => {
    for (const end of ends.splice(0)) end();
  };
  const held: ModelHost[] = [];
  for (const [at, model] of hosts.entries()) {
    if (model.socket !== undefined) {
      held.push(model);
      continue;
    }
    const socket = `${gateway}.${at}`;
    const one = holdOne(model, tls, trust, onDenied);
    ends.push(one.close);
    one.server.listen(socket);
    try {
      await once(one.server, "listening");
    } catch (error) {
      close();
      return refuse(
        "dependency-unavailable",
        `the way to the model could not be opened (${errorName(error)})`,
      );
    }
    held.push({ ...model, socket });
  }
  return ok({ hosts: held, close });
}
