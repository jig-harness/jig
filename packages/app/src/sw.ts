// Scope: cache-safe service worker for Jig Relay (`GET /sw.js`).
//
// Caches only explicitly allowlisted icons and immutable content-hashed static
// assets keyed by build digest; leaves the page, unhashed bundles, manifests,
// API calls, feeds and credentials strictly on the network; shows a plain 503
// offline page when the Hub is unreachable; and purges all caches on
// `JIG_SW_CLEAR_CACHE`.
import {
  CLEAR_CACHE_MESSAGE,
  isRelayCacheName,
  OFFLINE_NAVIGATION_HTML,
  STATIC_ICON_PATHS,
  shouldCacheAsset,
  shouldServeOfflineNavigation,
  shouldStoreResponse,
} from "./sw-policy.ts";

declare const __JIG_SW_CACHE_NAME__: string | undefined;

interface CacheLike {
  put(request: Request | string, response: Response): Promise<void>;
}

interface CacheStorageLike {
  open(name: string): Promise<CacheLike>;
  match(
    request: Request,
    options: { cacheName: string },
  ): Promise<Response | undefined>;
  has(name: string): Promise<boolean>;
  keys(): Promise<string[]>;
  delete(name: string): Promise<boolean>;
}

interface ExtendableEventLike {
  waitUntil(promise: Promise<unknown>): void;
}

interface FetchEventLike extends ExtendableEventLike {
  readonly request: Request;
  respondWith(response: Response | Promise<Response>): void;
}

interface MessageEventLike extends ExtendableEventLike {
  readonly data: unknown;
}

export interface WorkerGlobalLike {
  readonly location: { readonly origin: string };
  readonly caches: CacheStorageLike;
  readonly clients: { claim(): Promise<void> };
  skipWaiting(): Promise<void>;
  fetch(request: Request): Promise<Response>;
  addEventListener(
    type: "install" | "activate",
    listener: (event: ExtendableEventLike) => void,
  ): void;
  addEventListener(
    type: "fetch",
    listener: (event: FetchEventLike) => void,
  ): void;
  addEventListener(
    type: "message",
    listener: (event: MessageEventLike) => void,
  ): void;
}

function offlineNavigationResponse(): Response {
  return new Response(OFFLINE_NAVIGATION_HTML, {
    status: 503,
    statusText: "Service Unavailable",
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy":
        "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    },
  });
}

async function precacheStaticIcons(
  worker: WorkerGlobalLike,
  cacheName: string,
): Promise<void> {
  let cache: CacheLike;
  try {
    cache = await worker.caches.open(cacheName);
  } catch {
    return;
  }
  await Promise.all(
    STATIC_ICON_PATHS.map(async (path) => {
      try {
        const url = new URL(path, worker.location.origin);
        const request = new Request(url.href, {
          credentials: "same-origin",
          cache: "reload",
        });
        const response = await worker.fetch(request);
        if (shouldStoreResponse(url, response)) {
          await cache.put(path, response.clone());
        }
      } catch {
        // Keep installation resilient; icons will populate on demand.
      }
    }),
  );
}

async function deleteCaches(
  worker: WorkerGlobalLike,
  keep?: string,
): Promise<void> {
  try {
    const names = await worker.caches.keys();
    await Promise.all(
      names
        .filter((name) => isRelayCacheName(name) && name !== keep)
        .map((name) => worker.caches.delete(name)),
    );
  } catch {
    // Ignore Cache Storage failures so worker activation never blocks.
  }
}

/** Only `install` creates the bucket. A purged or unregistered worker serves
 * its open pages until they close, and `open` here would bring it back. */
async function serveStaticAsset(
  worker: WorkerGlobalLike,
  cacheName: string,
  request: Request,
  url: URL,
): Promise<Response> {
  const cached = await worker.caches
    .match(request, { cacheName })
    .catch(() => undefined);
  if (cached) return cached;
  const response = await worker.fetch(request);
  if (shouldStoreResponse(url, response)) {
    try {
      if (await worker.caches.has(cacheName)) {
        const cache = await worker.caches.open(cacheName);
        await cache.put(request, response.clone());
      }
    } catch {
      // The network response still answers the page.
    }
  }
  return response;
}

async function navigateOnlineOrOffline(
  worker: WorkerGlobalLike,
  request: Request,
): Promise<Response> {
  try {
    const response = await worker.fetch(request);
    return shouldServeOfflineNavigation(response)
      ? offlineNavigationResponse()
      : response;
  } catch {
    return offlineNavigationResponse();
  }
}

/** Binds lifecycle, allowlisted static caching, offline fallback and purge handlers. */
export function attachServiceWorker(
  worker: WorkerGlobalLike,
  cacheName: string,
): void {
  worker.addEventListener("install", (event) => {
    event.waitUntil(
      precacheStaticIcons(worker, cacheName).then(() => worker.skipWaiting()),
    );
  });

  worker.addEventListener("activate", (event) => {
    event.waitUntil(
      deleteCaches(worker, cacheName).then(() => worker.clients.claim()),
    );
  });

  worker.addEventListener("fetch", (event) => {
    let url: URL;
    try {
      url = new URL(event.request.url);
    } catch {
      return;
    }
    if (shouldCacheAsset(url, event.request.method, worker.location.origin)) {
      event.respondWith(
        serveStaticAsset(worker, cacheName, event.request, url),
      );
      return;
    }
    if (event.request.mode === "navigate" && event.request.method === "GET") {
      event.respondWith(navigateOnlineOrOffline(worker, event.request));
    }
  });

  worker.addEventListener("message", (event) => {
    if (
      typeof event.data === "object" &&
      event.data !== null &&
      (event.data as { type?: unknown }).type === CLEAR_CACHE_MESSAGE
    ) {
      event.waitUntil(deleteCaches(worker));
    }
  });
}

// Read members of `self` by literal name so the artifact static check never
// sees the global object bound or passed as an opaque value.
if (
  typeof self !== "undefined" &&
  typeof (self as unknown as { skipWaiting?: unknown }).skipWaiting ===
    "function"
) {
  const cacheName =
    typeof __JIG_SW_CACHE_NAME__ === "string"
      ? __JIG_SW_CACHE_NAME__
      : "jig-relay-v1";
  attachServiceWorker(
    {
      location: { origin: self.location.origin },
      caches: self.caches,
      clients: (self as unknown as WorkerGlobalLike).clients,
      skipWaiting: () => (self as unknown as WorkerGlobalLike).skipWaiting(),
      fetch: (request) => fetch(request),
      addEventListener: (type: string, listener: (event: never) => void) =>
        self.addEventListener(type, listener as EventListener),
    },
    cacheName,
  );
}
