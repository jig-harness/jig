// Scope: cache-safe service worker for Jig Relay (`GET /sw.js`).
//
// Installs the public dashboard build and allowlisted static assets.
// Leaves API calls, feeds and credentials on the network; shows a plain 503
// offline page when the Hub is unreachable; purges all caches on
// `JIG_SW_CLEAR_CACHE`; and handles Web Push notices and read-only click
// navigation strictly within this dashboard's origin.
import {
  parsePushNotificationPayload,
  type PushEventKind,
  type PushNotificationPayload,
} from "@jig/protocol/web-push";
import { applyAppBadge, type AppBadgeHost } from "./ready-badge.ts";
import {
  CLEAR_CACHE_MESSAGE,
  HUB_UNREACHABLE_HTML,
  isRelayBuildCache,
  isRelayCacheName,
  OFFLINE_NAVIGATION_HTML,
  resolvePushClickUrl,
  SERVICE_WORKER_OFF_HEADER,
  STATIC_ICON_PATHS,
  shouldCacheAsset,
  shouldServeOfflineNavigation,
  shouldStoreResponse,
} from "./sw-policy.ts";
import {
  DeviceStorageRefused,
  installShell,
  savedAsset,
  savedShell,
  shellAsset,
  type ShellFiles,
} from "./sw-shell.ts";

declare const __JIG_SW_CACHE_NAME__: string | undefined;
declare const __JIG_SW_SHELL_FILES__: ShellFiles | undefined;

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
  readonly resultingClientId?: string;
  respondWith(response: Response | Promise<Response>): void;
}

interface MessageEventLike extends ExtendableEventLike {
  readonly data: unknown;
}

interface PushMessageDataLike {
  json?(): unknown;
  text?(): string;
}

interface PushEventLike extends ExtendableEventLike {
  readonly data?: PushMessageDataLike | null;
}

interface NotificationOptionsLike {
  readonly body?: string;
  readonly tag?: string;
  readonly icon?: string;
  readonly badge?: string;
  readonly data?: unknown;
}

interface NotificationLike {
  readonly data?: unknown;
  close(): void;
}

interface NotificationClickEventLike extends ExtendableEventLike {
  readonly notification: NotificationLike;
}

interface WindowClientLike {
  readonly url: string;
  focus(): Promise<unknown>;
  navigate?(url: string): Promise<unknown>;
}

interface ClientsLike {
  claim(): Promise<void>;
  get?(id: string): Promise<WindowClientLike | undefined>;
  matchAll?(options?: {
    readonly type?: string;
    readonly includeUncontrolled?: boolean;
  }): Promise<readonly WindowClientLike[]>;
  openWindow?(url: string): Promise<unknown>;
}

interface RegistrationLike {
  unregister?(): Promise<boolean>;
  showNotification(
    title: string,
    options?: NotificationOptionsLike,
  ): Promise<void>;
}

export interface WorkerGlobalLike {
  readonly location: { readonly origin: string };
  readonly caches: CacheStorageLike;
  readonly clients: ClientsLike;
  readonly registration?: RegistrationLike;
  readonly navigator?: AppBadgeHost;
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
  addEventListener(
    type: "push",
    listener: (event: PushEventLike) => void,
  ): void;
  addEventListener(
    type: "notificationclick",
    listener: (event: NotificationClickEventLike) => void,
  ): void;
}

function offlineNavigationResponse(frontAnswered: boolean): Response {
  return new Response(
    frontAnswered ? HUB_UNREACHABLE_HTML : OFFLINE_NAVIGATION_HTML,
    {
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
    },
  );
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
  keep: readonly string[] = [],
  keepBuilds = false,
): Promise<void> {
  try {
    const names = await worker.caches.keys();
    await Promise.all(
      names
        .filter(
          (name) =>
            isRelayCacheName(name) &&
            !keep.includes(name) &&
            !(keepBuilds && isRelayBuildCache(name)),
        )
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
      ? offlineNavigationResponse(true)
      : response;
  } catch {
    return offlineNavigationResponse(false);
  }
}

function readPushPayload(data: PushMessageDataLike | null | undefined) {
  if (!data) return undefined;
  let raw: unknown;
  try {
    if (typeof data.json === "function") {
      raw = data.json();
    } else if (typeof data.text === "function") {
      raw = JSON.parse(data.text());
    }
  } catch (error) {
    void error;
  }
  return raw === undefined ? undefined : parsePushNotificationPayload(raw);
}

const PUSH_TITLES: Record<PushEventKind, string> = {
  "need-parked": "Decision waits for you",
  "pr-ready": "Ready to merge",
  "followup-failed": "Follow-up failed",
  "publication-waiting": "Result waits for approval",
  "token-renewal": "GitHub token renewal alarm",
};

function notificationCopy(
  payload: PushNotificationPayload,
  target: URL,
): { readonly title: string; readonly body: string } {
  if (payload.kind === "token-renewal") {
    return payload.alert === "clear"
      ? {
          title: "GitHub token renewal recovered",
          body: "GitHub token renewal is working again.",
        }
      : {
          title: "GitHub token renewal alarm",
          body: "Open Relay Health to check token renewal.",
        };
  }
  return {
    title: target.hash.includes("/")
      ? PUSH_TITLES[payload.kind]
      : "Work needs your attention",
    body: "Open Relay to review.",
  };
}

async function handlePushEvent(
  worker: WorkerGlobalLike,
  event: PushEventLike,
): Promise<void> {
  const payload = readPushPayload(event.data);
  if (!payload) return;
  const target = new URL(
    resolvePushClickUrl(payload.path, worker.location.origin),
  );
  const { title, body } = notificationCopy(payload, target);
  const tasks: Promise<unknown>[] = [];
  if (worker.registration) {
    tasks.push(
      worker.registration
        .showNotification(title, {
          body,
          tag: payload.tag,
          icon: "/icon-192.png",
          badge: "/icon-192.png",
          data: { path: `/${target.hash}` },
        })
        .catch(() => undefined),
    );
  }
  if (typeof payload.readyCount === "number") {
    tasks.push(applyAppBadge(worker.navigator, payload.readyCount));
  }
  await Promise.all(tasks);
}

function sameOriginClient(client: WindowClientLike, origin: string): boolean {
  return URL.canParse(client.url) && new URL(client.url).origin === origin;
}

async function tryFocusClient(
  client: WindowClientLike,
  targetUrl: string,
): Promise<boolean> {
  let focused = false;
  try {
    if (client.url !== targetUrl) {
      if (typeof client.navigate !== "function") return false;
      const navigated = await client.navigate(targetUrl);
      if (navigated === null) return false;
    }
    await client.focus();
    focused = true;
  } catch (error) {
    void error;
  }
  return focused;
}

function readClickPath(data: unknown): unknown {
  if (typeof data !== "object" || data === null) return undefined;
  return (data as { path?: unknown }).path;
}

async function focusExistingWindow(
  worker: WorkerGlobalLike,
  targetUrl: string,
): Promise<boolean> {
  if (!worker.clients.matchAll) return false;
  const existing = await worker.clients.matchAll({
    type: "window",
    includeUncontrolled: true,
  });
  for (const entry of existing) {
    if (!sameOriginClient(entry, worker.location.origin)) continue;
    if (await tryFocusClient(entry, targetUrl)) return true;
  }
  return false;
}

async function handleNotificationClick(
  worker: WorkerGlobalLike,
  event: NotificationClickEventLike,
): Promise<void> {
  event.notification.close();
  const targetUrl = resolvePushClickUrl(
    readClickPath(event.notification.data),
    worker.location.origin,
  );
  try {
    if (await focusExistingWindow(worker, targetUrl)) return;
    if (typeof worker.clients.openWindow === "function") {
      await worker.clients.openWindow(targetUrl);
    }
  } catch {
    // Click navigation is best-effort and never throws into the worker runtime.
  }
}

/** Binds lifecycle, allowlisted static caching, offline fallback and purge handlers. */
export function attachServiceWorker(
  worker: WorkerGlobalLike,
  cacheName: string,
  files?: ShellFiles,
): void {
  worker.addEventListener("install", (event) => {
    event.waitUntil(
      (files
        ? installBuild(worker, cacheName, files)
        : precacheStaticIcons(worker, cacheName)
      ).then(() => worker.skipWaiting()),
    );
  });

  worker.addEventListener("activate", (event) => {
    event.waitUntil(activate(worker, cacheName, files !== undefined));
  });

  worker.addEventListener("fetch", (event) => {
    const url = new URL(event.request.url);
    if (url.origin !== worker.location.origin || event.request.method !== "GET")
      return;
    if (event.request.mode === "navigate") {
      navigate(worker, event, url, files ? cacheName : undefined);
      return;
    }
    const build = shellAsset(url);
    if (files && build) {
      event.respondWith(
        savedAsset(worker, event.request, build, cacheName, files),
      );
      return;
    }
    if (
      !files &&
      shouldCacheAsset(url, event.request.method, worker.location.origin)
    ) {
      event.respondWith(
        serveStaticAsset(worker, cacheName, event.request, url),
      );
      return;
    }
  });

  worker.addEventListener("message", (event) => {
    if (
      typeof event.data === "object" &&
      event.data !== null &&
      (event.data as { type?: unknown }).type === CLEAR_CACHE_MESSAGE
    ) {
      event.waitUntil(deleteCaches(worker, [], true));
    }
  });

  worker.addEventListener("push", (event) => {
    event.waitUntil(handlePushEvent(worker, event));
  });

  worker.addEventListener("notificationclick", (event) => {
    event.waitUntil(handleNotificationClick(worker, event));
  });
}

/** A device with no room for the new build must not stay on the old one: with
 * no build kept, the next opening takes the page from the Hub. */
async function installBuild(
  worker: WorkerGlobalLike,
  build: string,
  files: ShellFiles,
): Promise<void> {
  try {
    await installShell(worker, build, files);
  } catch (error) {
    if (error instanceof DeviceStorageRefused) await deleteCaches(worker);
    throw error;
  }
}

function navigate(
  worker: WorkerGlobalLike,
  event: FetchEventLike,
  url: URL,
  build?: string,
) {
  if (url.searchParams.has("token")) return;
  const cached = build && isDashboardPage(url);
  if (cached)
    event.waitUntil(
      checkRecovery(worker, event.resultingClientId).catch(() => undefined),
    );
  event.respondWith(
    openNavigation(worker, event.request, cached ? build : undefined),
  );
}

function isDashboardPage(url: URL): boolean {
  return (
    !url.search && (url.pathname === "/" || url.pathname === "/relay.html")
  );
}

/** Recovery needs only the server's answer, even with no working page script
 * and no successful browser worker update. A server that has no worker (an
 * older Hub or front) switches it off too: the browser alone would keep it.
 * The cached navigation keeps going. */
async function checkRecovery(
  worker: WorkerGlobalLike,
  id: string | undefined,
): Promise<void> {
  const registration = worker.registration;
  if (!registration?.unregister) return;
  const response = await worker.fetch(
    new Request(new URL("/sw.js", worker.location.origin), {
      cache: "no-store",
      credentials: "same-origin",
      redirect: "error",
      signal: AbortSignal.timeout(6_000),
    }),
  );
  const disabled =
    response.status === 404 ||
    (response.ok && response.headers.get(SERVICE_WORKER_OFF_HEADER) === "off");
  await response.body?.cancel();
  if (!disabled) return;
  // A browser that names no page opens the network's one the next time.
  const page = id ? await worker.clients.get?.(id) : undefined;
  await deleteCaches(worker);
  await registration.unregister();
  if (!page || !sameOriginClient(page, worker.location.origin)) return;
  if (isDashboardPage(new URL(page.url))) await page.navigate?.(page.url);
}

async function activate(
  worker: WorkerGlobalLike,
  cacheName: string,
  shell: boolean,
) {
  const names = shell ? await worker.caches.keys().catch(() => []) : [];
  // A page handed out just before activation may still be loading its files.
  const candidates = names.filter(
    (name) => isRelayBuildCache(name) && name !== cacheName,
  );
  const complete = await Promise.all(
    candidates.map((name) => savedShell(worker, name)),
  );
  const prior = candidates[complete.findLastIndex(Boolean)];
  await deleteCaches(worker, prior ? [cacheName, prior] : [cacheName]);
  await worker.clients.claim();
}

async function openNavigation(
  worker: WorkerGlobalLike,
  request: Request,
  build?: string,
) {
  const page = build ? await savedShell(worker, build) : undefined;
  return page ?? navigateOnlineOrOffline(worker, request);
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
      ...((self as unknown as WorkerGlobalLike).registration
        ? { registration: (self as unknown as WorkerGlobalLike).registration }
        : {}),
      ...(typeof navigator !== "undefined"
        ? { navigator: navigator as unknown as AppBadgeHost }
        : {}),
      skipWaiting: () => (self as unknown as WorkerGlobalLike).skipWaiting(),
      fetch: (request) => fetch(request),
      addEventListener: (type: string, listener: (event: never) => void) =>
        self.addEventListener(type, listener as EventListener),
    },
    cacheName,
    typeof __JIG_SW_SHELL_FILES__ === "undefined"
      ? undefined
      : __JIG_SW_SHELL_FILES__,
  );
}
