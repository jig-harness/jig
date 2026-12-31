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
  questionNotice,
  TASKS_PATH,
  taskNotice,
} from "@jig/protocol/web-push";
import { applyAppBadge, type AppBadgeHost } from "./ready-badge.ts";
import {
  BUILD_QUERY_MESSAGE,
  RECOVERY_READY_MESSAGE,
  CLEAR_CACHE_MESSAGE,
  HUB_UNREACHABLE_HTML,
  isRelayBuildCache,
  isRelayCacheName,
  OFFLINE_NAVIGATION_HTML,
  resolvePushClickUrl,
  SERVICE_WORKER_OFF_HEADER,
  SKIP_WAITING_MESSAGE,
  STATIC_ICON_PATHS,
  WORKER_OFF_MESSAGE,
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

interface StaticRouteRuleLike {
  readonly condition: { readonly requestMethod?: string };
  readonly source: "network";
}

interface InstallEventLike extends ExtendableEventLike {
  addRoutes?(rules: readonly StaticRouteRuleLike[]): Promise<void>;
}

interface FetchEventLike extends ExtendableEventLike {
  readonly request: Request;
  readonly resultingClientId?: string;
  respondWith(response: Response | Promise<Response>): void;
}

interface MessagePortLike {
  postMessage(message: unknown): void;
}

interface MessageEventLike extends ExtendableEventLike {
  readonly data: unknown;
  readonly ports?: readonly MessagePortLike[];
  readonly source?: { readonly id?: string } | null;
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
  readonly id?: string;
  readonly url: string;
  focus(): Promise<unknown>;
  navigate?(url: string): Promise<unknown>;
  postMessage?(message: unknown): void;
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
    type: "install",
    listener: (event: InstallEventLike) => void,
  ): void;
  addEventListener(
    type: "activate",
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

const PUSH_TITLES: Record<Exclude<PushEventKind, "topic-questions">, string> = {
  "need-parked": "Decision waits for you",
  "pr-ready": "Ready to merge",
  "followup-failed": "Follow-up failed",
  "publication-waiting": "Result waits for approval",
  "token-renewal": "Source token alarm",
  "reviewer-silent": "A reviewer stopped reporting",
};

function notificationCopy(
  payload: PushNotificationPayload,
  target: URL,
): { readonly title: string; readonly body: string } {
  if (payload.kind === "topic-questions")
    return payload.questions
      ? payload.path === TASKS_PATH
        ? taskNotice(payload.questions)
        : questionNotice(payload.questions)
      : { title: "Questions wait for you", body: "Open Jig to read them." };
  if (payload.kind === "reviewer-silent")
    return {
      title: PUSH_TITLES[payload.kind],
      body: "Open Jig Health to see what is waiting.",
    };
  if (payload.kind === "token-renewal") {
    return payload.alert === "clear"
      ? {
          title: "Source token recovered",
          body: "The token works again.",
        }
      : {
          title: "Source token alarm",
          body: "Open Jig Health to see which token needs attention.",
        };
  }
  return {
    title: target.hash.includes("/")
      ? PUSH_TITLES[payload.kind]
      : "Work needs your attention",
    body: "Open Jig to review.",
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

const SKIP_RETRY_MS = 250;
const MAX_SKIP_RETRIES = 20;
const RECOVERY_CLIENT_POLL_MS = 25;
const RECOVERY_CLIENT_ATTEMPTS = 80;
const RECOVERY_NAVIGATE_ATTEMPTS = 5;

function unrefTimer(timer: ReturnType<typeof setInterval>): void {
  if (typeof timer === "object" && timer !== null && "unref" in timer) {
    (timer as { unref(): void }).unref();
  }
}

interface OpeningPage {
  pageReloads: boolean;
}

/** Binds lifecycle, allowlisted static caching, offline fallback and purge handlers. */
export function attachServiceWorker(
  worker: WorkerGlobalLike,
  cacheName: string,
  files?: ShellFiles,
  skipRetryMs = SKIP_RETRY_MS,
): void {
  const openingPages = new Map<string, OpeningPage>();
  let activated = false;
  let retryTimer: ReturnType<typeof setInterval> | undefined;
  const stopSkipRetries = () => {
    if (retryTimer !== undefined) {
      clearInterval(retryTimer);
      retryTimer = undefined;
    }
  };
  const scheduleSkipRetries = () => {
    if (activated || retryTimer !== undefined || skipRetryMs <= 0) return;
    let remaining = MAX_SKIP_RETRIES;
    retryTimer = setInterval(() => {
      if (activated || remaining <= 0) {
        stopSkipRetries();
        return;
      }
      remaining -= 1;
      void worker.skipWaiting().catch(() => undefined);
    }, skipRetryMs);
    unrefTimer(retryTimer);
  };

  worker.addEventListener("install", (event) => {
    // Best-effort progressive enhancement: browsers without Static Routing or
    // that reject the rule still activate via the self-nudge and page watchers.
    const bypassPosts =
      files && typeof event.addRoutes === "function"
        ? Promise.resolve(
            event.addRoutes([
              { condition: { requestMethod: "POST" }, source: "network" },
            ]),
          ).catch(() => undefined)
        : Promise.resolve();
    event.waitUntil(
      Promise.all([
        bypassPosts,
        files
          ? installBuild(worker, cacheName, files)
          : precacheStaticIcons(worker, cacheName),
      ]).then(async () => {
        await worker.skipWaiting();
        scheduleSkipRetries();
      }),
    );
  });

  worker.addEventListener("activate", (event) => {
    activated = true;
    stopSkipRetries();
    event.waitUntil(activate(worker, cacheName, files !== undefined));
  });

  worker.addEventListener("fetch", (event) => {
    const url = new URL(event.request.url);
    if (url.origin !== worker.location.origin || event.request.method !== "GET")
      return;
    if (event.request.mode === "navigate") {
      navigate(worker, event, url, openingPages, files ? cacheName : undefined);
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
    const message =
      typeof event.data === "object" && event.data !== null
        ? (event.data as { type?: unknown; reloadOnly?: unknown })
        : undefined;
    const type = message?.type;
    if (type === CLEAR_CACHE_MESSAGE) {
      event.waitUntil(deleteCaches(worker, [], true));
    } else if (type === SKIP_WAITING_MESSAGE) {
      event.waitUntil(worker.skipWaiting());
    } else if (type === BUILD_QUERY_MESSAGE) {
      event.ports?.[0]?.postMessage({ build: cacheName });
    } else if (type === RECOVERY_READY_MESSAGE) {
      const id = event.source?.id;
      if (!id) return;
      const opening = openingPages.get(id);
      if (opening && message?.reloadOnly === true) opening.pageReloads = true;
      else openingPages.delete(id);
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
  openingPages: Map<string, OpeningPage>,
  build?: string,
) {
  if (url.searchParams.has("token")) return;
  const cached = build && isDashboardPage(url);
  if (cached) {
    const id = event.resultingClientId;
    const opening: OpeningPage = { pageReloads: false };
    if (id) openingPages.set(id, opening);
    const mayRecover = () => !id || openingPages.get(id) === opening;
    event.waitUntil(
      checkRecovery(worker, id, opening, mayRecover)
        .catch(() => undefined)
        .finally(() => {
          if (id && mayRecover()) openingPages.delete(id);
        }),
    );
  }
  event.respondWith(
    openNavigation(worker, event.request, cached ? build : undefined),
  );
}

function isDashboardPage(url: URL): boolean {
  return (
    !url.search && (url.pathname === "/" || url.pathname === "/relay.html")
  );
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sameClient(
  landed: unknown,
  id: string | undefined,
): WindowClientLike | undefined {
  if (
    id === undefined ||
    typeof landed !== "object" ||
    landed === null ||
    !("id" in landed)
  ) {
    return undefined;
  }
  const client = landed as WindowClientLike;
  return client.id === id ? client : undefined;
}

async function resolveClient(
  worker: WorkerGlobalLike,
  id: string | undefined,
): Promise<WindowClientLike | undefined> {
  if (!id || !worker.clients.get) return undefined;
  for (let attempt = 0; attempt < RECOVERY_CLIENT_ATTEMPTS; attempt++) {
    const page = await worker.clients.get(id);
    if (page) return page;
    await pause(RECOVERY_CLIENT_POLL_MS);
  }
  return undefined;
}

async function reopenFromNetwork(
  page: WindowClientLike,
  origin: string,
  id: string | undefined,
  mayRecover: () => boolean,
): Promise<void> {
  let current: WindowClientLike | undefined = page;
  for (
    let attempt = 0;
    mayRecover() && attempt < RECOVERY_NAVIGATE_ATTEMPTS;
    attempt++
  ) {
    if (
      !current?.navigate ||
      !sameOriginClient(current, origin) ||
      !isDashboardPage(new URL(current.url))
    ) {
      return;
    }
    let landed: unknown;
    try {
      landed = await current.navigate(current.url);
    } catch {
      await pause(50 * (attempt + 1));
      continue;
    }
    const repeated = sameClient(landed, id);
    if (!repeated) return;
    current = repeated;
    // Wait for the initial cached navigation to finish committing before retrying.
    await pause(50 * (attempt + 1));
  }
}

/** Recovery needs only the server's answer, even with no working page script
 * and no successful browser worker update. A server that has no worker (an
 * older Hub or front) switches it off too: the browser alone would keep it.
 * The cached navigation keeps going. */
async function checkRecovery(
  worker: WorkerGlobalLike,
  id: string | undefined,
  opening: OpeningPage,
  mayRecover: () => boolean,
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
  if (!disabled || !mayRecover()) return;
  // A browser that names no page opens the network's one the next time.
  const page = id ? await worker.clients.get?.(id) : undefined;
  if (!mayRecover()) return;
  await deleteCaches(worker);
  await registration.unregister();
  const target = page ?? (await resolveClient(worker, id));
  if (!target || !mayRecover()) return;
  if (opening.pageReloads && target.postMessage) {
    target.postMessage({ type: WORKER_OFF_MESSAGE });
    return;
  }
  await reopenFromNetwork(target, worker.location.origin, id, mayRecover);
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
