// Scope: browser-side registration, server kill-switch sync, update and
// revocation cache-purge helpers for `/sw.js`.
import {
  CLEAR_CACHE_MESSAGE,
  SERVICE_WORKER_OFF_HEADER,
  canRegisterServiceWorker,
  isRelayBuildCache,
  isRelayCacheName,
} from "./sw-policy.ts";
import { deviceNow } from "./wall-time.ts";

interface ServiceWorkerLike {
  readonly scriptURL?: string;
}

interface ServiceWorkerRegistrationLike {
  readonly active?: ServiceWorkerLike | null;
  readonly waiting?: ServiceWorkerLike | null;
  readonly installing?: ServiceWorkerLike | null;
  unregister(): Promise<boolean>;
  update?(): Promise<unknown>;
}

interface ServiceWorkerContainerLike {
  readonly controller: { postMessage(message: unknown): void } | null;
  register(scriptURL: string, options?: RegistrationOptions): Promise<unknown>;
  getRegistrations(): Promise<readonly ServiceWorkerRegistrationLike[]>;
}

interface CacheStorageClearLike {
  keys(): Promise<string[]>;
  delete(name: string): Promise<boolean>;
}

export interface ServiceWorkerSyncEnv {
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
  readonly serviceWorker: ServiceWorkerContainerLike;
  readonly caches?: CacheStorageClearLike;
}

function isRelayRegistration(
  registration: ServiceWorkerRegistrationLike,
): boolean {
  const workers = [
    registration.active,
    registration.waiting,
    registration.installing,
  ];
  return workers.some(
    (worker) =>
      typeof worker?.scriptURL === "string" &&
      URL.canParse(worker.scriptURL) &&
      new URL(worker.scriptURL).pathname === "/sw.js",
  );
}

async function clearBuckets(
  caches: CacheStorageClearLike | undefined,
  keepBuilds = false,
): Promise<void> {
  if (!caches) return;
  const names = await caches.keys();
  await Promise.all(
    names
      .filter(
        (name) =>
          isRelayCacheName(name) && !(keepBuilds && isRelayBuildCache(name)),
      )
      .map((name) => caches.delete(name)),
  );
}

/**
 * Checks `/sw.js` against the server and either registers it, switches it off
 * permanently when the server sends `X-Jig-Service-Worker: off`, or leaves it
 * absent on older servers that do not serve `/sw.js`.
 */
export async function syncServiceWorker(
  env: ServiceWorkerSyncEnv,
): Promise<void> {
  let response: Response;
  try {
    response = await env.fetch("/sw.js", {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
    });
  } catch {
    return;
  }
  const off =
    response.headers.get(SERVICE_WORKER_OFF_HEADER)?.trim().toLowerCase() ===
    "off";
  if (off) {
    const registrations = await env.serviceWorker
      .getRegistrations()
      .catch(() => [] as readonly ServiceWorkerRegistrationLike[]);
    await Promise.all(
      registrations
        .filter(isRelayRegistration)
        .map((registration) => registration.unregister().catch(() => false)),
    );
    await clearBuckets(env.caches).catch(() => undefined);
    return;
  }
  if (!response.ok) return;
  await env.serviceWorker
    .register("/sw.js", { scope: "/", updateViaCache: "none" })
    .catch(() => undefined);
}

/** A home-screen page can stay in memory for days without a new opening. */
const LONG_ABSENCE_MS = 60 * 60_000;
const ADOPT_MS = 10_000;

const WRITTEN_IN = "textarea, input:not([type=checkbox], [type=radio])";

/** Whether a reload would lose what a person is writing or deciding. */
export function busyHere(page: Pick<Document, "querySelectorAll">): boolean {
  if (page.querySelectorAll("dialog[open]").length > 0) return true;
  return [
    ...page.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
      WRITTEN_IN,
    ),
  ].some(({ value, defaultValue }) => value !== defaultValue);
}

/** Reloads a page whose worker was replaced by a newer release, for a short
 * while after it opened from the device or after a person came back to it.
 * Otherwise the release waits for the next opening. */
function adoptReleases(fromDevice: boolean): void {
  const container = navigator.serviceWorker;
  let own = container.controller;
  let adoptUntilMs = fromDevice ? deviceNow() + ADOPT_MS : 0;
  let hiddenAtMs = deviceNow();
  const adopt = () => {
    // A first worker came with the page it takes over.
    own ??= container.controller;
    if (container.controller === own || deviceNow() > adoptUntilMs) return;
    if (!busyHere(document)) location.reload();
  };
  container.addEventListener("controllerchange", adopt);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      hiddenAtMs = deviceNow();
      return;
    }
    if (deviceNow() - hiddenAtMs < LONG_ABSENCE_MS) return;
    adoptUntilMs = deviceNow() + ADOPT_MS;
    adopt();
    void updateDashboardServiceWorker();
  });
}

/** Syncs `/sw.js` once when the page runs in a tokenless secure context. */
export function registerDashboardServiceWorker(): void {
  if (typeof window === "undefined" || typeof navigator === "undefined") return;
  if (
    !canRegisterServiceWorker({
      isSecureContext: window.isSecureContext,
      search: window.location.search,
      hasServiceWorker: "serviceWorker" in navigator,
    })
  ) {
    return;
  }
  adoptReleases(document.documentElement.hasAttribute("data-device-build"));
  const run = () => {
    void syncServiceWorker({
      fetch: (url, init) => fetch(url, init),
      serviceWorker: navigator.serviceWorker,
      ...(typeof caches !== "undefined" ? { caches } : {}),
    });
  };
  if (document.readyState === "complete") {
    run();
  } else {
    window.addEventListener("load", run, { once: true });
  }
}

/** Asks the browser to check `/sw.js` for a newer Hub release right away. */
export async function updateDashboardServiceWorker(): Promise<void> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator))
    return;
  const registration = await navigator.serviceWorker
    .getRegistration("/")
    .catch(() => undefined);
  await registration?.update().catch(() => undefined);
}

/**
 * Clears transient Relay caches on logout, scope change or revocation.
 * The verified public build can still open on the phone.
 */
export async function clearDashboardServiceWorkerCache(): Promise<void> {
  if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
    navigator.serviceWorker.controller?.postMessage({
      type: CLEAR_CACHE_MESSAGE,
    });
  }
  if (typeof caches !== "undefined") {
    await clearBuckets(caches, true).catch(() => undefined);
  }
}
