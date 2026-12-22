// Scope: shared isolated Hub, front, proxy, and Playwright browser helpers
// for dashboard PWA browser tests.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { join } from "node:path";
import { chromium, webkit } from "playwright-core";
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
    readonly ready: Promise<{
      readonly active: BrowserServiceWorker | null;
    }>;
    getRegistrations(): Promise<readonly unknown[]>;
  };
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

export async function openServeProxy(
  assetsSocket: () => string,
  feedSocket: () => string,
  mayUpdateWorker: () => boolean,
  onRequest?: (path: string, headers: Readonly<Record<string, string>>) => void,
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
    headers["tailscale-user-login"] = "alice@example.com";
    const out = httpRequest(
      {
        socketPath: targetSocket,
        path,
        method: incoming.method ?? "GET",
        headers,
      },
      (res) => {
        reply.writeHead(res.statusCode ?? 502, res.headers);
        res.pipe(reply);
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
): ReturnType<typeof loadRelay> {
  const file = (path: string) => Buffer.from(relay.get(path) ?? []).toString();
  const integrity = (text: string) =>
    `sha256-${createHash("sha256").update(text).digest("base64")}`;
  const oldApp = file("/relay.js");
  const oldPage = file("/relay.html");
  const app = `${oldApp}\n${script}\n`;
  const page = oldPage.replace(integrity(oldApp), integrity(app));
  const digest = createHash("sha256").update(app).digest("hex").slice(0, 24);
  const worker = file("/sw.js")
    .replaceAll(integrity(oldApp), integrity(app))
    .replaceAll(integrity(oldPage), integrity(page))
    .replace(/jig-relay-[a-f0-9]{24}/, `jig-relay-${digest}`);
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
    stopHub: () => hub[Symbol.asyncDispose](),
    close() {
      assets.close();
      feed.close();
    },
  };
}
