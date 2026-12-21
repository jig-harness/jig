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
import { diagnostic, ViewerError } from "./protocol.ts";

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

function browserPushEnv(): PushBrowserEnv {
  const win = typeof window !== "undefined" ? window : undefined;
  const nav = typeof navigator !== "undefined" ? navigator : undefined;
  const ua = nav?.userAgent ?? "";
  const isAppleMobile = /iPhone|iPad|iPod/.test(ua);
  const isStandalone = Boolean(
    win?.matchMedia?.("(display-mode: standalone)").matches ||
      (nav as { standalone?: boolean } | undefined)?.standalone,
  );
  const hasNotification = typeof Notification !== "undefined";
  const hasServiceWorker = Boolean(nav && "serviceWorker" in nav);
  const hasPushManager = Boolean(
    win && "PushManager" in win && hasServiceWorker && hasNotification,
  );
  return {
    isSecureContext: Boolean(win?.isSecureContext),
    hasPushManager,
    isAppleMobile,
    isStandalone,
    permission: () =>
      hasNotification ? Notification.permission : "unsupported",
    requestPermission: () =>
      hasNotification
        ? Notification.requestPermission()
        : Promise.resolve("denied"),
    async getRegistration() {
      if (!nav || !("serviceWorker" in nav)) return undefined;
      const existing = await nav.serviceWorker
        .getRegistration("/")
        .catch(() => undefined);
      if (existing) return existing as unknown as PushRegistrationLike;
      return (await nav.serviceWorker.ready.catch(
        () => undefined,
      )) as unknown as PushRegistrationLike | undefined;
    },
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
  readonly #task = new OneTask(
    () => this.#paint(),
    (error) => this.#describeError(error),
  );
  #epoch: number;
  #live = false;
  #hubState: HubPushState = "unknown";
  #vapidPublicKey: string | undefined;
  #maxDevices = MAX_PUSH_DEVICES_PER_VIEWER;
  #activeCount = 0;
  #enabled = false;
  #selected = new Set<PushEventKind>(PUSH_EVENT_KINDS);
  #notice: string | undefined;

  constructor(viewer: LiveViewer, env: PushBrowserEnv = browserPushEnv()) {
    this.#viewer = viewer;
    this.#env = env;
    this.#epoch = viewer.state.scopeEpoch;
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
    if (live === this.#live && this.#hubState !== "unknown") return;
    this.#live = live;
    if (live && this.#hubState === "unknown" && !this.#task.message) {
      this.#task.run((signal) => this.#load(signal));
    }
    this.#paint();
  }

  dispose(): void {
    this.#task.stop();
  }

  #resetState(): void {
    this.#hubState = "unknown";
    this.#vapidPublicKey = undefined;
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
    if (input.checked) this.#selected.add(kind);
    else this.#selected.delete(kind);
    if (!this.#enabled) {
      this.#paint();
      return;
    }
    if (this.#selected.size === 0) {
      this.#task.run((signal) => this.#disable(signal));
      return;
    }
    this.#task.run((signal) => this.#syncKinds(signal));
  }

  async #currentSubscription(): Promise<{
    readonly registration: PushRegistrationLike | undefined;
    readonly subscription: PushSubscriptionLike | null;
  }> {
    const registration = await this.#env.getRegistration();
    const subscription = registration?.pushManager
      ? await registration.pushManager.getSubscription().catch(() => null)
      : null;
    return { registration, subscription };
  }

  async #load(signal: AbortSignal): Promise<void> {
    this.#notice = undefined;
    const unsupported = unsupportedBrowserReason(this.#env);
    if (unsupported) {
      this.#hubState = "disabled";
      this.#enabled = false;
      this.#notice = unsupported;
      return;
    }
    const { subscription } = await this.#currentSubscription();
    try {
      const reply = await this.#viewer.pushConfig(
        subscription?.endpoint,
        signal,
      );
      this.#maxDevices = reply.maxDevices;
      this.#activeCount = reply.activeCount;
      if (!reply.enabled || !reply.vapidPublicKey) {
        this.#hubState = "disabled";
        this.#vapidPublicKey = undefined;
        this.#enabled = false;
        this.#notice = "Push notifications are off on this Hub.";
        return;
      }
      this.#hubState = "enabled";
      this.#vapidPublicKey = reply.vapidPublicKey;
      this.#enabled = Boolean(reply.subscription && subscription);
      this.#selected = new Set(
        reply.subscription?.eventKinds ?? PUSH_EVENT_KINDS,
      );
    } catch (error) {
      if (error instanceof ViewerError && error.code === "not-found") {
        this.#hubState = "unsupported";
        this.#enabled = false;
        this.#notice = "Push notifications are not available on this Hub.";
        return;
      }
      throw error;
    }
  }

  async #enable(signal: AbortSignal): Promise<void> {
    this.#notice = undefined;
    const unsupported = unsupportedBrowserReason(this.#env);
    if (unsupported) {
      this.#enabled = false;
      this.#notice = unsupported;
      return;
    }
    if (!this.#vapidPublicKey) {
      await this.#load(signal);
      if (!this.#vapidPublicKey) return;
    }
    const permission =
      this.#env.permission() === "granted"
        ? "granted"
        : await this.#env.requestPermission();
    if (permission !== "granted") {
      this.#enabled = false;
      this.#notice =
        "Notifications are blocked in your browser settings for this site.";
      return;
    }
    const { registration, subscription: existing } =
      await this.#currentSubscription();
    if (!registration?.pushManager) {
      this.#enabled = false;
      this.#notice =
        "Service worker is not ready yet. Reload this page and try again.";
      return;
    }
    const createdNew = existing === null;
    const subscription =
      existing ??
      (await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: decodeBase64Url(this.#vapidPublicKey),
      }));
    const keys = extractKeys(subscription);
    if (!keys) {
      this.#enabled = false;
      if (createdNew) await subscription.unsubscribe().catch(() => undefined);
      this.#notice = "This browser did not provide push encryption keys.";
      return;
    }
    const kinds = orderedKinds(this.#selected);
    const eventKinds = kinds.length > 0 ? kinds : [...PUSH_EVENT_KINDS];
    try {
      const reply = await this.#viewer.pushSubscribe(
        { endpoint: subscription.endpoint, keys, eventKinds },
        signal,
      );
      this.#enabled = true;
      this.#activeCount = reply.activeCount;
      this.#maxDevices = reply.maxDevices;
      this.#selected = new Set(reply.eventKinds);
      this.#notice = "Notifications are on for this device.";
    } catch (error) {
      this.#enabled = false;
      if (createdNew) await subscription.unsubscribe().catch(() => undefined);
      throw error;
    }
  }

  async #syncKinds(signal: AbortSignal): Promise<void> {
    this.#notice = undefined;
    const { subscription } = await this.#currentSubscription();
    if (!subscription) {
      await this.#enable(signal);
      return;
    }
    const keys = extractKeys(subscription);
    if (!keys) {
      this.#enabled = false;
      this.#notice = "This browser did not provide push encryption keys.";
      return;
    }
    const eventKinds = orderedKinds(this.#selected);
    const reply = await this.#viewer.pushSubscribe(
      { endpoint: subscription.endpoint, keys, eventKinds },
      signal,
    );
    this.#activeCount = reply.activeCount;
    this.#maxDevices = reply.maxDevices;
    this.#selected = new Set(reply.eventKinds);
    this.#notice = "Notification preferences saved for this device.";
  }

  async #disable(signal: AbortSignal): Promise<void> {
    this.#notice = undefined;
    const { subscription } = await this.#currentSubscription();
    if (subscription) {
      try {
        const reply = await this.#viewer.pushUnsubscribe(
          subscription.endpoint,
          signal,
        );
        this.#activeCount = reply.activeCount;
      } catch (error) {
        if (!(error instanceof ViewerError && error.code === "not-found"))
          throw error;
      }
      await subscription.unsubscribe().catch(() => undefined);
    }
    this.#enabled = false;
    this.#notice = "Notifications are off on this device.";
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

  #paint(): void {
    const unsupported = unsupportedBrowserReason(this.#env);
    const usable =
      this.#live &&
      this.#hubState === "enabled" &&
      unsupported === undefined &&
      !this.#task.busy;
    this.#toggle.checked = this.#enabled;
    this.#toggle.disabled = !usable;
    for (const [kind, input] of this.#kindInputs) {
      input.checked = this.#selected.has(kind);
      input.disabled = !usable;
    }
    const message = this.#statusMessage();
    if (this.#task.message) {
      this.#status.replaceChildren(notice(this.#task.message));
    } else if (message) {
      this.#status.replaceChildren(h("p", "muted", message));
    } else {
      this.#status.replaceChildren();
    }
  }
}
