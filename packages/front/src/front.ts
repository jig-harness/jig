// Scope: the trusted front for one person's private network. Tailscale names
// the person, this program proves itself to the Hub, and the browser can do
// neither for itself. Only what is listed here passes in either direction.
import { REPORTED_ANSWERS_HEADER } from "@jig/protocol/decision-calls";
import { WRITE_TEXT_HEADER } from "@jig/protocol/write-check";
import {
  FOLLOWUP_WRITES_HEADER,
  PAUSED_LANE_HEADER,
  PULL_STANDING_HEADER,
  TOKEN_AGENT_HEADER,
  WORK_PARENT_REF_HEADER,
} from "@jig/protocol/contract";
import { NEWER_ENTRIES_HEADER, TASKS_HEADER } from "@jig/protocol/topic-calls";
import { QUESTION_NOTICES_HEADER } from "@jig/protocol/web-push";
import {
  createServer,
  type IncomingMessage,
  request,
  type Server,
  type ServerResponse,
} from "node:http";
import {
  COMPANY_OFFER_PATH,
  COOKIE,
  type CompanySignInOptions,
  companyOffer,
  type Destination,
  signInLimit,
  toAuthListener,
} from "./company-sign-in.ts";
import { encoder, encodingFor } from "./compress.ts";
import { verifyHubSocket } from "./files.ts";
import { callbackQuery, JIRA_CALLBACK_PATH } from "./jira-callback.ts";
import {
  isSignInPath,
  OFFER_PATH,
  type SignInOptions,
  signInOffer,
  signInStep,
} from "./github-sign-in.ts";
import { isAnotherDevice } from "./tailscale.ts";

export interface FrontOptions extends SignInOptions, CompanySignInOptions {
  /** The Hub's `feed` listener. */
  readonly hubUrl: string;
  /** The Hub's private Unix `feed` socket, when it has one. */
  readonly hubSocketPath?: string;
  /** The address people open, which is also the Hub's `dashboardOrigin`. */
  readonly dashboardOrigin: string;
  readonly secret: string;
}

/** How a request says which address was opened, and who opened it. */
export interface WayIn {
  /** The headers it trusts. One that comes twice is refused. */
  readonly trusted: readonly string[];
  /** The one that holds the opened address. */
  readonly opened: string;
  readonly person: (
    incoming: IncomingMessage,
    headers: Headers,
  ) => string | undefined | Promise<string | undefined>;
  /** What someone without a name is told. */
  readonly nobody: string;
}

/** Tailscale Serve removes this header from what a client sends and sets it
 * for a person of the tailnet. A tagged device or Funnel visitor has none. */
const PERSON = "tailscale-user-login";
/** The address the person opened. Serve sets this one too, and gives a Unix
 * socket `Host: localhost`. */
const OPENED = "x-forwarded-host";
/** The address the person came from. Serve overwrites this one as well, with
 * one address, whenever it names a person. */
const SOURCE = "x-forwarded-for";
const SERVE: WayIn = {
  trusted: [OPENED, PERSON, SOURCE],
  opened: OPENED,
  person: (_, headers) =>
    isAnotherDevice(headers[SOURCE]) ? headers[PERSON] : undefined,
  nobody:
    "Open this address from another device you signed in to your tailnet.",
};

/** What a browser may tell the Hub. Both of the front's own headers, any
 * credential and every forwarding header stay behind. A session's cookie goes
 * to the Hub's `auth` listener only, as `company-sign-in.ts` says. */
const PASSED = [
  "accept",
  "content-length",
  "content-type",
  "origin",
  "traceparent",
  "x-jig-account-reasons",
  "x-jig-account-details",
  "x-jig-account-window-duration",
  "x-jig-active-work",
  "x-jig-csrf",
  "x-jig-host-capacity-reason",
  "x-jig-hub-questions",
  "x-jig-inbox-replaced",
  "x-jig-instance-id",
  "x-jig-operate-repositories",
  "x-jig-review-logins",
  "x-jig-token-renewals",
  "x-jig-webhook-refusals",
  "x-jig-reviewer-health",
  "x-jig-source-reads",
  "x-jig-merge-wait-reason",
  "x-jig-merge-blockers",
  "x-jig-merge-ask-again",
  "x-jig-shown-occurrence",
  "x-jig-round-reads",
  "x-jig-cycle-median",
  "x-jig-relay-shell",
  "x-jig-work-attempt-contact",
  "x-jig-attempt-decline",
  FOLLOWUP_WRITES_HEADER,
  PAUSED_LANE_HEADER,
  PULL_STANDING_HEADER,
  "x-jig-work-ran-on",
  "x-jig-work-change-areas",
  "x-jig-work-rounds",
  "x-jig-work-identity",
  WORK_PARENT_REF_HEADER,
  "x-jig-work-outside",
  "x-jig-review-open-comments",
  "x-jig-partial-machine-metrics",
  "x-jig-work-run-facts",
  TOKEN_AGENT_HEADER,
  QUESTION_NOTICES_HEADER,
  WRITE_TEXT_HEADER,
  REPORTED_ANSWERS_HEADER,
  TASKS_HEADER,
  NEWER_ENTRIES_HEADER,
];
const DEVICE_HEADERS = ["sec-ch-ua-mobile", "user-agent"];
/** Read for the front's own answer and never passed on. */
const ACCEPT_ENCODING = "accept-encoding";
const FETCH_MODE = "sec-fetch-mode";
const PAGE_NAVIGATION = new Set(["/", "/relay.html"]);
const DEVICE_PATHS = ["/feed/work/publication/", "/feed/merge/"];
const PAGE = new Set([
  "/",
  "/apple-touch-icon.png",
  "/favicon.svg",
  "/icon-192.png",
  "/icon-512.png",
  "/icon-maskable-512.png",
  "/license.third-party.txt",
  "/manifest.webmanifest",
  "/manrope.ttf",
  "/relay.html",
  "/relay.js",
  "/styles.css",
  "/sw.js",
]);
/** They describe one connection, and the front has its own with the browser. */
const CONNECTION = new Set(["connection", "keep-alive", "transfer-encoding"]);

export type Headers = Record<string, string>;

/** The headers the front reads, or undefined when one of them came twice. */
function readOnce(
  rawHeaders: readonly string[],
  single: ReadonlySet<string>,
): Headers | undefined {
  const headers: Headers = {};
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = rawHeaders[i]?.toLowerCase() ?? "";
    if (!single.has(name)) continue;
    if (headers[name] !== undefined) return undefined;
    headers[name] = rawHeaders[i + 1] ?? "";
  }
  return headers;
}

/** The path to ask the Hub for: the page, a viewer call, or the answer to a
 * consent, which alone has a query. The Hub's readiness
 * probe and its token endpoint for agents trust the loopback address, so they
 * are not passed on, and neither is a path that could mean another one. */
function served(
  method = "",
  url = "",
): Pick<Destination, "path" | "query"> | undefined {
  const [path = ""] = url.split("?");
  if (method === "GET" && path === JIRA_CALLBACK_PATH) {
    const query = callbackQuery(url);
    return query ? { path, query } : undefined;
  }
  const known =
    method === "GET"
      ? PAGE.has(path)
      : method === "POST" && /^\/feed(?:\/[\w-]+)+$/.test(path);
  return known ? { path } : undefined;
}

function answer(reply: ServerResponse, status: number, text: string): void {
  if (reply.headersSent) {
    reply.destroy();
    return;
  }
  reply.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    // The next connection is asked for its person afresh.
    ...(status === 403 ? { Connection: "close" } : {}),
  });
  reply.end(`${text}\n`);
}

function tooOften(reply: ServerResponse, seconds: number): void {
  const minutes = Math.ceil(seconds / 60);
  reply.setHeader("Retry-After", String(seconds));
  answer(
    reply,
    429,
    `You asked to sign in too often. Try again in ${minutes} ${minutes === 1 ? "minute" : "minutes"}.`,
  );
}

function watchPage(
  reply: ServerResponse,
  path: string,
  mode: string | undefined,
): (status: number) => number {
  const started = performance.now();
  const page = PAGE_NAVIGATION.has(path);
  const failed = (status: number) => status === 502 || status === 504;
  if (page) {
    reply.once("finish", () => {
      if (!failed(reply.statusCode)) return;
      const ms = Math.round(performance.now() - started);
      console.info(
        `${Temporal.Now.instant()} dashboard ${reply.statusCode} ${path} ${ms}ms`,
      );
    });
  }
  return (status) => {
    if (page && mode === "navigate" && failed(status) && !reply.headersSent)
      reply.setHeader("Refresh", "3");
    return status;
  };
}

function passOn(
  options: FrontOptions,
  incoming: IncomingMessage,
  reply: ServerResponse,
  headers: Headers,
  { path, query = "", socketPath, identity, unknown }: Destination,
): void {
  const pageStatus = watchPage(reply, path, headers[FETCH_MODE]);
  if (socketPath !== undefined) {
    try {
      verifyHubSocket(socketPath, true);
    } catch {
      answer(reply, pageStatus(502), "Can’t reach Jig. Try again in a moment.");
      return;
    }
  }
  const passed = DEVICE_PATHS.some((prefix) => path.startsWith(prefix))
    ? [...PASSED, ...DEVICE_HEADERS]
    : PASSED;
  const outgoing = request(
    options.hubUrl,
    {
      path: `${path}${query}`,
      method: incoming.method ?? "GET",
      ...(socketPath === undefined ? {} : { socketPath }),
      headers: {
        ...Object.fromEntries(
          passed.flatMap((name) =>
            headers[name] === undefined ? [] : [[name, headers[name]]],
          ),
        ),
        host: new URL(options.dashboardOrigin).host,
        ...identity,
      },
    },
    (answered) => {
      const encoding = encodingFor(
        path,
        headers[ACCEPT_ENCODING],
        answered.statusCode,
        answered.headers,
      );
      const kept = Object.entries(answered.headers).filter(
        ([name]) =>
          !CONNECTION.has(name) && !(encoding && name === "content-length"),
      );
      reply.writeHead(pageStatus(answered.statusCode ?? 502), {
        ...Object.fromEntries(kept),
        ...(encoding
          ? { "content-encoding": encoding, vary: ACCEPT_ENCODING }
          : {}),
        ...(unknown && answered.statusCode === 401
          ? { "set-cookie": unknown }
          : {}),
      });
      answered.on("error", () => reply.destroy());
      if (!encoding) return void answered.pipe(reply);
      const encoded = encoder(encoding);
      encoded.on("error", () => reply.destroy());
      answered.pipe(encoded).pipe(reply);
    },
  );
  // The Hub can hold a change poll for 40 seconds. Bound the total time
  // even when an upstream connection accepts the request and stops responding.
  const timeoutMs = PAGE.has(path) ? 5_000 : 45_000;
  const timer = setTimeout(() => {
    answer(
      reply,
      pageStatus(504),
      "Jig took too long to answer. Try again in a moment.",
    );
    outgoing.destroy();
  }, timeoutMs);
  outgoing.on("error", () => {
    if (!reply.writableEnded)
      answer(reply, pageStatus(502), "Can’t reach Jig. Try again in a moment.");
  });
  // A page that went away must not leave its long poll waiting in the Hub.
  reply.on("close", () => {
    clearTimeout(timer);
    outgoing.destroy();
  });
  incoming.pipe(outgoing);
}

/** What every way in does with a request. */
export function serveThrough(
  options: FrontOptions,
  way: WayIn,
): (incoming: IncomingMessage, reply: ServerResponse) => Promise<void> {
  const { host } = new URL(options.dashboardOrigin);
  const single = new Set([
    ...PASSED,
    ...DEVICE_HEADERS,
    ...way.trusted,
    ACCEPT_ENCODING,
    FETCH_MODE,
    ...(options.hubAuthSocketPath === undefined ? [] : [COOKIE]),
  ]);
  const limit = signInLimit(options.signInNow);
  return async (incoming, reply) => {
    const headers = readOnce(incoming.rawHeaders, single);
    if (!headers) return answer(reply, 400, "A header came twice.");
    // Another name that resolves to this machine would be another site.
    if (headers[way.opened]?.toLowerCase() !== host)
      return answer(reply, 421, "This address is not configured for Jig.");
    const person = await way.person(incoming, headers);
    // The page may have gone away while Tailscale was asked.
    if (reply.destroyed) return;
    if (!person) return answer(reply, 403, way.nobody);
    const [asked = ""] = (incoming.url ?? "").split("?");
    if (incoming.method === "POST" && isSignInPath(asked))
      return signInStep(options, incoming, reply, asked, headers.origin);
    if (incoming.method === "GET" && asked === OFFER_PATH)
      return signInOffer(options, reply);
    if (incoming.method === "GET" && asked === COMPANY_OFFER_PATH)
      return companyOffer(options, reply, headers[COOKIE]);
    const target = served(incoming.method, incoming.url);
    const auth = toAuthListener(options, incoming, headers, target?.path);
    if (auth) {
      const seconds = limit(auth.path, person);
      return seconds
        ? tooOften(reply, seconds)
        : passOn(options, incoming, reply, headers, auth);
    }
    if (!target) return answer(reply, 404, "Not found.");
    return passOn(options, incoming, reply, headers, {
      ...target,
      socketPath: options.hubSocketPath,
      identity: {
        "x-jig-front-secret": options.secret,
        "x-jig-viewer": person,
      },
    });
  };
}

/** The front behind Tailscale Serve. */
export function createFront(options: FrontOptions): Server {
  return createServer(serveThrough(options, SERVE));
}
