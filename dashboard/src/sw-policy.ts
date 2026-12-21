/**
 * Pure cache, registration and notification-routing policy shared by the
 * dashboard's service worker (`sw.ts`) and browser registration helper
 * (`sw-register.ts`).
 *
 * Security invariants:
 * - Only explicitly allowlisted static icon paths may enter Cache Storage.
 * - Authenticated, dynamic, query-bearing, cross-origin, non-GET and
 *   `Cache-Control: no-store` responses are never cached.
 * - Token-gated URLs (`?token=...`) never register a service worker.
 * - Push notification clicks navigate only to validated same-origin relative
 *   paths starting with `/`.
 */

/** Static non-sensitive brand icons that may be cached by build digest. */
export const STATIC_SHELL_PATHS = [
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/icon-maskable-512.png",
  "/icons/apple-touch-icon.png",
] as const;

const STATIC_SHELL_SET: ReadonlySet<string> = new Set(STATIC_SHELL_PATHS);

/** Message sent from the page to purge all Cache Storage buckets on sign-out or revocation. */
export const CLEAR_CACHE_MESSAGE = "JIG_SW_CLEAR_CACHE";

/** Minimal static HTML returned only when a navigation request fails offline. */
export const OFFLINE_NAVIGATION_HTML = [
  "<!doctype html>",
  '<html lang="en">',
  "<head>",
  '<meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">',
  '<meta name="referrer" content="no-referrer">',
  "<title>Jig — Offline</title>",
  "<style>",
  ":root{color-scheme:light dark}",
  "body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;font:400 16px/1.5 system-ui,-apple-system,sans-serif;background:Canvas;color:CanvasText}",
  "main{max-width:420px;padding:20px;border:1px solid GrayText;border-radius:12px}",
  "h1{margin:0 0 8px;font-size:20px}",
  "p{margin:0;opacity:.85}",
  "</style>",
  "</head>",
  "<body><main>",
  "<h1>Can&#39;t reach Jig</h1>",
  "<p>Check your network or private front connection, then reload this page.</p>",
  "</main></body>",
  "</html>",
  "",
].join("\n");

/** Whether the service worker may cache a request for `url`. */
export function shouldCacheAsset(
  url: URL,
  method: string,
  sameOrigin: string,
): boolean {
  if (method !== "GET") return false;
  if (url.origin !== sameOrigin) return false;
  if (url.search !== "") return false;
  return STATIC_SHELL_SET.has(url.pathname);
}

/** Whether a network response for an allowlisted static asset is safe to write into Cache Storage. */
export function shouldStoreResponse(response: {
  ok: boolean;
  type?: string;
  headers: Pick<Headers, "get">;
}): boolean {
  if (!response.ok) return false;
  if (
    response.type !== undefined &&
    response.type !== "basic" &&
    response.type !== "default"
  )
    return false;
  const cc = response.headers.get("cache-control")?.toLowerCase() ?? "";
  return !cc.split(",").some((part) => part.trim() === "no-store");
}

/**
 * Validates a relative target path carried by a push notification.
 * Rejects external origins, protocol-relative paths, backslashes and control
 * characters, falling back to `/`.
 */
export function safeNotificationPath(raw: unknown, sameOrigin: string): string {
  if (typeof raw !== "string" || raw.length === 0) return "/";
  if (!raw.startsWith("/") || raw.startsWith("//") || raw.startsWith("/\\"))
    return "/";
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return "/";
  }
  try {
    const resolved = new URL(raw, sameOrigin);
    if (resolved.origin !== sameOrigin) return "/";
    return `${resolved.pathname}${resolved.search}${resolved.hash}`;
  } catch {
    return "/";
  }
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
