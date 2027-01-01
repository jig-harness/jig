// Scope: pure cache, registration and offline-navigation policy shared by the
// dashboard's service worker (`sw.ts`) and browser helper (`sw-register.ts`).
//
// Invariants:
// - Only the explicit icon allowlist and immutable content-hashed static files
//   under `/assets/` may enter Cache Storage.
// - The dashboard build is installed as a unit by sw-shell.ts. Ordinary
//   navigations, unhashed bundles, `/sw.js`, feeds, API calls, credentials, query-bearing URLs,
//   cross-origin URLs, non-GET requests, `no-store` responses and `Set-Cookie`
//   responses are never cached.
// - Only responses marked with the server-controlled `X-Jig-Cacheable: static`
//   header (never set on authenticated, dynamic or cookie-setting replies) may
//   be stored; `no-store` is always rejected.
// - Cache Storage deletion is scoped strictly to Relay's `jig-relay-` prefix.
// - Token-gated URLs (`?token=...`) never register a service worker.
// - A server may disable the worker permanently via `X-Jig-Service-Worker: off`.
// - Push notification clicks open only validated same-origin relative paths
//   starting with `/` and never perform writes.
import {
  isSafePushTargetPath,
  QUESTIONS_PATH,
  TASKS_PATH,
} from "@jig/protocol/web-push";

/** Prefix of every Cache Storage bucket owned by Relay. */
const CACHE_PREFIX = "jig-relay-";

/** Server header explicitly opting a static asset response into Cache Storage. */
const CACHEABLE_HEADER = "x-jig-cacheable";
const CACHEABLE_VALUE = "static";

/** Whether `name` is a Cache Storage bucket owned by Relay. */
export function isRelayCacheName(name: string): boolean {
  return name.startsWith(CACHE_PREFIX);
}

/** A bucket populated only by the verified public build installer. */
export function isRelayBuildCache(name: string): boolean {
  return /^jig-relay-[a-f0-9]{24}$/.test(name);
}

/** Static non-sensitive icons that may be cached by build digest. */
export const STATIC_ICON_PATHS = [
  "/apple-touch-icon.png",
  "/favicon.svg",
  "/icon-192.png",
  "/icon-512.png",
  "/icon-maskable-512.png",
] as const;

const STATIC_ICON_SET: ReadonlySet<string> = new Set(STATIC_ICON_PATHS);

/** Content-hashed static asset path under `/assets/`, with an 8-64 hex digest. */
const HASHED_ASSET_PATH =
  /^\/assets\/[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.[0-9a-f]{8,64}\.(?:js|css|png|svg|woff2|ttf)$/;

/** Message sent from the page to purge all Cache Storage buckets on sign-out or revocation. */
export const CLEAR_CACHE_MESSAGE = "JIG_SW_CLEAR_CACHE";

/** Message sent from the page to nudge a waiting worker to activate immediately. */
export const SKIP_WAITING_MESSAGE = "JIG_SW_SKIP_WAITING";

/** Message sent from a device-built page to read the active worker's build name. */
export const BUILD_QUERY_MESSAGE = "JIG_SW_BUILD";

/** Announces that the page can handle the reload or, after Live, the off check too. */
export const RECOVERY_READY_MESSAGE = "JIG_SW_RECOVERY_READY";

/** Sent by the worker after it verified off and removed the saved worker state. */
export const WORKER_OFF_MESSAGE = "JIG_SW_OFF";

/** Response header sent on `/sw.js` when the Hub switches the worker off. */
export const SERVICE_WORKER_OFF_HEADER = "x-jig-service-worker";

/** Response header sent on `viewer.hello` naming the served build or `"off"`. */
export const RELAY_BUILD_HEADER = "x-jig-dashboard-build";

/** Parses `X-Jig-Dashboard-Build` into a validated build name or `"off"`. */
export function parseServedRelayBuild(
  value: string | null | undefined,
): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  if (trimmed.toLowerCase() === "off") return "off";
  return isRelayBuildCache(trimmed) ? trimmed : undefined;
}

/** Minimal static HTML returned only when a navigation request cannot reach the Hub. */
export const OFFLINE_NAVIGATION_HTML = [
  "<!doctype html>",
  '<html lang="en">',
  "<head>",
  '<meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">',
  '<meta name="referrer" content="no-referrer">',
  '<meta http-equiv="refresh" content="3">',
  "<title>Jig · Offline</title>",
  "<style>",
  ":root{color-scheme:light dark}",
  "body{margin:0;min-height:100dvh;display:grid;place-items:center;padding:calc(24px + env(safe-area-inset-top,0px)) max(24px,env(safe-area-inset-right,0px)) calc(24px + env(safe-area-inset-bottom,0px)) max(24px,env(safe-area-inset-left,0px));font:400 16px/1.5 system-ui,-apple-system,sans-serif;background:Canvas;color:CanvasText}",
  "main{max-width:420px;padding:20px;border:1px solid GrayText;border-radius:12px}",
  "h1{margin:0 0 8px;font-size:20px}",
  "p{margin:0 0 16px;opacity:.85}",
  "a{display:inline-block;padding:10px 16px;border:1px solid GrayText;border-radius:8px;color:inherit;text-decoration:none;font-weight:600}",
  "</style>",
  "</head>",
  "<body><main>",
  "<h1>Can&#39;t reach Jig</h1>",
  "<p>No connection right now. This page will try again automatically.</p>",
  '<a href="">Reload</a>',
  "</main></body>",
  "</html>",
  "",
].join("\n");

export const HUB_UNREACHABLE_HTML = OFFLINE_NAVIGATION_HTML.replace(
  "No connection right now.",
  "Jig is slow or unavailable.",
);

/** Whether `pathname` is a content-hashed immutable static asset path. */
function isHashedStaticAsset(pathname: string): boolean {
  return !pathname.includes("..") && HASHED_ASSET_PATH.test(pathname);
}

/** Whether the service worker may cache a request for `url`. */
export function shouldCacheAsset(
  url: URL,
  method: string,
  sameOrigin: string,
): boolean {
  if (method !== "GET") return false;
  if (url.origin !== sameOrigin) return false;
  if (url.search !== "") return false;
  return STATIC_ICON_SET.has(url.pathname) || isHashedStaticAsset(url.pathname);
}

/** Whether a network response for an allowlisted static asset is safe to write into Cache Storage. */
export function shouldStoreResponse(
  url: URL,
  response: {
    status: number;
    type?: string;
    headers: Pick<Headers, "get">;
  },
): boolean {
  if (response.status !== 200) return false;
  if (
    response.type !== undefined &&
    response.type !== "basic" &&
    response.type !== "default"
  )
    return false;
  if (response.headers.get(CACHEABLE_HEADER) !== CACHEABLE_VALUE) return false;
  const directives = (response.headers.get("cache-control") ?? "")
    .toLowerCase()
    .split(",")
    .map((part) => part.trim());
  if (directives.includes("no-store")) return false;
  if (isHashedStaticAsset(url.pathname) && !directives.includes("immutable"))
    return false;
  return true;
}

/**
 * Whether an upstream navigation answer means the Hub is unreachable and
 * should be replaced by the plain offline page (never replacing auth or HTML).
 */
export function shouldServeOfflineNavigation(response: {
  status: number;
  type?: string;
  headers: Pick<Headers, "get">;
}): boolean {
  if (response.type === "opaqueredirect") return false;
  if (
    response.status !== 502 &&
    response.status !== 503 &&
    response.status !== 504
  )
    return false;
  const contentType = (
    response.headers.get("content-type") ?? ""
  ).toLowerCase();
  return !contentType.includes("text/html");
}

/**
 * Whether the current browser environment may register `/sw.js`.
 * Token-gated URLs (`?token=...`) never register a worker so secret query
 * tokens stay out of home-screen installs and worker scopes.
 */
export function canRegisterServiceWorker(env: {
  isSecureContext: boolean;
  search: string;
  hasServiceWorker: boolean;
}): boolean {
  if (!env.isSecureContext || !env.hasServiceWorker) return false;
  return !new URLSearchParams(env.search).has("token");
}

/** Push notices can open the dashboard shell and its notification views. */
export function resolvePushClickUrl(
  rawPath: unknown,
  sameOrigin: string,
): string {
  const fallback = new URL("/", sameOrigin).href;
  if (!isSafePushTargetPath(rawPath)) return fallback;
  if (
    rawPath !== QUESTIONS_PATH &&
    rawPath !== TASKS_PATH &&
    !/^\/#(?:health|inbox|merge|work)(?:\/[A-Za-z0-9._%:-]+)?$/.test(rawPath)
  )
    return fallback;
  return new URL(rawPath, fallback).href;
}
