// Scope: browser-side registration, server kill-switch sync, update and
// revocation cache-purge helpers for `/sw.js`.
import {
  BUILD_QUERY_MESSAGE,
  CLEAR_CACHE_MESSAGE,
  RECOVERY_READY_MESSAGE,
  SERVICE_WORKER_OFF_HEADER,
  SKIP_WAITING_MESSAGE,
  WORKER_OFF_MESSAGE,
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

export type SyncOutcome = "registered" | "off" | "unavailable";

interface SyncOptions {
  readonly mode?: "off" | "register";
  readonly mayApply?: () => boolean;
}

export interface FeedReleaseState {
  readonly phase: string;
  readonly problem?: string | undefined;
  readonly relayBuild?: string | undefined;
}

export interface DashboardReleaseAdopter {
  onFeedState(prior: FeedReleaseState, next: FeedReleaseState): void;
  noteWorkerOff(): void;
  start(): void;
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

const SYNC_FETCH_TIMEOUT_MS = 6_000;

function syncFetchSignal(): AbortSignal | undefined {
  return typeof AbortSignal !== "undefined" &&
    typeof AbortSignal.timeout === "function"
    ? AbortSignal.timeout(SYNC_FETCH_TIMEOUT_MS)
    : undefined;
}

async function disableRelayWorkers(
  env: ServiceWorkerSyncEnv,
): Promise<boolean> {
  let cleaned = true;
  try {
    const registrations = await env.serviceWorker.getRegistrations();
    const outcomes = await Promise.all(
      registrations
        .filter(isRelayRegistration)
        .map((registration) => registration.unregister().catch(() => false)),
    );
    if (outcomes.some((ok) => !ok)) cleaned = false;
  } catch {
    cleaned = false;
  }
  try {
    await clearBuckets(env.caches);
  } catch {
    cleaned = false;
  }
  return cleaned;
}

/**
 * Checks `/sw.js` against the server and either registers it, switches it off
 * permanently when the server sends `X-Jig-Service-Worker: off` (or `404`), or
 * returns `"unavailable"` while the Hub cannot be reached.
 */
export async function syncServiceWorker(
  env: ServiceWorkerSyncEnv,
  options: SyncOptions = {},
): Promise<SyncOutcome> {
  let response: Response;
  try {
    const signal = syncFetchSignal();
    response = await env.fetch("/sw.js", {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      ...(signal ? { signal } : {}),
    });
  } catch {
    return "unavailable";
  }
  const off =
    response.status === 404 ||
    response.headers.get(SERVICE_WORKER_OFF_HEADER)?.trim().toLowerCase() ===
      "off";
  if (options.mayApply?.() === false) return "unavailable";
  if (off) {
    if (options.mode === "register") return "unavailable";
    return (await disableRelayWorkers(env)) ? "off" : "unavailable";
  }
  if (!response.ok || options.mode === "off") return "unavailable";
  try {
    const registration = await env.serviceWorker.register("/sw.js", {
      scope: "/",
      updateViaCache: "none",
    });
    if (isRegistrationObject(registration)) watchRegistration(registration);
    return "registered";
  } catch {
    return "unavailable";
  }
}

/** A home-screen page can stay in memory for days without a new opening. */
const LONG_ABSENCE_MS = 60 * 60_000;
const OUTAGE_MIN_MS = 5_000;
const RECOVERY_CHECK_COOLDOWN_MS = 10_000;
const LOOK_BUDGET_WINDOW_MS = 5 * 60_000;
const LOOK_BUDGET_LIMIT = 6;
const RELOAD_COOLDOWN_MS = 10_000;
const STAGGERED_RETRY_MS = [15_000, 60_000, 300_000] as const;
const WAITING_NUDGE_MS = 250;
const MAX_WAITING_NUDGES = 20;
const RELOAD_GUARD_KEY = "jig-dashboard-reload";

const watchedRegistrations = new WeakSet<ServiceWorkerRegistrationLike>();
const watchedWorkers = new WeakSet<ServiceWorkerLike>();

type SessionStorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

interface ReloadHistory {
  readonly builds: readonly string[];
  readonly at: number;
}

function browserSessionStorage(): SessionStorageLike | undefined {
  let store: SessionStorageLike | undefined;
  try {
    store = typeof sessionStorage === "undefined" ? undefined : sessionStorage;
  } catch (error) {
    void error;
  }
  return store;
}

function isReloadNavigation(): boolean {
  let reload = false;
  try {
    const entries = performance.getEntriesByType?.("navigation");
    const first = entries?.[0] as { type?: unknown } | undefined;
    reload = first?.type === "reload";
  } catch (error) {
    void error;
  }
  return reload;
}

function readReloadHistory(storage: SessionStorageLike): ReloadHistory {
  const raw = storage.getItem(RELOAD_GUARD_KEY);
  const entry: unknown = raw ? JSON.parse(raw) : null;
  if (typeof entry !== "object" || entry === null)
    return { builds: [], at: -Infinity };
  const builds =
    "builds" in entry && Array.isArray(entry.builds)
      ? entry.builds
      : "to" in entry
        ? [entry.to]
        : [];
  const at =
    "at" in entry && typeof entry.at === "number" && Number.isFinite(entry.at)
      ? entry.at
      : -Infinity;
  return {
    builds: builds.filter(
      (build): build is string =>
        typeof build === "string" &&
        (build === "off" || isRelayBuildCache(build)),
    ),
    at,
  };
}

function recordReload(
  storage: SessionStorageLike | undefined,
  build: string,
): "blocked" | "recorded" | number {
  if (!storage) return "blocked";
  try {
    const history = readReloadHistory(storage);
    const now = deviceNow();
    if (history.builds.includes(build)) return "blocked";
    const wait = history.at + RELOAD_COOLDOWN_MS - now;
    if (wait > 0) return wait;
    storage.setItem(
      RELOAD_GUARD_KEY,
      JSON.stringify({ builds: [...history.builds, build], at: now }),
    );
    return "recorded";
  } catch {
    // Without a persisted budget the next document cannot guard its reload.
    return "blocked";
  }
}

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

function dashboardBuildName(
  page: Pick<Document, "documentElement" | "querySelector">,
): string | undefined {
  const attr =
    page.documentElement.getAttribute("data-device-build") ??
    page.documentElement.getAttribute("data-dashboard-build");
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

function unrefTimeout(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer === "object" && timer !== null && "unref" in timer) {
    (timer as { unref(): void }).unref();
  }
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
  readonly update: (
    registration?: ServiceWorkerRegistrationLike,
  ) => Promise<unknown>;
  readonly sync?: (options: SyncOptions) => Promise<SyncOutcome>;
  readonly storage?: SessionStorageLike | null;
  readonly wasReload?: () => boolean;
  readonly isOnline?: () => boolean;
  readonly retryCooldownMs?: number;
  readonly retryScheduleMs?: readonly number[];
}

interface LookSeries {
  readonly target: string | null;
  readonly delays: readonly number[];
  looks: number;
  nextAt: number;
}

function signalRecoveryReady(
  worker: ServiceWorkerLike | null,
  reloadOnly = false,
): void {
  try {
    worker?.postMessage?.({ type: RECOVERY_READY_MESSAGE, reloadOnly });
  } catch {
    // The controller can be replaced while the page starts or returns to Live.
  }
}

function spendLook(
  looksByBuild: Map<string, number[]>,
  target: string | null,
  now: number,
): boolean {
  if (target === null) return true;
  const cutoff = now - LOOK_BUDGET_WINDOW_MS;
  for (const [build, looks] of looksByBuild) {
    if ((looks.at(-1) ?? -Infinity) <= cutoff) looksByBuild.delete(build);
  }
  const recent = looksByBuild.get(target)?.filter((at) => at > cutoff) ?? [];
  if (recent.length >= LOOK_BUDGET_LIMIT) return false;
  recent.push(now);
  looksByBuild.set(target, recent);
  return true;
}

/** Looks for the hub's release and reloads only when the controller serves it. */
export function adoptDashboardReleases(
  env: AdoptReleasesEnv,
): DashboardReleaseAdopter {
  const { page, serviceWorker: container } = env;
  const fromDevice = page.documentElement.hasAttribute("data-device-build");
  const pageBuild = dashboardBuildName(page);
  const storage =
    env.storage === undefined
      ? browserSessionStorage()
      : (env.storage ?? undefined);
  if (!(env.wasReload ?? isReloadNavigation)()) {
    try {
      storage?.removeItem(RELOAD_GUARD_KEY);
    } catch {
      // Storage can be restricted by the browser.
    }
  }

  const cooldown = env.retryCooldownMs ?? RECOVERY_CHECK_COOLDOWN_MS;
  const delays = env.retryScheduleMs ?? STAGGERED_RETRY_MS;
  const isOnline =
    env.isOnline ??
    (() => typeof navigator === "undefined" || navigator.onLine !== false);
  const looksByBuild = new Map<string, number[]>();
  let series: LookSeries | undefined;
  let controllerProof: { worker: ServiceWorkerLike; build: string } | undefined;
  let probing:
    | { worker: ServiceWorkerLike; port: MessagePort; askAfter: number }
    | undefined;
  let offConfirmed = false;
  let live = false;
  let wasLive = false;
  let outageAt: number | undefined;
  let hiddenAt = deviceNow();
  let lastLook = -Infinity;
  let looking = false;
  let reloading = false;
  let retry: ReturnType<typeof setTimeout> | undefined;

  function stopTimer(): void {
    clearTimeout(retry);
    retry = undefined;
  }

  function schedule(delay: number): void {
    retry = setTimeout(drive, delay);
    unrefTimeout(retry);
  }

  function controllerBuild(): string | undefined {
    return controllerProof?.worker === container.controller
      ? controllerProof?.build
      : undefined;
  }

  function reached(target: string | null): boolean {
    if (target === "off") return offConfirmed;
    const served = controllerBuild();
    return (
      served !== undefined &&
      (target === null ? served !== pageBuild : served === target)
    );
  }

  function adopt(target: string | null): void {
    if (reloading || busyHere(page)) return;
    const build =
      offConfirmed && target === null ? "off" : (target ?? controllerBuild());
    if (
      !build ||
      (build === "off" ? !fromDevice : !pageBuild || build === pageBuild)
    )
      return;
    const result = recordReload(storage, build);
    if (typeof result === "number") schedule(result);
    if (result !== "recorded") return;
    reloading = true;
    stopTimer();
    env.reload();
  }

  function drive(): void {
    stopTimer();
    const current = series;
    if (!current || reloading) return;
    const { target } = current;
    if (reached(target) || (target === null && offConfirmed)) {
      adopt(target);
      return;
    }
    if (
      !live ||
      looking ||
      busyHere(page) ||
      current.looks > current.delays.length
    )
      return;
    // The opening already has this build. Its controller will tell us if it differs.
    if (
      target === pageBuild &&
      controllerBuild() === undefined &&
      container.controller
    )
      return;
    const askAfter = target === "off" ? 0 : (probing?.askAfter ?? 0);
    const now = deviceNow();
    const delay = Math.max(current.nextAt, lastLook + cooldown, askAfter) - now;
    if (delay > 0) {
      schedule(delay);
      return;
    }
    if (!spendLook(looksByBuild, target, now)) return;
    current.looks += 1;
    void look(current);
  }

  function queryController(): void {
    const worker = container.controller;
    if (probing?.worker === worker || controllerProof?.worker === worker)
      return;
    probing?.port.close();
    probing = undefined;
    if (!worker?.postMessage || typeof MessageChannel !== "function") return;
    const { port1, port2 } = new MessageChannel();
    // Give a newly controlling worker a chance to answer before asking the front.
    // The port stays open even when the looks have ended.
    probing = { worker, port: port1, askAfter: deviceNow() + 250 };
    port1.onmessage = ({ data }: MessageEvent<{ build?: unknown } | null>) => {
      port1.close();
      if (probing?.port !== port1) return;
      probing = undefined;
      if (
        container.controller === worker &&
        typeof data?.build === "string" &&
        isRelayBuildCache(data.build)
      ) {
        controllerProof = { worker, build: data.build };
        drive();
      }
    };
    try {
      worker.postMessage({ type: BUILD_QUERY_MESSAGE }, [port2]);
    } catch {
      probing = undefined;
      port1.close();
      port2.close();
    }
  }

  async function askOff(
    reg: ServiceWorkerRegistrationLike | undefined,
    mayApply: () => boolean,
  ): Promise<SyncOutcome | undefined> {
    if (!fromDevice && !reg && !container.controller) return "off";
    return env.sync?.({ mode: "off", mayApply });
  }

  async function askFront(
    target: string | null | undefined,
    mayApply: () => boolean,
  ): Promise<SyncOutcome | undefined> {
    const reg = await container.getRegistration?.("/");
    if (!mayApply()) return;
    if (reg) watchRegistration(reg);
    if (target === "off") return await askOff(reg, mayApply);
    if (reg && target) {
      await env.update(reg);
      return;
    }
    const outcome = await env.sync?.({
      ...(target ? { mode: "register" } : {}),
      mayApply,
    });
    if (target === null && outcome === "registered" && mayApply())
      await env.update(reg);
    return outcome;
  }

  async function look(current?: LookSeries): Promise<void> {
    looking = true;
    lastLook = deviceNow();
    const mayApply = () => !reloading && !busyHere(page) && series === current;
    try {
      const outcome = await askFront(current?.target, mayApply);
      if (outcome === "off" && series === current) offConfirmed = true;
    } catch {
      // The next look can retry a refused update or registration.
    } finally {
      looking = false;
      if (current)
        current.nextAt = deviceNow() + (current.delays[current.looks - 1] ?? 0);
      queryController();
      drive();
    }
  }

  function seek(target: string | null): void {
    const same = series?.target === target;
    if (!series || !same || series.looks > series.delays.length) {
      series = {
        target,
        delays: target === null ? [] : same ? delays.slice(0, 1) : delays,
        looks: 0,
        nextAt: 0,
      };
      if (!same) offConfirmed = false;
    } else {
      series.nextAt = 0;
    }
    queryController();
    drive();
  }

  function onFeedState(prior: FeedReleaseState, next: FeedReleaseState): void {
    if (next.phase === "offline" && (next.problem !== undefined || !isOnline()))
      outageAt ??= deviceNow();
    live = next.phase === "live";
    if (!live) {
      stopTimer();
      // An older page can fail before Live when it cannot read the hub's feed.
      if (
        next.phase === "unavailable" &&
        next.problem?.includes("(version-incompatible)") &&
        !series
      ) {
        live = true;
        seek(null);
      }
      return;
    }
    if (prior.phase === "live" && prior.relayBuild === next.relayBuild) return;
    signalRecoveryReady(container.controller);
    const legacyRecovery =
      (!wasLive && fromDevice) ||
      (outageAt !== undefined && deviceNow() - outageAt >= OUTAGE_MIN_MS);
    wasLive = true;
    outageAt = undefined;
    if (next.relayBuild !== undefined) seek(next.relayBuild);
    else if (legacyRecovery) seek(null);
    else drive();
  }

  container.addEventListener?.("controllerchange", () => {
    // A reply from the displaced controller cannot confirm this controller's build.
    controllerProof = undefined;
    offConfirmed = false;
    queryController();
    if (series?.target === "off") drive();
  });
  queryController();
  void container
    .getRegistration?.("/")
    .then((reg) => {
      if (reg) watchRegistration(reg);
    })
    .catch(() => undefined);
  page.addEventListener("visibilitychange", () => {
    if (page.visibilityState === "hidden") {
      hiddenAt = deviceNow();
    } else if (deviceNow() - hiddenAt >= LONG_ABSENCE_MS) {
      queryController();
      if (offConfirmed && !series) adopt("off");
      else drive();
    }
  });
  return {
    onFeedState,
    noteWorkerOff() {
      if (wasLive && series?.target !== "off") return;
      offConfirmed = true;
      adopt("off");
    },
    start() {
      if (!container.controller && !series && !looking && !busyHere(page))
        void look();
    },
  };
}

let activeAdopter: DashboardReleaseAdopter | undefined;

/** Notifies the active dashboard release adopter of feed connection changes. */
export function notifyDashboardFeedState(
  prior: FeedReleaseState,
  next: FeedReleaseState,
): void {
  activeAdopter?.onFeedState(prior, next);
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
  const sync = (options: SyncOptions) =>
    syncServiceWorker(
      {
        fetch: (url, init) => fetch(url, init),
        serviceWorker: navigator.serviceWorker,
        ...(typeof caches !== "undefined" ? { caches } : {}),
      },
      options,
    );
  const adopter = adoptDashboardReleases({
    page: document,
    serviceWorker: navigator.serviceWorker,
    reload: () => location.reload(),
    update: updateDashboardServiceWorker,
    sync,
  });
  activeAdopter = adopter;
  const openingWorker = navigator.serviceWorker.controller;
  if (openingWorker) {
    navigator.serviceWorker.addEventListener("message", ({ source, data }) => {
      if (source === openingWorker && data?.type === WORKER_OFF_MESSAGE)
        adopter.noteWorkerOff();
    });
    signalRecoveryReady(openingWorker, true);
  }
  if (document.readyState === "complete") {
    adopter.start();
  } else {
    window.addEventListener("load", adopter.start, { once: true });
  }
}

/** Asks the browser to check `/sw.js` for a newer Hub release right away. */
async function updateDashboardServiceWorker(
  current?: ServiceWorkerRegistrationLike,
): Promise<boolean> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator))
    return false;
  const registration =
    current ??
    (await navigator.serviceWorker.getRegistration("/").catch(() => undefined));
  if (!registration) return false;
  watchRegistration(registration);
  const updated = registration.update
    ? await registration.update().then(
        () => true,
        () => false,
      )
    : true;
  if (!updated) return false;
  watchRegistration(registration);
  return true;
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
