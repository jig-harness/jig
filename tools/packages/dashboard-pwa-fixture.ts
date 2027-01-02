// Scope: shared isolated Hub, front, proxy, and Playwright browser helpers
// for dashboard PWA browser tests.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { join } from "node:path";
import { type BrowserContext, chromium, webkit } from "playwright-core";
import { createFront } from "../../packages/front/src/front.ts";
import type { loadRelay } from "../../packages/hub/src/program/artifacts.ts";
import { FRONT_SECRET } from "./hub-enrollment-fixture.ts";
import { openWork } from "./hub-work-fixture.ts";

export interface BrowserServiceWorker {
  readonly scriptURL: string;
  readonly state: string;
  addEventListener(type: "statechange", listener: () => void): void;
  removeEventListener(type: "statechange", listener: () => void): void;
}

export interface BrowserNavigator {
  readonly serviceWorker: {
    readonly controller: {
      postMessage(message: unknown, transfer: MessagePort[]): void;
    } | null;
    readonly ready: Promise<{
      readonly active: BrowserServiceWorker | null;
    }>;
    getRegistrations(): Promise<readonly unknown[]>;
  };
}

export async function newPwaPage(context: BrowserContext) {
  const page = await context.newPage();
  if (
    process.env.JIG_PWA_SLOW_CPU === "1" &&
    context.browser()?.browserType().name() === "chromium"
  ) {
    const session = await context.newCDPSession(page);
    await session.send("Emulation.setCPUThrottlingRate", { rate: 4 });
  }
  return page;
}

export function browserLaunchOptions() {
  const configured =
    process.env.JIG_TEST_CHROMIUM ??
    process.env.JIG_CHROMIUM ??
    Bun.which("google-chrome") ??
    Bun.which("chromium");
  if (configured && existsSync(configured))
    return { executablePath: configured };
  return existsSync("/opt/google/chrome/chrome")
    ? { channel: "chrome" as const }
    : { executablePath: chromium.executablePath() };
}

export function webkitExecutable(): string | undefined {
  const configured = process.env.JIG_WEBKIT;
  if (configured && existsSync(configured)) return configured;
  let candidate: string | undefined;
  try {
    candidate = webkit.executablePath();
  } catch (error) {
    void error;
  }
  return candidate && existsSync(candidate) ? candidate : undefined;
}

function forwardedHeaders(
  rawHeaders: readonly string[],
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const k = rawHeaders[i]?.toLowerCase() ?? "";
    const v = rawHeaders[i + 1] ?? "";
    if (k && k !== "host" && k !== "connection") headers[k] = v;
  }
  return headers;
}

/** Sends a proxied response after its delay unless the client left first. */
function sendAfter(
  delay: number | Promise<unknown>,
  reply: ServerResponse,
  res: IncomingMessage,
  send: () => void,
): void {
  if (delay === 0) {
    send();
    return;
  }
  let closed = false;
  const timer = typeof delay === "number" ? setTimeout(send, delay) : undefined;
  if (typeof delay !== "number")
    void delay.then(() => {
      if (!closed) send();
    });
  reply.once("close", () => {
    closed = true;
    clearTimeout(timer);
    res.destroy();
  });
}

export async function openServeProxy(
  assetsSocket: () => string,
  feedSocket: () => string,
  mayUpdateWorker: () => boolean,
  onRequest?: (path: string, headers: Readonly<Record<string, string>>) => void,
  options: {
    /** Milliseconds to hold a response, or a promise that releases it. */
    readonly responseDelay?: (
      path: string,
      headers: Readonly<Record<string, string>>,
    ) => number | Promise<unknown>;
    readonly omitBuildHeader?: () => boolean;
    readonly gatewayViewer?: () => string;
  } = {},
) {
  const feedSockets = new Set<{ destroy(): void }>();
  const destroyFeed = () => {
    for (const socket of [...feedSockets]) socket.destroy();
    feedSockets.clear();
  };
  const trackFeed = (
    active: boolean,
    handle: { destroy(): void },
    emitter: { once(event: "close", fn: () => void): unknown },
  ) => {
    if (!active) return;
    feedSockets.add(handle);
    emitter.once("close", () => feedSockets.delete(handle));
  };
  const server = createServer((incoming, reply) => {
    const headers = forwardedHeaders(incoming.rawHeaders);
    const path = incoming.url ?? "/";
    onRequest?.(path, headers);
    if (incoming.headers["service-worker"] === "script" && !mayUpdateWorker()) {
      reply.writeHead(503);
      reply.end();
      return;
    }
    const isFeed = path.startsWith("/feed/");
    const targetSocket = isFeed ? feedSocket() : assetsSocket();
    if (!targetSocket) {
      reply.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
      reply.end("The Hub does not answer.\n");
      return;
    }
    trackFeed(isFeed, incoming.socket, reply);
    headers["x-forwarded-host"] = incoming.headers.host ?? "";
    headers["x-forwarded-for"] = "192.0.2.7";
    headers["tailscale-user-login"] =
      options.gatewayViewer?.() ?? "alice@example.com";
    const out = httpRequest(
      {
        socketPath: targetSocket,
        path,
        method: incoming.method ?? "GET",
        headers,
      },
      (res) => {
        if (options.omitBuildHeader?.())
          delete res.headers["x-jig-dashboard-build"];
        const send = () => {
          reply.writeHead(res.statusCode ?? 502, res.headers);
          res.pipe(reply);
        };
        sendAfter(
          options.responseDelay?.(path, headers) ?? 0,
          reply,
          res,
          send,
        );
      },
    );
    trackFeed(isFeed, out, out);
    out.on("error", () => {
      if (!reply.headersSent) {
        reply.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
        reply.end("The Hub does not answer.\n");
      }
    });
    incoming.pipe(out);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert(addr && typeof addr !== "string");
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    closeFeed: destroyFeed,
    close() {
      destroyFeed();
      server.closeAllConnections();
      server.close();
    },
  };
}

export async function openFrontSocket(
  socketPath: string,
  hubUrl: string,
  origin: string,
) {
  const server = createFront({
    hubUrl,
    dashboardOrigin: origin,
    secret: FRONT_SECRET,
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return {
    socketPath,
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}

export function changedRelay(
  relay: ReturnType<typeof loadRelay>,
  script: string,
  transform: (app: string) => string = (app) => app,
): ReturnType<typeof loadRelay> {
  const file = (path: string) => Buffer.from(relay.get(path) ?? []).toString();
  const integrity = (text: string) =>
    `sha256-${createHash("sha256").update(text).digest("base64")}`;
  const oldApp = file("/relay.js");
  const oldPage = file("/relay.html");
  const app = `${transform(oldApp)}\n${script}\n`;
  const digest = createHash("sha256").update(app).digest("hex").slice(0, 24);
  const build = `jig-relay-${digest}`;
  const page = oldPage
    .replace(integrity(oldApp), integrity(app))
    .replace(
      /data-dashboard-build="jig-relay-[a-f0-9]{24}"/,
      `data-dashboard-build="${build}"`,
    );
  const worker = file("/sw.js")
    .replaceAll(integrity(oldApp), integrity(app))
    .replaceAll(integrity(oldPage), integrity(page))
    .replace(/jig-relay-[a-f0-9]{24}/, build);
  return new Map(relay)
    .set("/relay.js", Buffer.from(app))
    .set("/relay.html", Buffer.from(page))
    .set("/sw.js", Buffer.from(worker));
}

export function relayBuildName(relay: ReturnType<typeof loadRelay>): string {
  const sw = relay.get("/sw.js");
  assert(sw);
  const name = /\bjig-relay-[a-f0-9]{24}\b/.exec(
    Buffer.from(sw).toString("utf8"),
  )?.[0];
  assert(name);
  return name;
}

export async function openRelayStack(
  scratch: Parameters<typeof openWork>[0],
  origin: string,
  relay: ReturnType<typeof loadRelay>,
  serviceWorker = true,
) {
  const hub = await openWork(scratch, {
    relay,
    dashboardOrigin: origin,
    serviceWorker,
  });
  assert(hub.listeners.auth);
  const assets = await openFrontSocket(
    join(scratch.directory, "assets.sock"),
    hub.listeners.auth.origin,
    origin,
  );
  const feed = await openFrontSocket(
    join(scratch.directory, "feed.sock"),
    hub.listeners.feed.origin,
    origin,
  );
  return {
    assets,
    feed,
    hub,
    stopHub: () => hub[Symbol.asyncDispose](),
    close() {
      assets.close();
      feed.close();
    },
  };
}
