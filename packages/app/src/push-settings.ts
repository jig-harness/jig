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
import {
  applicationServerKeyMatches,
  browserPushEnv,
  currentSubscription,
  decodeBase64Url,
  detachBrowserSubscription,
  extractKeys,
  oneAtATime,
  type PushBrowserEnv,
  type PushRegistrationLike,
  type PushSubscriptionLike,
} from "./push-device.ts";

export const PUSH_EVENT_LABELS: readonly (readonly [
  kind: PushEventKind,
  label: string,
])[] = [
  ["need-parked", "A decision waits for you"],
  ["topic-questions", "An agent has questions for you"],
  ["pr-ready", "Ready to merge"],
  ["followup-failed", "A follow-up failed"],
  ["publication-waiting", "A result waits for approval"],
  ["token-renewal", "A source token fails or recovers"],
  ["reviewer-silent", "A reviewer stops reporting"],
];

/** What a device starts with, as far as the Hub sends it. */
const startKinds = (questions: boolean) =>
  new Set(
    PUSH_EVENT_KINDS.filter((kind) => questions || kind !== "topic-questions"),
  );

type HubPushState = "unknown" | "unsupported" | "disabled" | "enabled";

function unsupportedBrowserReason(env: PushBrowserEnv): string | undefined {
  if (!env.isSecureContext)
    return "Push notifications require a secure HTTPS connection.";
  if (env.isAppleMobile && !env.isStandalone && !env.hasPushManager) {
    return "On iPhone or iPad, add Jig to the Home Screen first, then open it from there.";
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
  #questionRow: HTMLElement | undefined;
  readonly #term = h("p", "muted push-term");
  readonly #status = h("div", "push-status");
  readonly #retry = h("button", "button", "Try again");
  readonly #task = new OneTask(
    () => this.#paint(),
    (error) => this.#describeError(error),
  );
  #epoch: number;
  #live = false;
  #human = false;
  /** The Hub can send: until it says so, nothing here is shown. */
  #offered = false;
  readonly #lifetime = new AbortController();
  #hubState: HubPushState = "unknown";
  #vapidPublicKey: string | undefined;
  #subscriptionId: string | undefined;
  #maxDevices = MAX_PUSH_DEVICES_PER_VIEWER;
  #activeCount = 0;
  #termDays: number | undefined;
  #enabled = false;
  #selected: Set<PushEventKind> = startKinds(false);
  /** The Hub sends notices for questions, which an earlier one does not. */
  #questions = false;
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
      this.#change((signal) =>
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
      const row = h("label", "push-kind", input, h("span", "", label));
      if (kind === "topic-questions") this.#questionRow = row;
      fieldset.append(row);
    }
    this.#status.setAttribute("role", "status");
    this.root.append(
      h("h2", "", "Push notifications"),
      h(
        "p",
        "muted",
        "Get a notice on this device when work needs you. A notice has fixed text, without titles, repository names, code, or comments.",
      ),
      this.#term,
      switchRow,
      fieldset,
      this.#status,
    );
    // The person may block notices in the browser's or the phone's settings
    // and come back to this page.
    globalThis.document?.addEventListener(
      "visibilitychange",
      () => {
        if (document.visibilityState === "visible") void this.recheck();
      },
      { signal: this.#lifetime.signal },
    );
    this.#paint();
  }

  update(state: LiveState): void {
    if (state.scopeEpoch !== this.#epoch) {
      this.#task.stop();
      this.#epoch = state.scopeEpoch;
      this.#resetState();
    }
    this.#human = state.authority?.principalKind === "human";
    const live = state.phase === "live" && this.#human;
    const wasLive = this.#live;
    if (live === wasLive && this.#hubState !== "unknown") return;
    this.#live = live;
    if (this.#shouldLoad(live, wasLive)) {
      this.#task.run((signal) => this.#load(signal));
    } else if (live) void this.recheck();
    this.#paint();
  }

  /** The person may block notices, and the browser may drop its subscription,
   * without this page: read both again, and the Hub only when the switch is
   * wrong. */
  async recheck(): Promise<void> {
    const epoch = this.#epoch;
    const idle = () =>
      this.#hubState === "enabled" && !this.#task.busy && this.#epoch === epoch;
    if (!idle()) return;
    const found = await currentSubscription(this.#env).catch(() => undefined);
    if (!found || !idle()) return;
    if (this.#enabled !== this.#deviceReceives(found.subscription))
      this.#task.run((signal) => this.#load(signal));
  }

  #deviceReceives(subscription: PushSubscriptionLike | null): boolean {
    return subscription !== null && this.#env.permission() === "granted";
  }

  #shouldLoad(live: boolean, wasLive: boolean): boolean {
    if (!live || this.#hubState !== "unknown") return false;
    return !wasLive || !this.#task.message;
  }

  dispose(): void {
    this.#lifetime.abort();
    this.#task.stop();
  }

  #resetState(): void {
    this.#hubState = "unknown";
    this.#offered = false;
    this.#vapidPublicKey = undefined;
    this.#subscriptionId = undefined;
    this.#maxDevices = MAX_PUSH_DEVICES_PER_VIEWER;
    this.#activeCount = 0;
    this.#termDays = undefined;
    this.#enabled = false;
    this.#questions = false;
    this.#selected = startKinds(false);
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
      this.#change((signal) => this.#disable(signal, next));
      return;
    }
    this.#change((signal) => this.#syncKinds(next, signal));
  }

  #change(work: (signal: AbortSignal) => Promise<void>): void {
    this.#task.run((signal) => oneAtATime(() => work(signal)));
  }

  #isCancelled(signal: AbortSignal, epoch: number): boolean {
    return signal.aborted || this.#epoch !== epoch;
  }

  #applyConfig(
    reply: Awaited<ReturnType<LiveViewer["pushConfig"]>>,
    subscription: PushSubscriptionLike | null,
  ): void {
    this.#maxDevices = reply.maxDevices;
    this.#activeCount = reply.activeCount;
    this.#termDays = reply.termDays;
    this.#offered = false;
    if (!reply.enabled || !reply.vapidPublicKey) {
      this.#hubState = "disabled";
      this.#vapidPublicKey = undefined;
      this.#subscriptionId = undefined;
      this.#enabled = false;
      this.#notice = "Push notifications are off here.";
      return;
    }
    this.#offered = true;
    this.#hubState = "enabled";
    this.#vapidPublicKey = reply.vapidPublicKey;
    this.#subscriptionId = reply.subscription?.subscriptionId;
    this.#questions = reply.questionNotices === true;
    this.#selected = new Set(
      reply.subscription?.eventKinds ?? startKinds(this.#questions),
    );
    const keyMatches =
      !subscription ||
      applicationServerKeyMatches(subscription, reply.vapidPublicKey);
    this.#enabled =
      Boolean(reply.subscription && keyMatches) &&
      this.#deviceReceives(subscription);
    if (subscription && !keyMatches) {
      this.#notice =
        "Push notification keys changed. Turn notifications back on to re-enroll this device.";
    }
  }

  async #load(signal: AbortSignal): Promise<void> {
    const epoch = this.#epoch;
    this.#notice = undefined;
    // The Hub is asked first, so that no advice is given for notices it
    // cannot send.
    const unsupported = unsupportedBrowserReason(this.#env);
    const { subscription } = unsupported
      ? { subscription: null }
      : await currentSubscription(this.#env);
    if (this.#isCancelled(signal, epoch)) return;
    try {
      const reply = await this.#viewer.pushConfig(
        subscription?.endpoint,
        signal,
      );
      if (this.#isCancelled(signal, epoch)) return;
      this.#applyConfig(reply, subscription);
      if (unsupported && this.#offered) {
        this.#hubState = "disabled";
        this.#enabled = false;
        this.#subscriptionId = undefined;
        this.#notice = unsupported;
      }
    } catch (error) {
      if (this.#isCancelled(signal, epoch)) return;
      if (error instanceof ViewerError && error.code === "not-found") {
        this.#hubState = "unsupported";
        this.#subscriptionId = undefined;
        this.#enabled = false;
        this.#notice = "Push notifications are not available here.";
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
    const { registration, subscription: existing } = await currentSubscription(
      this.#env,
    );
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
    const { subscription } = await currentSubscription(this.#env);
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
        "Notifications are off in Jig, but the browser push state could not be read. Reload this page to check.";
      return;
    }
    if (subscription) {
      const detached = await detachBrowserSubscription(subscription);
      if (this.#isCancelled(signal, epoch)) return;
      if (!detached) {
        this.#notice =
          "Notifications are off in Jig, but the browser did not clear its push subscription. Try again or reload this page.";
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
      ({ subscription } = await currentSubscription(this.#env));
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

  #paintTerm(): void {
    const days = this.#termDays;
    this.#term.hidden = days === undefined;
    if (days === undefined) return;
    const text = `Notices stop if you don’t open the dashboard on this device for ${days === 1 ? "a day" : `${days} days`}. Until then they can still arrive after your access ends at the gateway.`;
    if (this.#term.textContent !== text) this.#term.textContent = text;
  }

  #paint(): void {
    this.root.hidden =
      !this.#human ||
      !(
        this.#offered ||
        (this.#hubState === "unknown" && this.#task.message !== undefined)
      );
    this.#paintTerm();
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
    this.#questionRow?.toggleAttribute("hidden", !this.#questions);
    this.#paintStatus();
  }
}
