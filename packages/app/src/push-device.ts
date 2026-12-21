// Scope: this browser's own push subscription, apart from any page: finding
// and dropping it, the visit that keeps it alive at the Hub, and its end when
// the person signs out.
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import { deviceNow } from "./wall-time.ts";

export interface PushSubscriptionLike {
  readonly endpoint: string;
  readonly options?: {
    readonly applicationServerKey?: ArrayBuffer | ArrayBufferView | null;
  };
  getKey?(name: "p256dh" | "auth"): ArrayBuffer | null;
  toJSON?(): {
    readonly keys?: { readonly p256dh?: string; readonly auth?: string };
  };
  unsubscribe(): Promise<boolean>;
}

export interface PushManagerLike {
  getSubscription(): Promise<PushSubscriptionLike | null>;
  subscribe(options: {
    readonly userVisibleOnly: true;
    readonly applicationServerKey: Uint8Array<ArrayBuffer>;
  }): Promise<PushSubscriptionLike>;
}

export interface PushRegistrationLike {
  readonly pushManager?: PushManagerLike;
}

export interface PushBrowserEnv {
  readonly isSecureContext: boolean;
  readonly hasPushManager: boolean;
  readonly isAppleMobile: boolean;
  readonly isStandalone: boolean;
  permission(): NotificationPermission | "unsupported";
  requestPermission(): Promise<NotificationPermission>;
  getRegistration(): Promise<PushRegistrationLike | undefined>;
}

export function decodeBase64Url(input: string): Uint8Array<ArrayBuffer> {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (padded.length % 4)) % 4;
  const binary = atob(padded + "=".repeat(padLen));
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function encodeBase64Url(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export function extractKeys(
  subscription: PushSubscriptionLike,
): { readonly p256dh: string; readonly auth: string } | undefined {
  const rawP256dh = subscription.getKey?.("p256dh");
  const rawAuth = subscription.getKey?.("auth");
  if (rawP256dh && rawAuth) {
    return {
      p256dh: encodeBase64Url(rawP256dh),
      auth: encodeBase64Url(rawAuth),
    };
  }
  const keys = subscription.toJSON?.().keys;
  if (typeof keys?.p256dh === "string" && typeof keys?.auth === "string") {
    return { p256dh: keys.p256dh, auth: keys.auth };
  }
  return undefined;
}

function rawKeyBytes(
  key: ArrayBuffer | ArrayBufferView | null | undefined,
): Uint8Array | undefined {
  if (!key) return undefined;
  if (key instanceof ArrayBuffer) return new Uint8Array(key);
  if (ArrayBuffer.isView(key)) {
    return new Uint8Array(key.buffer, key.byteOffset, key.byteLength);
  }
  return undefined;
}

export function applicationServerKeyMatches(
  subscription: PushSubscriptionLike,
  expectedKey: string,
): boolean {
  const actual = rawKeyBytes(subscription.options?.applicationServerKey);
  if (!actual) return true;
  const expected = decodeBase64Url(expectedKey);
  if (actual.length !== expected.length) return false;
  for (let i = 0; i < expected.length; i += 1) {
    if (actual[i] !== expected[i]) return false;
  }
  return true;
}

export async function detachBrowserSubscription(
  subscription: PushSubscriptionLike,
): Promise<boolean> {
  let detached = false;
  try {
    detached = await subscription.unsubscribe();
  } catch (error) {
    void error;
  }
  return detached;
}

function detectStandalone(
  win: (Window & typeof globalThis) | undefined,
  nav: Navigator | undefined,
): boolean {
  if (win?.matchMedia?.("(display-mode: standalone)").matches) return true;
  return Boolean((nav as { standalone?: boolean } | undefined)?.standalone);
}

async function lookupRegistration(
  nav: Navigator | undefined,
): Promise<PushRegistrationLike | undefined> {
  if (!nav || !("serviceWorker" in nav)) return undefined;
  // Never await navigator.serviceWorker.ready unconditionally: if /sw.js
  // failed to register or was unregistered, .ready stays pending forever.
  // A failed lookup is no proof that nothing is subscribed, so it is thrown.
  const existing = await nav.serviceWorker.getRegistration("/");
  return existing as unknown as PushRegistrationLike | undefined;
}

export function browserPushEnv(): PushBrowserEnv {
  const win = typeof window !== "undefined" ? window : undefined;
  const nav = typeof navigator !== "undefined" ? navigator : undefined;
  const hasNotification = typeof Notification !== "undefined";
  const hasPushManager = Boolean(
    win &&
      "PushManager" in win &&
      nav &&
      "serviceWorker" in nav &&
      hasNotification,
  );
  return {
    isSecureContext: Boolean(win?.isSecureContext),
    hasPushManager,
    isAppleMobile: /iPhone|iPad|iPod/.test(nav?.userAgent ?? ""),
    isStandalone: detectStandalone(win, nav),
    permission: () =>
      hasNotification ? Notification.permission : "unsupported",
    requestPermission: () =>
      hasNotification
        ? Notification.requestPermission()
        : Promise.resolve("denied"),
    getRegistration: () => lookupRegistration(nav),
  };
}

export async function currentSubscription(env: PushBrowserEnv): Promise<{
  readonly registration: PushRegistrationLike | undefined;
  readonly subscription: PushSubscriptionLike | null;
}> {
  const registration = await env.getRegistration();
  const subscription = registration?.pushManager
    ? await registration.pushManager.getSubscription()
    : null;
  return { registration, subscription };
}

/** The end of the last work in this window, where the browser has no locks. */
let lastWork: Promise<unknown> = Promise.resolve();

/** Keeps a visit or a sign-out from meeting a subscription that this or another
 * window is just handing to the Hub. An aborted `signal` ends the wait. */
export async function oneAtATime<T>(
  work: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const locks = globalThis.navigator?.locks as LockManager | undefined;
  if (!locks) {
    const mine = lastWork.then(() => {
      signal?.throwIfAborted();
      return work();
    });
    lastWork = mine.catch(() => undefined);
    return await mine;
  }
  return await locks.request("jig-relay-push", signal ? { signal } : {}, work);
}

const VISIT_MS = 3_600_000;
const VISIT_RETRY_MS = 60_000;

/** Tells the Hub that this person still opens the dashboard on this device.
 * A subscription the Hub does not know as theirs, because its term passed or
 * because another person made it in this browser, is dropped here, so nothing
 * more arrives. */
export class PushVisits {
  readonly #viewer: LiveViewer;
  readonly #env: PushBrowserEnv;
  readonly #lifetime = new AbortController();
  #person: string | undefined;
  #dueAtMs = 0;

  constructor(viewer: LiveViewer, env: PushBrowserEnv = browserPushEnv()) {
    this.#viewer = viewer;
    this.#env = env;
  }

  update({ phase, authority }: LiveState): void {
    if (phase !== "live" || authority?.principalKind !== "human") return;
    if (!this.#env.isSecureContext || !this.#env.hasPushManager) return;
    const person = `${authority.instanceId}\0${authority.principalId}`;
    const now = deviceNow();
    if (person === this.#person && now < this.#dueAtMs) return;
    this.#person = person;
    this.#dueAtMs = now + VISIT_MS;
    void oneAtATime(() => this.#visit()).catch(() => {
      this.#dueAtMs = Math.min(this.#dueAtMs, deviceNow() + VISIT_RETRY_MS);
    });
  }

  dispose(): void {
    this.#lifetime.abort();
  }

  async #visit(): Promise<void> {
    const { subscription } = await currentSubscription(this.#env);
    if (!subscription) return;
    const reply = await this.#viewer.pushConfig(
      subscription.endpoint,
      this.#lifetime.signal,
    );
    if (reply.enabled && !reply.subscription)
      await detachBrowserSubscription(subscription);
  }
}

/** Longer than the Hub may take to answer the change before it. */
const SIGN_OUT_WAIT_MS = 10_000;

/** Ends this device's notices in the browser and at the Hub, each whether or
 * not the other can. False when neither did, so notices may still arrive. */
export async function endDevicePush(
  viewer: LiveViewer,
  env: PushBrowserEnv = browserPushEnv(),
): Promise<boolean> {
  return await oneAtATime(
    () => endSubscription(viewer, env),
    AbortSignal.timeout(SIGN_OUT_WAIT_MS),
  ).catch((error: unknown) => {
    void error;
    return false;
  });
}

async function endSubscription(
  viewer: LiveViewer,
  env: PushBrowserEnv,
): Promise<boolean> {
  const { subscription } = await currentSubscription(env);
  if (!subscription) return true;
  const { endpoint } = subscription;
  const [dropped, removed] = await Promise.all([
    detachBrowserSubscription(subscription),
    viewer.pushUnsubscribe({ endpoint }, AbortSignal.timeout(5_000)).then(
      () => true,
      () => false,
    ),
  ]);
  return dropped || removed;
}
