import type { IncomingMessage } from "node:http";
import type { DispatchContext } from "./dispatch.ts";
import { quarantineEnd } from "./quarantine.ts";
import { RequestRefusal } from "./refusal.ts";
import type { ReplyFrame } from "./reply.ts";
import type { HubListener, HubOptions } from "./types.ts";
import { readHeaders, readTarget } from "./wire.ts";

/** Response header on `viewer.hello` naming the dashboard build or `"off"`. */
export const RELAY_BUILD_HEADER = "X-Jig-Dashboard-Build";

/** The dashboard build this Hub serves (`jig-relay-<24hex>`), or `"off"` when
 * the Hub serves no service worker (disabled or pre-PWA bundle). */
export function servedRelayBuild(
  relay: HubOptions["relay"],
  serviceWorker: boolean,
): string | undefined {
  if (!relay) return undefined;
  if (!serviceWorker) return "off";
  const sw = relay.get("/sw.js");
  if (!sw) return "off";
  const text = Buffer.from(sw.buffer, sw.byteOffset, sw.byteLength).toString(
    "utf8",
  );
  return /\bjig-relay-[a-f0-9]{24}\b/.exec(text)?.[0] ?? "off";
}

interface AssetSpec {
  readonly type: string;
  readonly cacheControl: string;
  readonly policy: string;
  readonly extraHeaders?: Readonly<Record<string, string>>;
}

// The browser applies this header and the page's own policy, so it has to
// allow what the app calls (its GitHub client) and nothing wider.
const policy =
  "default-src 'self'; img-src 'self' data:; connect-src 'self' https://api.github.com; worker-src 'self'; manifest-src 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'";
const workerPolicy =
  "default-src 'none'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'";

const noStore = (type: string): AssetSpec => ({
  type,
  cacheControl: "no-store",
  policy,
});

const iconAsset = (type: string): AssetSpec => ({
  type,
  cacheControl: "private, max-age=3600",
  policy,
  extraHeaders: { "X-Jig-Cacheable": "static" },
});

const workerSpec: AssetSpec = {
  type: "text/javascript; charset=utf-8",
  cacheControl: "no-store",
  policy: workerPolicy,
  extraHeaders: { "Service-Worker-Allowed": "/" },
};

const KILL_SWITCH_WORKER = Buffer.from(
  [
    'self.addEventListener("install", () => { self.skipWaiting(); });',
    'self.addEventListener("message", (event) => {',
    '  if (event.data && event.data.type === "JIG_SW_SKIP_WAITING") event.waitUntil(self.skipWaiting());',
    "});",
    'self.addEventListener("activate", (event) => {',
    "  event.waitUntil(",
    "    self.caches.keys()",
    '      .then((names) => Promise.all(names.filter((name) => name.startsWith("jig-relay-")).map((name) => self.caches.delete(name))))',
    "      .catch(() => undefined)",
    "      .then(() => self.clients.claim())",
    "      .then(async () => {",
    '        const pages = await self.clients.matchAll({ type: "window" });',
    "        await self.registration.unregister();",
    "        await Promise.allSettled(pages.map((page) => {",
    "          const url = new URL(page.url);",
    '          if (!url.search && (url.pathname === "/" || url.pathname === "/relay.html"))',
    "            return page.navigate(page.url);",
    "        }));",
    "      })",
    "  );",
    "});",
    "",
  ].join("\n"),
);

const assets = new Map<string, AssetSpec>([
  ["/apple-touch-icon.png", iconAsset("image/png")],
  ["/favicon.svg", iconAsset("image/svg+xml; charset=utf-8")],
  ["/icon-192.png", iconAsset("image/png")],
  ["/icon-512.png", iconAsset("image/png")],
  ["/icon-maskable-512.png", iconAsset("image/png")],
  ["/license.third-party.txt", noStore("text/plain; charset=utf-8")],
  [
    "/manifest.webmanifest",
    noStore("application/manifest+json; charset=utf-8"),
  ],
  ["/manrope.ttf", noStore("font/ttf")],
  ["/relay.html", noStore("text/html; charset=utf-8")],
  ["/relay.js", noStore("text/javascript; charset=utf-8")],
  ["/styles.css", noStore("text/css; charset=utf-8")],
  ["/sw.js", workerSpec],
]);

function frame(
  status: number,
  spec: AssetSpec,
  bytes: Buffer,
  extra?: Readonly<Record<string, string>>,
): ReplyFrame {
  return {
    status,
    bytes,
    headers: new Headers({
      "Content-Type": spec.type,
      "Content-Length": String(bytes.length),
      "Cache-Control": spec.cacheControl,
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": spec.policy,
      ...spec.extraHeaders,
      ...extra,
    }),
  };
}

async function readiness(context: DispatchContext, peer: string | undefined) {
  if (peer !== "127.0.0.1" && peer !== "::1" && peer !== "::ffff:127.0.0.1")
    return;
  // A hub another start has fenced refuses every decision: not ready.
  const ready =
    context.accepting() && (await context.authority?.ready()) !== false;
  return frame(
    ready ? 200 : 503,
    noStore("text/plain; charset=utf-8"),
    Buffer.from(ready ? `ready${holdNotice(context)}` : "not ready"),
  );
}

/** A quarantined Hub serves, so it stays ready; this says why it admits no
 * work, and until when. */
function holdNotice(context: DispatchContext): string {
  const state = context.quarantine();
  return state.active
    ? `\nquarantine-active until ${quarantineEnd(state)}`
    : "";
}

function assetReply(
  context: DispatchContext,
  relay: NonNullable<HubOptions["relay"]>,
  asset: string,
  shell: boolean,
): ReplyFrame | undefined {
  if (asset === "/sw.js" && !context.serviceWorker) {
    return frame(200, workerSpec, KILL_SWITCH_WORKER, {
      "X-Jig-Service-Worker": "off",
    });
  }
  const spec = assets.get(asset);
  const data = relay.get(asset);
  return spec && data
    ? frame(
        200,
        shell && asset !== "/sw.js"
          ? {
              ...spec,
              cacheControl: "private, no-cache",
              extraHeaders: { "X-Jig-Cacheable": "static" },
            }
          : spec,
        Buffer.from(data.buffer, data.byteOffset, data.byteLength),
      )
    : undefined;
}

function viewerAsset(
  context: DispatchContext,
  listener: HubListener,
  relay: NonNullable<HubOptions["relay"]>,
  { authority, path }: ReturnType<typeof readTarget>,
  shell: boolean,
) {
  const viewer = context.authMode === "front" ? "feed" : "auth";
  if (
    listener !== viewer ||
    !context.accepting() ||
    !context.dashboardOrigin ||
    authority.toLowerCase() !== new URL(context.dashboardOrigin).host
  )
    return;
  return assetReply(context, relay, path === "/" ? "/relay.html" : path, shell);
}

/** Only installed browser files and a local probe bypass protocol dispatch. */
export async function relayFrame(
  context: DispatchContext,
  listener: HubListener,
  request: IncomingMessage,
  relay: NonNullable<HubOptions["relay"]>,
): Promise<ReplyFrame | undefined> {
  if (request.method !== "GET" || (listener !== "feed" && listener !== "auth"))
    return;
  try {
    const headers = readHeaders(request);
    const target = readTarget(request, headers);
    if (
      headers.has("transfer-encoding") ||
      (headers.get("content-length") ?? "0") !== "0"
    )
      return;
    if (listener === "feed" && target.path === "/ready" && !target.query)
      return await readiness(context, request.socket.remoteAddress);
    return viewerAsset(
      context,
      listener,
      relay,
      target,
      headers.get("x-jig-relay-shell") === "1",
    );
  } catch (error) {
    // Let normal dispatch frame the protocol refusal.
    if (!(error instanceof RequestRefusal)) throw error;
  }
  return undefined;
}
