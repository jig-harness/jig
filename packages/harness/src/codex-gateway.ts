// Scope: the one way from an isolated Codex to its model. Codex asks an
// address without any sign-in; the harness outside takes exactly one kind of
// request, the one that has the model answer, and adds the sign-in to it.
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
import { request as encrypted } from "node:https";
import type { Environment } from "./agent-env.ts";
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

/** Where Codex with a ChatGPT account asks its model. */
const CHATGPT = "https://chatgpt.com/backend-api/codex";
/** Another address for it, for an operator's own gateway. */
const CODEX_URL = "JIG_CODEX_URL";
/** The one request that is passed on. */
const ANSWERS = "/responses";
/** How long the service may take to begin its answer. */
const BEGIN_MS = 120_000;
const MOST_CLIENTS = 64;
/** The most of a refusal's body that is read to find the reason. */
const REFUSAL_BYTES = 64 * 1024;

/** The headers Codex describes its request with. Any other is the harness's to say, or nobody's. */
const PASSED_ON =
  /^(?:accept|content-(?:encoding|length|type)|originator|session-id|thread-id|user-agent|x-client-request-id|x-(?:openai-internal-)?codex-[a-z-]+)$/;
/** What the service sets for the person's own browser or connection. */
const NOT_PASSED_BACK = ["connection", "keep-alive", "set-cookie"];

const only = (
  headers: IncomingHttpHeaders,
  isKept: (name: string) => boolean,
): IncomingHttpHeaders =>
  Object.fromEntries(Object.entries(headers).filter(([name]) => isKept(name)));

/** The address of the model: encrypted, or on this machine. */
export function codexUrlOf(env: Environment): Outcome<URL> {
  const written = env[CODEX_URL] || CHATGPT;
  const url = URL.canParse(written) ? new URL(written) : undefined;
  const isHere = url?.protocol === "http:" && url.hostname === "127.0.0.1";
  if (url === undefined || (url.protocol !== "https:" && !isHere))
    return refuse(
      "dependency-unavailable",
      `${CODEX_URL} is not an https address`,
    );
  // Set on the address itself: a path that looks like a host stays a path.
  url.pathname = `${url.pathname.replace(/\/+$/, "")}${ANSWERS}`;
  return ok(url);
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

/** What the service's refusal of the account means for the order, or undefined for any other answer. */
function refusalOf(
  { statusCode, headers }: IncomingMessage,
  body: string,
): Refusal | undefined {
  if (statusCode === 401)
    return refuse(
      "unauthorized",
      "the model's service refused the Codex sign-in while the agent ran",
    );
  if (statusCode !== 429) return undefined;
  const read = parseJson(body, fields, "refusal");
  const error = fields(read.ok ? read.value.error : undefined, "error");
  const resetsAtMs = resetsAt(headers, error.ok ? error.value : {});
  return limitReached(
    "budget-exhausted",
    `the Codex account's usage limit was reached while the agent ran; ${resetText(resetsAtMs)}`,
    resetsAtMs,
  );
}

export interface CodexGateway {
  /** Why the model's service turned the agent away when it was last asked, or undefined. */
  refusal(): Refusal | undefined;
  close(): void;
}

/** Passes one request on with the sign-in, and its answer back as it comes. */
function pass(
  client: IncomingMessage,
  reply: ServerResponse,
  to: URL,
  access: CodexAccess,
  heard: (refusal: Refusal | undefined) => void,
): void {
  const ask = (to.protocol === "https:" ? encrypted : plain)(to, {
    method: "POST",
    headers: {
      ...only(client.headers, (name) => PASSED_ON.test(name)),
      authorization: `Bearer ${access.token}`,
      "chatgpt-account-id": access.account,
    },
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
    if (answer.statusCode === 200) heard(undefined);
    else if (answer.statusCode === 401 || answer.statusCode === 429) {
      let body = "";
      answer.setEncoding("utf8").on("data", (chunk: string) => {
        if (body.length < REFUSAL_BYTES) body += chunk;
      });
      answer.once("end", () => heard(refusalOf(answer, body)));
    }
    answer.pipe(reply);
  });
  client.pipe(ask);
}

/** Listens on the socket file at `path` for the agent's requests to its model. */
export async function openCodexGateway(
  path: string,
  to: URL,
  access: CodexAccess,
): Promise<Outcome<CodexGateway>> {
  let last: Refusal | undefined;
  let asked = 0;
  let heard = 0;
  // Answers may come out of order: the request that was asked last counts.
  const noteFor = (turn: number) => (refusal: Refusal | undefined) => {
    if (turn < heard) return;
    heard = turn;
    last = refusal;
  };
  const server = createServer((client, reply) => {
    if (client.method !== "POST" || client.url !== ANSWERS) {
      reply.writeHead(403).end();
      return;
    }
    asked += 1;
    pass(client, reply, to, access, noteFor(asked));
  });
  // Nothing is tunnelled: no address is reached but by the request above.
  server.on("connect", (_request, socket) => {
    socket.on("error", () => socket.destroy());
    socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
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
    },
  });
}
