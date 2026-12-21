/**
 * Cache-safe service worker for the Jig dashboard (`GET /sw.js`).
 *
 * Caches only explicitly allowlisted static icon assets keyed by build digest,
 * leaves every authenticated and dynamic request on the network, provides a
 * static offline fallback for failed navigations, purges all caches on
 * `JIG_SW_CLEAR_CACHE`, and routes validated Web Push clicks safely.
 */
import {
  CLEAR_CACHE_MESSAGE,
  OFFLINE_NAVIGATION_HTML,
  STATIC_SHELL_PATHS,
  safeNotificationPath,
  shouldCacheAsset,
  shouldStoreResponse,
} from "./sw-policy.ts";

interface ExtendableEventLike extends Event {
  waitUntil(promise: Promise<unknown>): void;
}

interface FetchEventLike extends ExtendableEventLike {
  readonly request: Request;
  respondWith(response: Response | Promise<Response>): void;
}

interface MessageEventLike extends ExtendableEventLike {
  readonly data: unknown;
}

interface PushMessageDataLike {
  json(): unknown;
}

interface PushEventLike extends ExtendableEventLike {
  readonly data: PushMessageDataLike | null;
}

interface NotificationLike {
  readonly data: unknown;
  close(): void;
}

interface NotificationEventLike extends ExtendableEventLike {
  readonly notification: NotificationLike;
}

interface WindowClientLike {
  readonly url: string;
  focus(): Promise<WindowClientLike>;
  navigate?(url: string): Promise<WindowClientLike | null>;
}

interface ClientsLike {
  claim(): Promise<void>;
  matchAll(options: {
    type: "window";
    includeUncontrolled?: boolean;
  }): Promise<readonly WindowClientLike[]>;
  openWindow(url: string): Promise<WindowClientLike | null>;
}

interface RegistrationLike {
  showNotification(
    title: string,
    options?: {
      body?: string;
      icon?: string;
      tag?: string;
      data?: { url: string };
    },
  ): Promise<void>;
}

export interface WorkerGlobalLike {
  readonly location: Location;
  readonly caches: CacheStorage;
  readonly clients: ClientsLike;
  readonly registration: RegistrationLike;
  skipWaiting(): Promise<void>;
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
  addEventListener(
    type: "push",
    listener: (event: PushEventLike) => void,
  ): void;
  addEventListener(
    type: "notificationclick",
    listener: (event: NotificationEventLike) => void,
  ): void;
}

function offlineNavigationResponse(): Response {
  return new Response(OFFLINE_NAVIGATION_HTML, {
    status: 503,
    statusText: "Service Unavailable",
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    },
  });
}

async function precacheStaticIcons(
  worker: WorkerGlobalLike,
  cacheName: string,
): Promise<void> {
  const cache = await worker.caches.open(cacheName);
  await Promise.all(
    STATIC_SHELL_PATHS.map(async (path) => {
      try {
        const request = new Request(path, { credentials: "same-origin" });
        const response = await fetch(request);
        if (shouldStoreResponse(response)) {
          await cache.put(request, response.clone());
        }
      } catch {
        // Ignore transient offline or front errors during best-effort icon warmup.
      }
    }),
  );
}

async function deleteCaches(
  worker: WorkerGlobalLike,
  keep?: string,
): Promise<void> {
  const names = await worker.caches.keys();
  await Promise.all(
    names
      .filter((name) => name !== keep)
      .map((name) => worker.caches.delete(name)),
  );
}

async function serveStaticAsset(
  worker: WorkerGlobalLike,
  cacheName: string,
  request: Request,
): Promise<Response> {
  const cache = await worker.caches.open(cacheName);
  const cached = await cache.match(request);
  if (cached !== undefined) return cached;
  const response = await fetch(request);
  if (shouldStoreResponse(response)) {
    await cache.put(request, response.clone());
  }
  return response;
}

function boundedText(value: unknown, max: number, fallback: string): string {
  return typeof value === "string" && value.trim().length > 0
    ? value.slice(0, max)
    : fallback;
}

function parsePushPayload(
  event: PushEventLike,
  origin: string,
): {
  title: string;
  body: string;
  url: string;
  tag: string;
} {
  const fallback = {
    title: "Jig update",
    body: "Open Jig to inspect current work.",
    url: "/",
    tag: "jig-update",
  };
  if (event.data === null) return fallback;
  try {
    const raw = event.data.json();
    if (typeof raw !== "object" || raw === null) return fallback;
    const record = raw as Record<string, unknown>;
    return {
      title: boundedText(record.title, 120, fallback.title),
      body: boundedText(record.body, 240, fallback.body),
      url: safeNotificationPath(record.url, origin),
      tag: boundedText(record.tag, 80, fallback.tag),
    };
  } catch {
    return fallback;
  }
}

async function focusOrOpenWindow(
  worker: WorkerGlobalLike,
  targetUrl: string,
): Promise<void> {
  const windows = await worker.clients.matchAll({
    type: "window",
    includeUncontrolled: true,
  });
  for (const win of windows) {
    try {
      if (new URL(win.url).origin === worker.location.origin) {
        await win.focus();
        if (win.url !== targetUrl && typeof win.navigate === "function") {
          await win.navigate(targetUrl);
        }
        return;
      }
    } catch {
      // Try the next window or open a fresh one.
    }
  }
  await worker.clients.openWindow(targetUrl);
}

/** Binds all lifecycle, cache, revocation and push handlers onto `worker`. */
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
      event.respondWith(serveStaticAsset(worker, cacheName, event.request));
      return;
    }
    if (event.request.mode === "navigate" && event.request.method === "GET") {
      event.respondWith(
        fetch(event.request).catch(() => offlineNavigationResponse()),
      );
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

  worker.addEventListener("push", (event) => {
    const payload = parsePushPayload(event, worker.location.origin);
    event.waitUntil(
      worker.registration.showNotification(payload.title, {
        body: payload.body,
        icon: "/icons/icon-192.png",
        tag: payload.tag,
        data: { url: payload.url },
      }),
    );
  });

  worker.addEventListener("notificationclick", (event) => {
    event.notification.close();
    const data = event.notification.data as
      | { url?: unknown }
      | null
      | undefined;
    const targetPath = safeNotificationPath(data?.url, worker.location.origin);
    const targetUrl = new URL(targetPath, worker.location.origin).href;
    event.waitUntil(focusOrOpenWindow(worker, targetUrl));
  });
}
