// Scope: the one way from an isolated Codex to its model. Codex asks an
// address without any sign-in; the harness outside takes exactly one kind of
// request, the one that has the model answer, and adds the sign-in to it.
// What that request may ask the service to do is codex-request.ts's.
// The agent so finds no sign-in to read, and cannot use the account for
// anything else it opens, such as the connectors a ChatGPT account may hold
// for a forge. The harness passes on what is said without keeping it, and
// remembers only whether the account was refused.
import { once } from "node:events";
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  request as plain,
  type ServerResponse,
} from "node:http";
import {
  createServer as createEncrypted,
  request as encrypted,
} from "node:https";
import type { Duplex } from "node:stream";
import type { Environment } from "./agent-env.ts";
import { swallow } from "../../../plugin/shared/errors.ts";
import { passable } from "./codex-request.ts";
import { type CodexAccess, resetAt, resetText } from "./codex-sign-in.ts";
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
import { lineReader, openAiUsed, type PassedAnswer } from "./usage-meters.ts";

/** Where Codex with a ChatGPT account asks its model. The sign-in goes nowhere else. */
const CHATGPT = "https://chatgpt.com/backend-api/codex";
/** A stand-in for it on this machine, for the suites. */
const CODEX_URL = "JIG_CODEX_URL";
/** The one request that is passed on. */
const ANSWERS = "/responses";
/** How long the service may take to begin its answer. */
const BEGIN_MS = 120_000;
const MOST_CLIENTS = 64;
/** The most of a refusal's body that is read to find the reason. */
const REFUSAL_BYTES = 64 * 1024;
/** The most that is held of all requests being read: long conversations with their pictures. */
const HELD_BYTES = 64 * 1024 * 1024;
/** How long a request may take to arrive, which comes from this machine. */
const ARRIVE_MS = 30_000;

/** The headers Codex describes its request with. Any other is the harness's to say, or nobody's. */
const PASSED_ON =
  /^(?:accept|content-type|originator|session-id|thread-id|user-agent|x-client-request-id|x-(?:openai-internal-)?codex-[a-z-]+)$/;
/** What the service sets for the person's own browser or connection. */
const NOT_PASSED_BACK = ["connection", "keep-alive", "set-cookie"];

const only = (
  headers: IncomingHttpHeaders,
  isKept: (name: string) => boolean,
): IncomingHttpHeaders =>
  Object.fromEntries(Object.entries(headers).filter(([name]) => isKept(name)));

/** The address of the model, or of its stand-in on this machine. */
export function codexUrlOf(env: Environment): Outcome<URL> {
  const written = env[CODEX_URL];
  if (!written) return ok(new URL(`${CHATGPT}${ANSWERS}`));
  return /^http:\/\/127\.0\.0\.1:\d{1,5}\/[a-z]*$/.test(written)
    ? ok(new URL(`${written}${ANSWERS}`))
    : refuse(
        "dependency-unavailable",
        `${CODEX_URL} may only name an address on this machine`,
      );
}

const numberOf = (value: unknown): number | undefined =>
  typeof value === "number" ? value : undefined;

/** When the limit that `headers` and `error` speak of starts again. */
function resetsAt(
  headers: IncomingHttpHeaders,
  error: Fields,
): number | undefined {
  const after = headers["retry-after"] ?? "";
  const left =
    numberOf(error.resets_in_seconds) ??
    (/^\d+$/.test(after) ? Number(after) : undefined);
  return (
    resetAt(numberOf(error.resets_at)) ??
    resetAt(left === undefined ? undefined : now() / 1_000 + left)
  );
}

const reachedWhileRunning = (resetsAtMs: number | undefined): Refusal =>
  limitReached(
    "budget-exhausted",
    `the Codex account's usage limit was reached while the agent ran; ${resetText(resetsAtMs)}`,
    resetsAtMs,
  );

/** The limit an answer's headers say is used up: what is asked after it would be paid with bought credits. */
function usedUp(headers: IncomingHttpHeaders): Refusal | undefined {
  const spent = ["primary", "secondary"].filter(
    (name) => Number(headers[`x-codex-${name}-used-percent`]) >= 100,
  );
  const resets = spent.flatMap(
    (name) => resetAt(Number(headers[`x-codex-${name}-reset-at`])) ?? [],
  );
  return spent.length === 0
    ? undefined
    : reachedWhileRunning(
        resets.length === 0 ? undefined : Math.max(...resets),
      );
}

/** A used up limit, as the service itself tells Codex of one. */
const limitBody = ({ reason, limit }: Refusal): string =>
  JSON.stringify({
    error: {
      type: "usage_limit_reached",
      message: reason,
      ...(limit?.resetsAtMs === undefined
        ? {}
        : { resets_at: Math.floor(limit.resetsAtMs / 1_000) }),
    },
  });

/** What the service's refusal of the account or its model means for the order, or undefined for any other answer. */
function refusalOf(
  { statusCode, headers }: IncomingMessage,
  body: string,
): Refusal | undefined {
  if (statusCode === 401)
    return refuse(
      "unauthorized",
      "the model's service refused the Codex sign-in while the agent ran",
    );
  const read = parseJson(body, fields, "refusal");
  const held = fields(read.ok ? read.value.error : undefined, "error");
  const error = held.ok ? held.value : {};
  if (statusCode === 429) return reachedWhileRunning(resetsAt(headers, error));
  return error.code === "model_not_found"
    ? refuse(
        "dependency-unavailable",
        "the model's service does not offer the order's model to the Codex account",
      )
    : undefined;
}

export type HttpHeaders = IncomingHttpHeaders;
export type HttpRequest = IncomingMessage;
export type HttpResponse = ServerResponse;

export interface CodexGateway {
  /** Why the model's service turned the agent away when it was last asked, or undefined. */
  refusal(): Refusal | undefined;
  close(): void;
}

/** Reads whole request bodies as buffers within one shared bound; undefined when too long, slow or broken. */
export function boundedBodyReader(): (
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

/** Sends one upstream HTTP/HTTPS request without following redirects and pipes its response to `reply`. */
export function sendUpstreamHttp(
  target: URL,
  method: string,
  headers: IncomingHttpHeaders,
  body: Buffer | string | undefined,
  reply: ServerResponse,
  onResponse?: (answer: IncomingMessage) => void,
): void {
  const ask = (target.protocol === "https:" ? encrypted : plain)(target, {
    method,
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
    // A model may think for long before it says more.
    ask.setTimeout(0);
    answer.once("error", giveUp);
    reply.writeHead(
      answer.statusCode ?? 502,
      only(answer.headers, (name) => !NOT_PASSED_BACK.includes(name)),
    );
    onResponse?.(answer);
    answer.pipe(reply);
  });
  if (body !== undefined) ask.end(body);
  else ask.end();
}

/** Opens a local Unix-socket HTTP server, or HTTPS when a certificate is given, with bounded connections and custom CONNECT handling. */
export async function openUnixHttpServer(
  path: string,
  onRequest: (client: IncomingMessage, reply: ServerResponse) => void,
  onConnect: (request: IncomingMessage, socket: Duplex, head: Buffer) => void,
  options?: {
    readonly maxHeaderSize?: number;
    readonly tls?: { readonly key: string; readonly cert: string };
  },
): Promise<Outcome<() => void>> {
  const { tls, ...limits } = options ?? {};
  const server =
    tls === undefined
      ? createServer(limits, onRequest)
      : createEncrypted({ ...limits, ...tls }, onRequest);
  server.on("connect", onConnect);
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
  return ok(() => {
    server.close();
    server.closeAllConnections();
  });
}

/** How an answer's event stream says that it ended. */
const ENDS = /^response\.(?:completed|incomplete|failed)$/;

/** Hears what one answer used from its last event, and once for each answer. */
function hearUsage(
  answer: IncomingMessage,
  conversation: string | undefined,
  onAnswer: (answer: PassedAnswer) => void,
): void {
  let isHeard = false;
  const tell = (said: PassedAnswer): void => {
    if (isHeard) return;
    isHeard = true;
    onAnswer({ ...said, conversation });
  };
  const read = lineReader(
    (line) => {
      if (!line.startsWith("data:") || !line.includes('"response.'))
        return false;
      const event = parseJson(line.slice(5), fields, "event");
      if (!event.ok || !ENDS.test(String(event.value.type))) return false;
      const response = fields(event.value.response, "response");
      if (!response.ok) return false;
      const usage = fields(response.value.usage, "usage");
      const { model } = response.value;
      tell({
        used: openAiUsed(
          usage.ok ? usage.value : undefined,
          typeof model === "string" && model !== "" ? model : "unknown",
        ),
      });
      return true;
    },
    () => undefined,
  );
  answer.on("data", (chunk: Buffer) => read(chunk));
  answer.once("close", () => tell({}));
}

/** Passes one request on with the sign-in, and its answer back as it comes. */
function pass(
  client: IncomingMessage,
  body: string,
  reply: ServerResponse,
  to: URL,
  access: CodexAccess,
  heard: (refusal: Refusal | undefined, isUsedUp?: boolean) => void,
  onAnswer?: (answer: PassedAnswer) => void,
): void {
  const { "thread-id": thread } = client.headers;
  const headers: IncomingHttpHeaders = {
    ...only(client.headers, (name) => PASSED_ON.test(name)),
    authorization: `Bearer ${access.token}`,
    "chatgpt-account-id": access.account,
  };
  sendUpstreamHttp(to, "POST", headers, body, reply, (answer) => {
    if (answer.statusCode === 200) {
      heard(usedUp(answer.headers), true);
      if (onAnswer !== undefined)
        hearUsage(
          answer,
          typeof thread === "string" ? thread : undefined,
          onAnswer,
        );
    } else {
      let said = "";
      answer.setEncoding("utf8").on("data", (chunk: string) => {
        if (said.length < REFUSAL_BYTES) said += chunk;
      });
      answer.once("end", () => heard(refusalOf(answer, said)));
    }
  });
}

/** Listens on the socket file at `path` for the agent's requests to its model. */
export async function openCodexGateway(
  path: string,
  to: URL,
  access: CodexAccess,
  onDenied?: (target: string) => void,
  onAnswer?: (answer: PassedAnswer) => void,
): Promise<Outcome<CodexGateway>> {
  let last: Refusal | undefined;
  /** The limit that is used up. From then on the harness answers as the service does without credits. */
  let limit: Refusal | undefined;
  let asked = 0;
  let heard = 0;
  // Answers may come out of order: the request that was asked last counts.
  const noteFor =
    (turn: number) =>
    (refusal: Refusal | undefined, isUsedUp = false) => {
      if (isUsedUp) limit ??= refusal;
      if (turn < heard) return;
      heard = turn;
      last = refusal;
    };
  const bodyOf = boundedBodyReader();
  const answer = async (
    client: IncomingMessage,
    reply: ServerResponse,
  ): Promise<void> => {
    if (client.method !== "POST" || client.url !== ANSWERS) {
      onDenied?.(`${client.method ?? "REQ"} ${client.url ?? "/"}`);
      reply.writeHead(403).end();
      return;
    }
    const rawBody = await bodyOf(client);
    const body = passable(rawBody?.toString("utf8") ?? "");
    if (body === undefined)
      reply.writeHead(403).end("jig passes no such request on to the model");
    else if (limit !== undefined)
      reply
        .writeHead(429, { "content-type": "application/json" })
        .end(limitBody(limit));
    else {
      asked += 1;
      pass(client, body, reply, to, access, noteFor(asked), onAnswer);
    }
  };
  const close = await openUnixHttpServer(
    path,
    (client, reply) => void answer(client, reply),
    (request, socket) => {
      onDenied?.(request.url || "unknown");
      socket.on("error", () => socket.destroy());
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    },
  );
  return close.ok
    ? ok({ refusal: () => limit ?? last, close: close.value })
    : close;
}
