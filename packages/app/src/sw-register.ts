// Scope: browser-side registration, server kill-switch sync, update and
// revocation cache-purge helpers for `/sw.js`.
import {
  BUILD_QUERY_MESSAGE,
  CLEAR_CACHE_MESSAGE,
  SERVICE_WORKER_OFF_HEADER,
  SKIP_WAITING_MESSAGE,
  canRegisterServiceWorker,
  isRelayBuildCache,
  isRelayCacheName,
} from "./sw-policy.ts";
import { deviceNow } from "./wall-time.ts";

interface ServiceWorkerLike {
  readonly scriptURL?: string;
  readonly state?: string;
  postMessage?(message: unknown, transfer?: Transferable[]): void;
  addEventListener?(type: "statechange", listener: () => void): void;
  removeEventListener?(type: "statechange", listener: () => void): void;
}

interface ServiceWorkerRegistrationLike {
  readonly active?: ServiceWorkerLike | null;
  readonly waiting?: ServiceWorkerLike | null;
  readonly installing?: ServiceWorkerLike | null;
  unregister(): Promise<boolean>;
  update?(): Promise<unknown>;
  addEventListener?(type: "updatefound", listener: () => void): void;
}

interface ServiceWorkerContainerLike {
  readonly controller: ServiceWorkerLike | null;
  register(scriptURL: string, options?: RegistrationOptions): Promise<unknown>;
  getRegistrations(): Promise<readonly ServiceWorkerRegistrationLike[]>;
  getRegistration?(
    scope?: string,
  ): Promise<ServiceWorkerRegistrationLike | undefined>;
  addEventListener?(type: "controllerchange", listener: () => void): void;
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
  const registration = await env.serviceWorker
    .register("/sw.js", { scope: "/", updateViaCache: "none" })
    .catch(() => undefined);
  if (isRegistrationObject(registration)) watchRegistration(registration);
}

/** A home-screen page can stay in memory for days without a new opening. */
const LONG_ABSENCE_MS = 60 * 60_000;
const ADOPT_MS = 10_000;
const WAITING_NUDGE_MS = 250;
const MAX_WAITING_NUDGES = 20;

const watchedRegistrations = new WeakSet<ServiceWorkerRegistrationLike>();
const watchedWorkers = new WeakSet<ServiceWorkerLike>();

function isRegistrationObject(
  value: unknown,
): value is ServiceWorkerRegistrationLike {
  return typeof value === "object" && value !== null && "unregister" in value;
}

function nudgeInstalled(worker: ServiceWorkerLike): void {
  if (!worker.postMessage || worker.state !== "installed") return;
  worker.postMessage({ type: SKIP_WAITING_MESSAGE });
  if (worker.state !== "installed") return;
  let remaining = MAX_WAITING_NUDGES;
  const stop = () => {
    clearInterval(timer);
    worker.removeEventListener?.("statechange", onState);
  };
  const onState = () => {
    if (worker.state !== "installed") stop();
  };
  const timer = setInterval(() => {
    if (worker.state !== "installed" || remaining <= 0) {
      stop();
      return;
    }
    remaining -= 1;
    worker.postMessage?.({ type: SKIP_WAITING_MESSAGE });
  }, WAITING_NUDGE_MS);
  worker.addEventListener?.("statechange", onState);
}

/** Ensures a waiting worker activates even when live traffic wakes the old one. */
function activateWaiting(worker: ServiceWorkerLike | null | undefined): void {
  if (!worker?.postMessage || watchedWorkers.has(worker)) return;
  watchedWorkers.add(worker);
  if (worker.state === "installed") {
    nudgeInstalled(worker);
    return;
  }
  if (worker.state !== "installing") return;
  const onState = () => {
    if (worker.state === "installed") {
      worker.removeEventListener?.("statechange", onState);
      nudgeInstalled(worker);
    } else if (worker.state !== "installing") {
      worker.removeEventListener?.("statechange", onState);
    }
  };
  worker.addEventListener?.("statechange", onState);
}

function watchRegistration(registration: ServiceWorkerRegistrationLike): void {
  activateWaiting(registration.waiting);
  activateWaiting(registration.installing);
  if (watchedRegistrations.has(registration)) return;
  watchedRegistrations.add(registration);
  registration.addEventListener?.("updatefound", () => {
    activateWaiting(registration.installing ?? registration.waiting);
  });
}

function deviceBuildName(
  page: Pick<Document, "documentElement" | "querySelector">,
): string | undefined {
  const attr = page.documentElement.getAttribute("data-device-build")?.trim();
  if (attr && isRelayBuildCache(attr)) return attr;
  const src = page.querySelector("script[src]")?.getAttribute("src") ?? "";
  return /^\/relay-build\/(jig-relay-[a-f0-9]{24})\/relay\.js$/.exec(src)?.[1];
}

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

export interface AdoptReleasesEnv {
  readonly page: Pick<
    Document,
    | "documentElement"
    | "querySelector"
    | "querySelectorAll"
    | "visibilityState"
    | "addEventListener"
  >;
  readonly serviceWorker: Pick<
    ServiceWorkerContainerLike,
    "controller" | "addEventListener" | "getRegistration"
  >;
  readonly reload: () => void;
  readonly update: () => Promise<void>;
}

/** Reloads a page whose worker was replaced by a newer release, for a short
 * while after it opened from the device or after a person came back to it.
 * Otherwise the release waits for the next opening. */
export function adoptDashboardReleases(env: AdoptReleasesEnv): void {
  const { page, serviceWorker: container } = env;
  const fromDevice = page.documentElement.hasAttribute("data-device-build");
  const pageBuild = fromDevice ? deviceBuildName(page) : undefined;
  let own = container.controller;
  let adoptUntilMs = fromDevice ? deviceNow() + ADOPT_MS : 0;
  let hiddenAtMs = deviceNow();
  let staleBuild = false;
  let reloading = false;
  const triggerReload = () => {
    if (reloading || deviceNow() > adoptUntilMs || busyHere(page)) return;
    reloading = true;
    env.reload();
  };
  const adopt = () => {
    // A first worker came with the page it takes over.
    own ??= container.controller;
    if (!staleBuild && container.controller === own) return;
    triggerReload();
  };
  container.addEventListener?.("controllerchange", adopt);
  void container
    .getRegistration?.("/")
    .then((reg) => {
      if (reg) watchRegistration(reg);
    })
    .catch(() => undefined);
  // If a newer worker already claimed this tab before relay.js ran, detect it.
  if (pageBuild && own?.postMessage && typeof MessageChannel === "function") {
    const channel = new MessageChannel();
    channel.port1.onmessage = (event) => {
      channel.port1.close();
      const activeBuild = (event.data as { build?: unknown } | null)?.build;
      if (
        typeof activeBuild === "string" &&
        isRelayBuildCache(activeBuild) &&
        activeBuild !== pageBuild
      ) {
        staleBuild = true;
        triggerReload();
      }
    };
    try {
      own.postMessage({ type: BUILD_QUERY_MESSAGE }, [channel.port2]);
    } catch {
      // Already redundant: its successor's `controllerchange` reloads.
      channel.port1.close();
    }
  }
  page.addEventListener("visibilitychange", () => {
    if (page.visibilityState === "hidden") {
      hiddenAtMs = deviceNow();
      return;
    }
    if (deviceNow() - hiddenAtMs < LONG_ABSENCE_MS) return;
    adoptUntilMs = deviceNow() + ADOPT_MS;
    adopt();
    void env.update();
  });
}

/** Syncs `/sw.js` once when the page runs in a tokenless secure context.
 * It runs before the dashboard mounts, so it never throws: a browser that
 * refuses the worker still opens the page from the network. */
export function registerDashboardServiceWorker(): void {
  try {
    registerOnce();
  } catch {
    // The page opens without a worker.
  }
}

function registerOnce(): void {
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
  adoptDashboardReleases({
    page: document,
    serviceWorker: navigator.serviceWorker,
    reload: () => location.reload(),
    update: updateDashboardServiceWorker,
  });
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
  if (!registration) return;
  watchRegistration(registration);
  await registration.update().catch(() => undefined);
  watchRegistration(registration);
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
