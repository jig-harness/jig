import type { IncomingMessage } from "node:http";
import type { DispatchContext } from "./dispatch.ts";
import { quarantineEnd } from "./quarantine.ts";
import { RequestRefusal } from "./refusal.ts";
import type { ReplyFrame } from "./reply.ts";
import type { HubListener, HubOptions } from "./types.ts";
import { readHeaders, readTarget } from "./wire.ts";

const assets = new Map([
  ["/favicon.svg", "image/svg+xml; charset=utf-8"],
  ["/license.third-party.txt", "text/plain; charset=utf-8"],
  ["/manrope.ttf", "font/ttf"],
  ["/relay.html", "text/html; charset=utf-8"],
  ["/relay.js", "text/javascript; charset=utf-8"],
  ["/styles.css", "text/css; charset=utf-8"],
]);

// The browser applies this header and the page's own policy, so it has to
// allow what the app calls (its GitHub client) and nothing wider.
const policy =
  "default-src 'self'; connect-src 'self' https://api.github.com; base-uri 'none'; frame-ancestors 'none'; object-src 'none'";

function frame(status: number, type: string, bytes: Buffer): ReplyFrame {
  return {
    status,
    bytes,
    headers: new Headers({
      "Content-Type": type,
      "Content-Length": String(bytes.length),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": policy,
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
    "text/plain; charset=utf-8",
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

function viewerAsset(
  context: DispatchContext,
  listener: HubListener,
  relay: NonNullable<HubOptions["relay"]>,
  { authority, path }: ReturnType<typeof readTarget>,
) {
  const viewer = context.authMode === "front" ? "feed" : "auth";
  if (
    listener !== viewer ||
    !context.accepting() ||
    !context.dashboardOrigin ||
    authority.toLowerCase() !== new URL(context.dashboardOrigin).host
  )
    return;
  const asset = path === "/" ? "/relay.html" : path;
  const type = assets.get(asset);
  const data = relay.get(asset);
  if (type && data)
    return frame(
      200,
      type,
      Buffer.from(data.buffer, data.byteOffset, data.byteLength),
    );
  return undefined;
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
    return viewerAsset(context, listener, relay, target);
  } catch (error) {
    // Let normal dispatch frame the protocol refusal.
    if (!(error instanceof RequestRefusal)) throw error;
  }
  return undefined;
}
