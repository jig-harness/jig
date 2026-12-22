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

export type SyncOutcome = "registered" | "off" | "unavailable";

export interface FeedReleaseState {
  readonly phase: string;
  readonly problem?: string | undefined;
  readonly relayBuild?: string | undefined;
}

export interface DashboardReleaseAdopter {
  onFeedState(prior: FeedReleaseState, next: FeedReleaseState): void;
  noteSync(outcome: SyncOutcome): void;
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
  if (off) {
    return (await disableRelayWorkers(env)) ? "off" : "unavailable";
  }
  if (!response.ok) return "unavailable";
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
const ADOPT_MS = 10_000;
const OUTAGE_MIN_MS = 5_000;
const RECOVERY_CHECK_COOLDOWN_MS = 10_000;
const RELOAD_COOLDOWN_MS = 10_000;
const MAX_RECOVERY_RETRIES = 2;
/**
 * Growing retry delays when the Hub names a build (or `"off"`) that the asset
 * front does not yet serve during a staggered release:
 * - 15 s: strictly longer than the 10 s recovery cooldown; catches a front
 *   restart or proxy switch that trails Hub startup by a few seconds.
 * - 1 min: catches a rolling asset rollout or short cache TTL.
 * - 5 min: final long-tail look for a slower rollout or CDN purge before
 *   stopping so a front that never catches up never polls forever.
 * With the initial look on Live, a page makes at most 4 looks per named build
 * (and each later return to Live past the cooldown pulls the next look forward
 * within that same 4-look budget).
 */
const STAGGERED_RETRY_MS = [15_000, 60_000, 300_000] as const;
const WAITING_NUDGE_MS = 250;
const MAX_WAITING_NUDGES = 20;
const RELOAD_GUARD_KEY = "jig-dashboard-reload";

const watchedRegistrations = new WeakSet<ServiceWorkerRegistrationLike>();
const watchedWorkers = new WeakSet<ServiceWorkerLike>();

type SessionStorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

interface ReloadGuard {
  readonly from: string;
  readonly to: string;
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

function parseReloadGuard(value: unknown): ReloadGuard | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const from = "from" in value ? value.from : undefined;
  const to = "to" in value ? value.to : undefined;
  const at = "at" in value ? value.at : undefined;
  if (
    typeof from === "string" &&
    typeof to === "string" &&
    typeof at === "number" &&
    Number.isFinite(at)
  ) {
    return { from, to, at };
  }
  return undefined;
}

function readReloadGuard(
  storage: SessionStorageLike | undefined,
): ReloadGuard | undefined {
  if (!storage) return undefined;
  let guard: ReloadGuard | undefined;
  try {
    const raw = storage.getItem(RELOAD_GUARD_KEY);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      guard = parseReloadGuard(parsed);
    }
  } catch (error) {
    void error;
  }
  return guard;
}

function writeReloadGuard(
  storage: SessionStorageLike | undefined,
  guard: ReloadGuard,
): void {
  try {
    storage?.setItem(RELOAD_GUARD_KEY, JSON.stringify(guard));
  } catch {
    // Restricted storage never blocks adoption.
  }
}

function clearReloadGuard(storage: SessionStorageLike | undefined): void {
  try {
    storage?.removeItem(RELOAD_GUARD_KEY);
  } catch {
    // Restricted storage never blocks startup.
  }
}

function canReloadWithGuard(
  previous: ReloadGuard | undefined,
  from: string,
  to: string,
  now: number,
): boolean {
  if (!previous) return true;
  if (
    previous.from === from &&
    (to === "" || previous.to === "" || previous.to === to)
  ) {
    return false;
  }
  return now - previous.at >= RELOAD_COOLDOWN_MS;
}

function queryWorkerBuild(
  worker: ServiceWorkerLike | null | undefined,
  pageBuild: string | undefined,
  onMismatch: (activeBuild: string) => void,
): void {
  if (
    !pageBuild ||
    !worker?.postMessage ||
    typeof MessageChannel !== "function"
  )
    return;
  const channel = new MessageChannel();
  channel.port1.onmessage = (event) => {
    channel.port1.close();
    const activeBuild = (event.data as { build?: unknown } | null)?.build;
    if (
      typeof activeBuild === "string" &&
      isRelayBuildCache(activeBuild) &&
      activeBuild !== pageBuild
    ) {
      onMismatch(activeBuild);
    }
  };
  try {
    worker.postMessage({ type: BUILD_QUERY_MESSAGE }, [channel.port2]);
  } catch {
    // Already redundant: its successor's `controllerchange` reloads.
    channel.port1.close();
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

function watchInstallFailure(
  worker: ServiceWorkerLike | null | undefined,
  onFailed: () => void,
): void {
  if (!worker?.addEventListener || worker.state !== "installing") return;
  const onState = () => {
    if (worker.state === "redundant") {
      worker.removeEventListener?.("statechange", onState);
      onFailed();
    } else if (worker.state !== "installing") {
      worker.removeEventListener?.("statechange", onState);
    }
  };
  worker.addEventListener("statechange", onState);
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
  readonly update: () => Promise<boolean | undefined> | Promise<void>;
  readonly sync?: () => Promise<SyncOutcome>;
  readonly storage?: SessionStorageLike | null;
  readonly wasReload?: () => boolean;
  readonly isOnline?: () => boolean;
  readonly retryCooldownMs?: number;
  readonly retryScheduleMs?: readonly number[];
}

/** Reloads a page whose worker was replaced by a newer release, for a short
 * while after it opened from the device, after a person came back to it, or
 * when the feed recovers from a Hub outage. Otherwise the release waits for
 * the next opening. */
export function adoptDashboardReleases(
  env: AdoptReleasesEnv,
): DashboardReleaseAdopter {
  const { page, serviceWorker: container } = env;
  const fromDevice = page.documentElement.hasAttribute("data-device-build");
  const pageBuild = fromDevice ? deviceBuildName(page) : undefined;
  const storage =
    env.storage === undefined
      ? browserSessionStorage()
      : (env.storage ?? undefined);
  const wasReload = env.wasReload ?? isReloadNavigation;
  const isOnline =
    env.isOnline ??
    (() => typeof navigator === "undefined" || navigator.onLine !== false);
  const reloadNav = wasReload();
  if (!reloadNav) clearReloadGuard(storage);
  const previousGuard = reloadNav ? readReloadGuard(storage) : undefined;

  const retryCooldownMs = env.retryCooldownMs ?? RECOVERY_CHECK_COOLDOWN_MS;
  const retryScheduleMs = env.retryScheduleMs ?? STAGGERED_RETRY_MS;
  const maxTargetLooks = 1 + retryScheduleMs.length;
  const observedRegs = new WeakSet<ServiceWorkerRegistrationLike>();
  let own = container.controller;
  let ownBuild = pageBuild;
  let adoptUntilMs = fromDevice ? deviceNow() + ADOPT_MS : 0;
  let hiddenAtMs = deviceNow();
  let staleBuild = false;
  let pendingTarget: string | undefined;
  let reloading = false;
  let outageStartedAtMs: number | undefined;
  let initialSyncFailed = false;
  let syncInFlight = false;
  let lastSyncOkAtMs = 0;
  let recoveryInFlight = false;
  let activeTarget: string | undefined;
  let looksForTarget = 0;
  let completedTarget: string | undefined;
  let legacyFailures = 0;
  let lastCheckAtMs = -retryCooldownMs;
  let hasDeferred = false;
  let deferredTarget: string | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryReason: "cooldown" | "staggered" | undefined;

  const cancelRetry = () => {
    hasDeferred = false;
    deferredTarget = undefined;
    retryReason = undefined;
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
  };
  const markTargetDone = (target: string | undefined) => {
    cancelRetry();
    if (target !== undefined) completedTarget = target;
  };
  const resetTarget = (target: string | undefined) => {
    if (target === undefined || target === activeTarget) return;
    cancelRetry();
    activeTarget = target;
    looksForTarget = 0;
    if (completedTarget !== target) completedTarget = undefined;
  };
  const targetExhausted = (target: string | undefined) =>
    target === undefined
      ? legacyFailures >= MAX_RECOVERY_RETRIES
      : looksForTarget >= maxTargetLooks;
  const hasMovedController = () => {
    own ??= container.controller;
    return (
      staleBuild ||
      Boolean(own && container.controller && container.controller !== own)
    );
  };
  const hasNewWorker = (reg?: ServiceWorkerRegistrationLike) =>
    hasMovedController() ||
    Boolean(
      reg?.installing ||
        reg?.waiting ||
        (own && reg?.active && reg.active !== own),
    );
  const triggerReload = (target = pendingTarget) => {
    const now = deviceNow();
    if (reloading || now > adoptUntilMs || busyHere(page)) return;
    const from = ownBuild ?? "";
    const to = target ?? "";
    if (!canReloadWithGuard(previousGuard, from, to, now)) return;
    cancelRetry();
    reloading = true;
    writeReloadGuard(storage, { from, to, at: now });
    env.reload();
  };
  const adopt = () => {
    // A first worker came with the page it takes over.
    own ??= container.controller;
    if (!staleBuild && container.controller === own) return;
    staleBuild = true;
    if (activeTarget !== undefined && activeTarget !== "off") {
      markTargetDone(activeTarget);
    }
    triggerReload(pendingTarget);
  };
  const queryCurrentBuild = () => {
    queryWorkerBuild(container.controller, pageBuild, (activeBuild) => {
      staleBuild = true;
      pendingTarget = activeBuild;
      if (activeTarget !== undefined && activeTarget !== "off") {
        markTargetDone(activeTarget);
      }
      triggerReload(activeBuild);
    });
  };
  const armTimer = (
    reason: "cooldown" | "staggered",
    target: string | undefined,
    delayMs: number,
  ) => {
    cancelRetry();
    retryReason = reason;
    deferredTarget = target;
    hasDeferred = true;
    retryTimer = setTimeout(
      () => {
        retryTimer = undefined;
        retryReason = undefined;
        if (!hasDeferred) return;
        const nextTarget = deferredTarget;
        hasDeferred = false;
        deferredTarget = undefined;
        void recover(nextTarget);
      },
      Math.max(0, delayMs),
    );
    unrefTimeout(retryTimer);
  };
  const scheduleCooldown = (target: string | undefined, delayMs: number) => {
    resetTarget(target);
    if (targetExhausted(target)) return;
    if (retryTimer !== undefined && retryReason === "cooldown") {
      deferredTarget = target;
      hasDeferred = true;
      return;
    }
    armTimer("cooldown", target, delayMs);
  };
  const scheduleStaggered = (target: string | undefined) => {
    if (reloading || target === undefined || completedTarget === target) return;
    if (looksForTarget <= 0 || looksForTarget >= maxTargetLooks) return;
    if (retryTimer !== undefined && retryReason === "cooldown") return;
    const delayMs = retryScheduleMs[looksForTarget - 1];
    if (delayMs !== undefined) armTimer("staggered", target, delayMs);
  };
  const noteSync = (outcome: SyncOutcome) => {
    if (outcome === "unavailable") {
      initialSyncFailed = true;
      return;
    }
    initialSyncFailed = false;
    lastSyncOkAtMs = deviceNow();
    if (outcome === "off" && !fromDevice) markTargetDone("off");
  };
  const runSync = async (): Promise<SyncOutcome> => {
    if (!env.sync) return "unavailable";
    syncInFlight = true;
    try {
      const outcome = await env.sync();
      noteSync(outcome);
      return outcome;
    } finally {
      syncInFlight = false;
    }
  };
  const finishOff = () => {
    markTargetDone("off");
    if (!fromDevice) return;
    staleBuild = true;
    pendingTarget = "off";
    adoptUntilMs = deviceNow() + ADOPT_MS;
    triggerReload("off");
  };
  const finishUpdated = (
    target: string | undefined,
    reg?: ServiceWorkerRegistrationLike,
  ) => {
    initialSyncFailed = false;
    adoptUntilMs = deviceNow() + ADOPT_MS;
    if (target !== undefined) {
      markTargetDone(target);
      watchInstallFailure(reg?.installing, () => {
        if (completedTarget === target && !hasMovedController() && !reloading) {
          completedTarget = undefined;
          scheduleStaggered(target);
        }
      });
    }
    adopt();
    queryCurrentBuild();
  };
  const observeRegistration = (reg: ServiceWorkerRegistrationLike) => {
    watchRegistration(reg);
    if (observedRegs.has(reg)) return;
    observedRegs.add(reg);
    reg.addEventListener?.("updatefound", () => {
      if (activeTarget === undefined || activeTarget === "off") return;
      if (completedTarget === activeTarget || reloading) return;
      if (reg.installing || reg.waiting) finishUpdated(activeTarget, reg);
    });
  };
  const syncAndAdopt = async (target: string | undefined): Promise<boolean> => {
    const outcome = await runSync();
    if (outcome === "off") {
      finishOff();
      return true;
    }
    if (outcome !== "registered") return false;
    const ok = (await env.update()) !== false;
    if (!ok) return false;
    const reg = await container.getRegistration?.("/").catch(() => undefined);
    if (reg) observeRegistration(reg);
    if (target === undefined) {
      finishUpdated(undefined, reg);
      return true;
    }
    if (hasNewWorker(reg)) {
      finishUpdated(target, reg);
      return true;
    }
    queryCurrentBuild();
    return false;
  };
  const updateNamedBuild = async (target: string): Promise<boolean> => {
    const reg = await container.getRegistration?.("/").catch(() => undefined);
    if (!reg) return await syncAndAdopt(target);
    observeRegistration(reg);
    const ok = (await env.update()) !== false;
    if (!ok) return false;
    if (hasNewWorker(reg)) {
      finishUpdated(target, reg);
      return true;
    }
    queryCurrentBuild();
    return false;
  };
  const disableOff = async (): Promise<boolean> => {
    if (!fromDevice && ownBuild === undefined && container.getRegistration) {
      let lookupFailed = false;
      const reg = await container.getRegistration("/").catch(() => {
        lookupFailed = true;
        return undefined;
      });
      if (!lookupFailed && !reg) {
        markTargetDone("off");
        return true;
      }
    }
    if ((await runSync()) !== "off") return false;
    finishOff();
    return true;
  };
  const performRecovery = async (
    target: string | undefined,
  ): Promise<boolean> => {
    if (target === "off") return await disableOff();
    if (target !== undefined) return await updateNamedBuild(target);
    return await syncAndAdopt(undefined);
  };
  const finishRecovery = (target: string | undefined, reached: boolean) => {
    recoveryInFlight = false;
    if (reloading) return;
    if (hasDeferred) {
      const wait = retryCooldownMs - (deviceNow() - lastCheckAtMs);
      scheduleCooldown(deferredTarget, wait);
      return;
    }
    if (!reached && target !== undefined) scheduleStaggered(target);
  };
  const runRecoveryAttempt = async (
    target: string | undefined,
    now: number,
  ): Promise<void> => {
    cancelRetry();
    recoveryInFlight = true;
    lastCheckAtMs = now;
    pendingTarget = target;
    adoptUntilMs = now + ADOPT_MS;
    if (target !== undefined) looksForTarget += 1;
    let reached = false;
    try {
      reached = await performRecovery(target);
      if (target === undefined)
        legacyFailures = reached ? 0 : legacyFailures + 1;
    } finally {
      finishRecovery(target, reached);
    }
  };
  const recover = async (target: string | undefined): Promise<void> => {
    if (reloading || (target !== undefined && completedTarget === target))
      return;
    resetTarget(target);
    if (targetExhausted(target)) return;
    if (recoveryInFlight) {
      deferredTarget = target;
      hasDeferred = true;
      return;
    }
    const now = deviceNow();
    const remaining = retryCooldownMs - (now - lastCheckAtMs);
    if (remaining > 0) {
      scheduleCooldown(target, remaining);
      return;
    }
    if (target !== "off" && hasMovedController()) {
      adoptUntilMs = now + ADOPT_MS;
      pendingTarget = target;
      markTargetDone(target);
      triggerReload(target);
      return;
    }
    await runRecoveryAttempt(target, now);
  };
  const handleMismatchedTarget = (target: string, hadOutage: boolean) => {
    if (reloading || completedTarget === target) return;
    resetTarget(target);
    if (looksForTarget >= maxTargetLooks) return;
    if (
      !hadOutage &&
      !initialSyncFailed &&
      (syncInFlight || deviceNow() - lastSyncOkAtMs < retryCooldownMs)
    ) {
      // The startup sync on `load` just checked `/sw.js`; count it as the
      // first look and schedule the next staggered look in case the front
      // was still behind the Hub when the page opened.
      if (looksForTarget === 0) looksForTarget = 1;
      scheduleStaggered(target);
      return;
    }
    void recover(target);
  };
  const checkServedOnLive = (served: string, hadOutage: boolean) => {
    if (served === "off") {
      handleMismatchedTarget("off", hadOutage);
      return;
    }
    if (ownBuild === undefined) {
      ownBuild = served;
      return;
    }
    if (served === ownBuild) {
      cancelRetry();
      return;
    }
    handleMismatchedTarget(served, hadOutage);
  };
  const onFeedState = (prior: FeedReleaseState, next: FeedReleaseState) => {
    const realOffline =
      next.phase === "offline" && (next.problem !== undefined || !isOnline());
    if (realOffline) outageStartedAtMs ??= deviceNow();
    if (prior.phase === "live" || next.phase !== "live") return;
    const started = outageStartedAtMs;
    const hadOutage = started !== undefined;
    const outageMs = hadOutage ? deviceNow() - started : 0;
    outageStartedAtMs = undefined;
    if (next.relayBuild !== undefined) {
      checkServedOnLive(next.relayBuild, hadOutage);
      return;
    }
    if ((hadOutage && outageMs >= OUTAGE_MIN_MS) || initialSyncFailed) {
      void recover(undefined);
    }
  };

  container.addEventListener?.("controllerchange", adopt);
  void container
    .getRegistration?.("/")
    .then((reg) => {
      if (reg) observeRegistration(reg);
    })
    .catch(() => undefined);
  // If a newer worker already claimed this tab before relay.js ran, detect it.
  queryCurrentBuild();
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
  return { onFeedState, noteSync };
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
  const sync = () =>
    syncServiceWorker({
      fetch: (url, init) => fetch(url, init),
      serviceWorker: navigator.serviceWorker,
      ...(typeof caches !== "undefined" ? { caches } : {}),
    });
  const adopter = adoptDashboardReleases({
    page: document,
    serviceWorker: navigator.serviceWorker,
    reload: () => location.reload(),
    update: updateDashboardServiceWorker,
    sync,
  });
  activeAdopter = adopter;
  const run = () => {
    void sync().then((outcome) => adopter.noteSync(outcome));
  };
  if (document.readyState === "complete") {
    run();
  } else {
    window.addEventListener("load", run, { once: true });
  }
}

/** Asks the browser to check `/sw.js` for a newer Hub release right away. */
export async function updateDashboardServiceWorker(): Promise<boolean> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator))
    return false;
  const registration = await navigator.serviceWorker
    .getRegistration("/")
    .catch(() => undefined);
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
