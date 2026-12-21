// Scope: per-device Web Push switch and event-kind preferences on the Account
// page. Keeps browser subscription state aligned with the Hub's optional
// `push.config`, `push.subscribe`, and `push.unsubscribe` endpoints and falls
// back gracefully on older Hubs, Hubs without a VAPID key, and browsers
// without PushManager support.
import {
  MAX_PUSH_DEVICES_PER_VIEWER,
  PUSH_EVENT_KINDS,
  type PushEventKind,
} from "@jig/protocol/web-push";
import { h, notice } from "./dom.ts";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import { OneTask } from "./one-task.ts";
import { diagnostic, ViewerError, ViewerRefusal } from "./protocol.ts";

export const PUSH_EVENT_LABELS: readonly (readonly [
  kind: PushEventKind,
  label: string,
])[] = [
  ["need-parked", "A decision waits for you"],
  ["pr-ready", "Ready to merge"],
  ["followup-failed", "A follow-up failed"],
  ["publication-waiting", "A result waits for approval"],
];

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

type HubPushState = "unknown" | "unsupported" | "disabled" | "enabled";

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

function extractKeys(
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

function applicationServerKeyMatches(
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

async function detachBrowserSubscription(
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
  const existing = await nav.serviceWorker
    .getRegistration("/")
    .catch(() => undefined);
  return existing as unknown as PushRegistrationLike | undefined;
}

function browserPushEnv(): PushBrowserEnv {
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

function unsupportedBrowserReason(env: PushBrowserEnv): string | undefined {
  if (!env.isSecureContext)
    return "Push notifications require a secure HTTPS connection.";
  if (env.isAppleMobile && !env.isStandalone && !env.hasPushManager) {
    return "On iPhone or iPad, add Relay to the Home Screen first, then open it from there.";
  }
  if (!env.hasPushManager || env.permission() === "unsupported")
    return "Push notifications are not supported on this browser.";
  return undefined;
}

function orderedKinds(selected: ReadonlySet<PushEventKind>): PushEventKind[] {
  return PUSH_EVENT_KINDS.filter((kind) => selected.has(kind));
}

export class PushSettings {
  readonly root = h("section", "account-panel push-panel");
  readonly #viewer: LiveViewer;
  readonly #env: PushBrowserEnv;
  readonly #toggle = h("input");
  readonly #kindInputs = new Map<PushEventKind, HTMLInputElement>();
  readonly #status = h("div", "push-status");
  readonly #retry = h("button", "ghost", "Try again");
  readonly #task = new OneTask(
    () => this.#paint(),
    (error) => this.#describeError(error),
  );
  #epoch: number;
  #live = false;
  #hubState: HubPushState = "unknown";
  #vapidPublicKey: string | undefined;
  #subscriptionId: string | undefined;
  #maxDevices = MAX_PUSH_DEVICES_PER_VIEWER;
  #activeCount = 0;
  #enabled = false;
  #selected = new Set<PushEventKind>(PUSH_EVENT_KINDS);
  #notice: string | undefined;

  constructor(viewer: LiveViewer, env: PushBrowserEnv = browserPushEnv()) {
    this.#viewer = viewer;
    this.#env = env;
    this.#epoch = viewer.state.scopeEpoch;
    this.#retry.type = "button";
    this.#retry.addEventListener("click", () => {
      this.#task.run((signal) => this.#load(signal));
    });
    this.#toggle.type = "checkbox";
    this.#toggle.setAttribute("role", "switch");
    this.#toggle.addEventListener("change", () => {
      const wantOn = this.#toggle.checked;
      this.#task.run((signal) =>
        wantOn ? this.#enable(signal) : this.#disable(signal),
      );
    });
    const switchRow = h(
      "label",
      "push-switch",
      this.#toggle,
      h("span", "", "Notify this device"),
    );
    const fieldset = h(
      "fieldset",
      "push-kinds",
      h("legend", "", "Notify me when"),
    );
    for (const [kind, label] of PUSH_EVENT_LABELS) {
      const input = h("input");
      input.type = "checkbox";
      input.checked = true;
      input.value = kind;
      input.addEventListener("change", () => this.#onKindChange(kind, input));
      this.#kindInputs.set(kind, input);
      fieldset.append(h("label", "push-kind", input, h("span", "", label)));
    }
    this.#status.setAttribute("role", "status");
    this.root.append(
      h("h2", "", "Push notifications"),
      h(
        "p",
        "muted",
        "Get a notice on this device when work needs you. Lock-screen notices carry no repository names, code, or comments.",
      ),
      switchRow,
      fieldset,
      this.#status,
    );
    this.#paint();
  }

  update(state: LiveState): void {
    if (state.scopeEpoch !== this.#epoch) {
      this.dispose();
      this.#epoch = state.scopeEpoch;
      this.#resetState();
    }
    this.root.hidden = state.authority?.principalKind !== "human";
    const live = state.phase === "live" && !this.root.hidden;
    const wasLive = this.#live;
    if (live === wasLive && this.#hubState !== "unknown") return;
    this.#live = live;
    if (this.#shouldLoad(live, wasLive)) {
      this.#task.run((signal) => this.#load(signal));
    }
    this.#paint();
  }

  #shouldLoad(live: boolean, wasLive: boolean): boolean {
    if (!live || this.#hubState !== "unknown") return false;
    return !wasLive || !this.#task.message;
  }

  dispose(): void {
    this.#task.stop();
  }

  #resetState(): void {
    this.#hubState = "unknown";
    this.#vapidPublicKey = undefined;
    this.#subscriptionId = undefined;
    this.#maxDevices = MAX_PUSH_DEVICES_PER_VIEWER;
    this.#activeCount = 0;
    this.#enabled = false;
    this.#selected = new Set<PushEventKind>(PUSH_EVENT_KINDS);
    this.#notice = undefined;
  }

  #describeError(error: unknown): string {
    if (error instanceof ViewerError && error.code === "budget-exhausted") {
      return `You already have ${this.#maxDevices} devices enabled. Turn off notifications on another device first.`;
    }
    return diagnostic(error, "Could not update push notifications.");
  }

  #onKindChange(kind: PushEventKind, input: HTMLInputElement): void {
    if (!this.#enabled) {
      if (input.checked) this.#selected.add(kind);
      else this.#selected.delete(kind);
      this.#paint();
      return;
    }
    // Keep #selected at the last Hub-confirmed set until the server commits.
    const next = new Set(this.#selected);
    if (input.checked) next.add(kind);
    else next.delete(kind);
    if (next.size === 0) {
      this.#task.run((signal) => this.#disable(signal, next));
      return;
    }
    this.#task.run((signal) => this.#syncKinds(next, signal));
  }

  #isCancelled(signal: AbortSignal, epoch: number): boolean {
    return signal.aborted || this.#epoch !== epoch;
  }

  async #currentSubscription(): Promise<{
    readonly registration: PushRegistrationLike | undefined;
    readonly subscription: PushSubscriptionLike | null;
  }> {
    const registration = await this.#env.getRegistration();
    const subscription = registration?.pushManager
      ? await registration.pushManager.getSubscription()
      : null;
    return { registration, subscription };
  }

  #applyConfig(
    reply: Awaited<ReturnType<LiveViewer["pushConfig"]>>,
    subscription: PushSubscriptionLike | null,
  ): void {
    this.#maxDevices = reply.maxDevices;
    this.#activeCount = reply.activeCount;
    if (!reply.enabled || !reply.vapidPublicKey) {
      this.#hubState = "disabled";
      this.#vapidPublicKey = undefined;
      this.#subscriptionId = undefined;
      this.#enabled = false;
      this.#notice = "Push notifications are off on this Hub.";
      return;
    }
    this.#hubState = "enabled";
    this.#vapidPublicKey = reply.vapidPublicKey;
    this.#subscriptionId = reply.subscription?.subscriptionId;
    this.#selected = new Set(
      reply.subscription?.eventKinds ?? PUSH_EVENT_KINDS,
    );
    const keyMatches =
      !subscription ||
      applicationServerKeyMatches(subscription, reply.vapidPublicKey);
    this.#enabled = Boolean(reply.subscription && subscription && keyMatches);
    if (subscription && !keyMatches) {
      this.#notice =
        "This Hub rotated its push key. Turn notifications back on to re-enroll this device.";
    }
  }

  async #load(signal: AbortSignal): Promise<void> {
    const epoch = this.#epoch;
    this.#notice = undefined;
    const unsupported = unsupportedBrowserReason(this.#env);
    if (unsupported) {
      this.#hubState = "disabled";
      this.#enabled = false;
      this.#subscriptionId = undefined;
      this.#notice = unsupported;
      return;
    }
    const { subscription } = await this.#currentSubscription();
    if (this.#isCancelled(signal, epoch)) return;
    try {
      const reply = await this.#viewer.pushConfig(
        subscription?.endpoint,
        signal,
      );
      if (this.#isCancelled(signal, epoch)) return;
      this.#applyConfig(reply, subscription);
    } catch (error) {
      if (this.#isCancelled(signal, epoch)) return;
      if (error instanceof ViewerError && error.code === "not-found") {
        this.#hubState = "unsupported";
        this.#subscriptionId = undefined;
        this.#enabled = false;
        this.#notice = "Push notifications are not available on this Hub.";
        return;
      }
      throw error;
    }
  }

  async #ensureBrowserSubscription(
    registration: PushRegistrationLike,
    existing: PushSubscriptionLike | null,
    vapidPublicKey: string,
    signal: AbortSignal,
    epoch: number,
  ): Promise<
    | {
        readonly subscription: PushSubscriptionLike;
        readonly createdNew: boolean;
      }
    | { readonly error: string }
    | undefined
  > {
    const pushManager = registration.pushManager;
    if (!pushManager) {
      return {
        error:
          "Service worker is not ready yet. Reload this page and try again.",
      };
    }
    let current = existing;
    if (current && !applicationServerKeyMatches(current, vapidPublicKey)) {
      const detached = await detachBrowserSubscription(current);
      if (this.#isCancelled(signal, epoch)) return undefined;
      if (!detached) {
        return {
          error:
            "Could not replace the browser's old push subscription. Reload this page and try again.",
        };
      }
      current = null;
    }
    if (current) return { subscription: current, createdNew: false };
    const subscription = await pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: decodeBase64Url(vapidPublicKey),
    });
    if (this.#isCancelled(signal, epoch)) {
      await detachBrowserSubscription(subscription);
      return undefined;
    }
    return { subscription, createdNew: true };
  }

  async #prepareEnable(
    signal: AbortSignal,
    desiredKinds: ReadonlySet<PushEventKind>,
    epoch: number,
  ): Promise<PushEventKind[] | undefined> {
    const unsupported = unsupportedBrowserReason(this.#env);
    if (unsupported) {
      this.#enabled = false;
      this.#notice = unsupported;
      return undefined;
    }
    const eventKinds = orderedKinds(desiredKinds);
    if (eventKinds.length === 0) {
      this.#enabled = false;
      this.#notice = "Select at least one notification type first.";
      return undefined;
    }
    if (!this.#vapidPublicKey) {
      await this.#load(signal);
      if (this.#isCancelled(signal, epoch) || !this.#vapidPublicKey) {
        return undefined;
      }
    }
    const permission =
      this.#env.permission() === "granted"
        ? "granted"
        : await this.#env.requestPermission();
    if (this.#isCancelled(signal, epoch)) return undefined;
    if (permission !== "granted") {
      this.#enabled = false;
      this.#notice =
        "Notifications are blocked in your browser settings for this site.";
      return undefined;
    }
    return eventKinds;
  }

  async #commitSubscription(
    subscription: PushSubscriptionLike,
    createdNew: boolean,
    eventKinds: PushEventKind[],
    signal: AbortSignal,
    epoch: number,
  ): Promise<void> {
    const keys = extractKeys(subscription);
    if (!keys) {
      this.#enabled = false;
      if (createdNew) await detachBrowserSubscription(subscription);
      if (!this.#isCancelled(signal, epoch)) {
        this.#notice = "This browser did not provide push encryption keys.";
      }
      return;
    }
    try {
      const reply = await this.#viewer.pushSubscribe(
        { endpoint: subscription.endpoint, keys, eventKinds },
        signal,
      );
      if (this.#isCancelled(signal, epoch)) return;
      this.#enabled = true;
      this.#subscriptionId = reply.subscriptionId;
      this.#activeCount = reply.activeCount;
      this.#maxDevices = reply.maxDevices;
      this.#selected = new Set(reply.eventKinds);
      this.#notice = "Notifications are on for this device.";
    } catch (error) {
      if (this.#isCancelled(signal, epoch)) return;
      this.#enabled = false;
      // Only roll back a fresh browser subscription on a definitive Hub
      // refusal (such as budget-exhausted); keep it on inconclusive transport
      // or timeout failures so the next reload or retry reconciles cleanly.
      if (createdNew && error instanceof ViewerRefusal) {
        await detachBrowserSubscription(subscription);
      }
      throw error;
    }
  }

  async #enable(
    signal: AbortSignal,
    desiredKinds: ReadonlySet<PushEventKind> = this.#selected,
  ): Promise<void> {
    const epoch = this.#epoch;
    this.#notice = undefined;
    const eventKinds = await this.#prepareEnable(signal, desiredKinds, epoch);
    if (!eventKinds || !this.#vapidPublicKey) return;
    const { registration, subscription: existing } =
      await this.#currentSubscription();
    if (this.#isCancelled(signal, epoch)) return;
    if (!registration?.pushManager) {
      this.#enabled = false;
      this.#notice =
        "Service worker is not ready yet. Reload this page and try again.";
      return;
    }
    const ensured = await this.#ensureBrowserSubscription(
      registration,
      existing,
      this.#vapidPublicKey,
      signal,
      epoch,
    );
    if (!ensured || this.#isCancelled(signal, epoch)) return;
    if ("error" in ensured) {
      this.#enabled = false;
      this.#notice = ensured.error;
      return;
    }
    await this.#commitSubscription(
      ensured.subscription,
      ensured.createdNew,
      eventKinds,
      signal,
      epoch,
    );
  }

  async #syncKinds(
    nextKinds: ReadonlySet<PushEventKind>,
    signal: AbortSignal,
  ): Promise<void> {
    const epoch = this.#epoch;
    this.#notice = undefined;
    const { subscription } = await this.#currentSubscription();
    if (this.#isCancelled(signal, epoch)) return;
    if (
      !subscription ||
      (this.#vapidPublicKey &&
        !applicationServerKeyMatches(subscription, this.#vapidPublicKey))
    ) {
      await this.#enable(signal, nextKinds);
      return;
    }
    const keys = extractKeys(subscription);
    if (!keys) {
      this.#enabled = false;
      this.#notice = "This browser did not provide push encryption keys.";
      return;
    }
    const eventKinds = orderedKinds(nextKinds);
    const reply = await this.#viewer.pushSubscribe(
      { endpoint: subscription.endpoint, keys, eventKinds },
      signal,
    );
    if (this.#isCancelled(signal, epoch)) return;
    this.#subscriptionId = reply.subscriptionId;
    this.#activeCount = reply.activeCount;
    this.#maxDevices = reply.maxDevices;
    this.#selected = new Set(reply.eventKinds);
    this.#notice = "Notification preferences saved for this device.";
  }

  async #unsubscribeHub(
    selector: { readonly endpoint?: string; readonly subscriptionId?: string },
    signal: AbortSignal,
    epoch: number,
  ): Promise<void> {
    try {
      const reply = await this.#viewer.pushUnsubscribe(selector, signal);
      if (!this.#isCancelled(signal, epoch)) {
        this.#activeCount = reply.activeCount;
      }
    } catch (error) {
      if (this.#isCancelled(signal, epoch)) return;
      if (!(error instanceof ViewerError && error.code === "not-found")) {
        throw error;
      }
    }
  }

  async #finishDisable(
    subscription: PushSubscriptionLike | null,
    browserReadFailed: boolean,
    nextKinds: ReadonlySet<PushEventKind> | undefined,
    signal: AbortSignal,
    epoch: number,
  ): Promise<void> {
    this.#enabled = false;
    this.#subscriptionId = undefined;
    if (nextKinds) this.#selected = new Set(nextKinds);
    if (browserReadFailed) {
      this.#notice =
        "Notifications are off on this Hub, but the browser push state could not be read. Reload this page to check.";
      return;
    }
    if (subscription) {
      const detached = await detachBrowserSubscription(subscription);
      if (this.#isCancelled(signal, epoch)) return;
      if (!detached) {
        this.#notice =
          "Notifications are off on this Hub, but the browser did not clear its push subscription. Try again or reload this page.";
        return;
      }
    }
    this.#notice = "Notifications are off on this device.";
  }

  async #disable(
    signal: AbortSignal,
    nextKinds?: ReadonlySet<PushEventKind>,
  ): Promise<void> {
    const epoch = this.#epoch;
    this.#notice = undefined;
    let subscription: PushSubscriptionLike | null = null;
    let browserReadFailed = false;
    try {
      ({ subscription } = await this.#currentSubscription());
    } catch (error) {
      if (this.#isCancelled(signal, epoch)) return;
      if (!this.#subscriptionId) throw error;
      browserReadFailed = true;
    }
    if (this.#isCancelled(signal, epoch)) return;
    if (subscription) {
      await this.#unsubscribeHub(
        { endpoint: subscription.endpoint },
        signal,
        epoch,
      );
    } else if (this.#subscriptionId) {
      await this.#unsubscribeHub(
        { subscriptionId: this.#subscriptionId },
        signal,
        epoch,
      );
    }
    if (this.#isCancelled(signal, epoch)) return;
    await this.#finishDisable(
      subscription,
      browserReadFailed,
      nextKinds,
      signal,
      epoch,
    );
  }

  #statusMessage(): string | undefined {
    if (this.#task.message) return this.#task.message;
    if (this.#notice) return this.#notice;
    if (this.#hubState !== "enabled") return undefined;
    if (this.#env.permission() === "denied") {
      return "Notifications are blocked in your browser settings for this site.";
    }
    if (this.#enabled) {
      return `Notifications are on for this device (${this.#activeCount} of ${this.#maxDevices} devices).`;
    }
    return `Notifications are off on this device (${this.#activeCount} of ${this.#maxDevices} devices enabled).`;
  }

  #paintStatus(): void {
    const message = this.#statusMessage();
    if (this.#task.message) {
      const canRetry =
        this.#hubState === "unknown" && this.#live && !this.#task.busy;
      this.#status.replaceChildren(
        ...(canRetry
          ? [notice(this.#task.message), this.#retry]
          : [notice(this.#task.message)]),
      );
      return;
    }
    this.#status.replaceChildren(
      ...(message ? [h("p", "muted", message)] : []),
    );
  }

  #paint(): void {
    const usable =
      this.#live &&
      this.#hubState === "enabled" &&
      unsupportedBrowserReason(this.#env) === undefined &&
      !this.#task.busy;
    this.#toggle.checked = this.#enabled;
    this.#toggle.disabled = !usable;
    for (const [kind, input] of this.#kindInputs) {
      input.checked = this.#selected.has(kind);
      input.disabled = !usable;
    }
    this.#paintStatus();
  }
}
