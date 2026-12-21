// Scope: unit tests for PushSettings (per-device switch, plain-word event
// kinds, older-Hub / disabled-Hub / 10-device-cap handling) and ReadyBadge
// (page title, Badging API, and multi-window consistency).
import { describe, expect, test } from "bun:test";
import type {
  PushConfigReply,
  PushEventKind,
  PushSubscribeReply,
  PushSubscribeRequest,
  PushUnsubscribeReply,
} from "@jig/protocol/web-push";
import type { LiveState, LiveViewer } from "../live-viewer.ts";
import { ViewerRefusal } from "../protocol.ts";
import {
  decodeBase64Url,
  encodeBase64Url,
  PUSH_EVENT_LABELS,
  PushSettings,
  type PushBrowserEnv,
  type PushSubscriptionLike,
} from "../push-settings.ts";
import { ReadyBadge } from "../ready-badge.ts";
import { useDocument } from "./dom.ts";

useDocument();

const VAPID_PUB_BYTES = new Uint8Array(65);
VAPID_PUB_BYTES[0] = 0x04;
VAPID_PUB_BYTES.fill(0x2a, 1);
const VAPID_PUBLIC_KEY = encodeBase64Url(VAPID_PUB_BYTES.buffer);

const P256DH_BYTES = new Uint8Array(65);
P256DH_BYTES[0] = 0x04;
P256DH_BYTES.fill(0x11, 1);
const AUTH_BYTES = new Uint8Array(16).fill(0x22);

function humanLiveState(scopeEpoch = 1): LiveState {
  return {
    authority: {
      principalId: "front:alice:40example.com",
      principalKind: "human",
      fleetScope: "all",
      grantRevision: 1,
      grantExpiresAtMs: Date.UTC(2027, 0, 5, 12),
      capabilities: ["work.read", "work.operate", "fleet.read"],
      csrfToken: "csrf-token-1",
    },
    view: undefined,
    confirmedAtMs: undefined,
    current: true,
    phase: "live",
    problem: undefined,
    diagnostic: undefined,
    now: Date.UTC(2026, 11, 21, 12),
    scopeEpoch,
    dataVersion: 1,
  } as unknown as LiveState;
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function makeFakeSubscription(endpoint: string) {
  let unsubscribed = false;
  const sub: PushSubscriptionLike = {
    endpoint,
    getKey(name) {
      return name === "p256dh" ? P256DH_BYTES.buffer : AUTH_BYTES.buffer;
    },
    async unsubscribe() {
      unsubscribed = true;
      return true;
    },
  };
  return { sub, wasUnsubscribed: () => unsubscribed };
}

function makeFakeEnv(
  options: {
    isSecureContext?: boolean;
    hasPushManager?: boolean;
    isAppleMobile?: boolean;
    isStandalone?: boolean;
    permission?: NotificationPermission | "unsupported";
    requestResult?: NotificationPermission;
    initialSub?: PushSubscriptionLike | null;
    newEndpoint?: string;
  } = {},
) {
  let currentSub: PushSubscriptionLike | null = options.initialSub ?? null;
  let permission: NotificationPermission | "unsupported" =
    options.permission ?? "default";
  let subscribeCalls = 0;
  let lastApplicationServerKey: Uint8Array | undefined;
  let createdTracker: ReturnType<typeof makeFakeSubscription> | undefined;

  const env: PushBrowserEnv = {
    isSecureContext: options.isSecureContext ?? true,
    hasPushManager: options.hasPushManager ?? true,
    isAppleMobile: options.isAppleMobile ?? false,
    isStandalone: options.isStandalone ?? false,
    permission: () => permission,
    async requestPermission() {
      const next = options.requestResult ?? "granted";
      permission = next;
      return next;
    },
    async getRegistration() {
      return {
        pushManager: {
          async getSubscription() {
            return currentSub;
          },
          async subscribe(opts) {
            subscribeCalls += 1;
            lastApplicationServerKey = opts.applicationServerKey;
            createdTracker = makeFakeSubscription(
              options.newEndpoint ?? "https://push.example.test/sub/device-1",
            );
            currentSub = createdTracker.sub;
            return createdTracker.sub;
          },
        },
      };
    },
  };
  return {
    env,
    subscribeCalls: () => subscribeCalls,
    lastApplicationServerKey: () => lastApplicationServerKey,
    createdUnsubscribed: () => createdTracker?.wasUnsubscribed() ?? false,
    clearSub: () => {
      currentSub = null;
    },
  };
}

function makeFakeViewer(handlers: {
  pushConfig: (
    endpoint: string | undefined,
  ) => Promise<PushConfigReply["payload"]>;
  pushSubscribe?: (
    payload: PushSubscribeRequest["payload"],
  ) => Promise<PushSubscribeReply["payload"]>;
  pushUnsubscribe?: (
    endpoint: string,
  ) => Promise<PushUnsubscribeReply["payload"]>;
}): LiveViewer {
  return {
    state: humanLiveState(),
    pushConfig: (endpoint: string | undefined) => handlers.pushConfig(endpoint),
    pushSubscribe: (payload: PushSubscribeRequest["payload"]) =>
      handlers.pushSubscribe
        ? handlers.pushSubscribe(payload)
        : Promise.reject(new ViewerRefusal("not-found")),
    pushUnsubscribe: (endpoint: string) =>
      handlers.pushUnsubscribe
        ? handlers.pushUnsubscribe(endpoint)
        : Promise.reject(new ViewerRefusal("not-found")),
  } as unknown as LiveViewer;
}

describe("PushSettings", () => {
  test("renders the four event kinds in plain words and toggles device subscription on, updates kinds, and turns off", async () => {
    const subscribedCalls: PushSubscribeRequest["payload"][] = [];
    const unsubscribedEndpoints: string[] = [];
    const fakeEnv = makeFakeEnv({
      permission: "default",
      requestResult: "granted",
    });
    const viewer = makeFakeViewer({
      async pushConfig() {
        return {
          enabled: true,
          vapidPublicKey: VAPID_PUBLIC_KEY,
          maxDevices: 10,
          activeCount: 1,
          subscription: null,
        };
      },
      async pushSubscribe(payload) {
        subscribedCalls.push(payload);
        return {
          subscriptionId: "sub_1",
          eventKinds: payload.eventKinds,
          activeCount: 2,
          maxDevices: 10,
        };
      },
      async pushUnsubscribe(endpoint) {
        unsubscribedEndpoints.push(endpoint);
        return { removed: true, activeCount: 1 };
      },
    });

    const settings = new PushSettings(viewer, fakeEnv.env);
    document.body.append(settings.root);
    settings.update(humanLiveState());
    await flush();

    // Check plain-word labels
    const labels = [...settings.root.querySelectorAll(".push-kind span")].map(
      (node) => node.textContent,
    );
    expect(labels).toEqual(PUSH_EVENT_LABELS.map(([, text]) => text));
    expect(labels).toEqual([
      "A decision waits for you",
      "Ready to merge",
      "A follow-up failed",
      "A result waits for approval",
    ]);

    const toggle = settings.root.querySelector<HTMLInputElement>(
      'input[role="switch"]',
    );
    expect(toggle?.checked).toBe(false);
    expect(toggle?.disabled).toBe(false);

    // Turn notifications ON for this device
    if (!toggle) throw new Error("missing switch");
    toggle.checked = true;
    toggle.dispatchEvent(new window.Event("change"));
    await flush();

    expect(fakeEnv.subscribeCalls()).toBe(1);
    expect(fakeEnv.lastApplicationServerKey()).toEqual(
      decodeBase64Url(VAPID_PUBLIC_KEY),
    );
    expect(subscribedCalls).toHaveLength(1);
    expect(subscribedCalls[0]?.endpoint).toBe(
      "https://push.example.test/sub/device-1",
    );
    expect(subscribedCalls[0]?.keys).toEqual({
      p256dh: encodeBase64Url(P256DH_BYTES.buffer),
      auth: encodeBase64Url(AUTH_BYTES.buffer),
    });
    expect(subscribedCalls[0]?.eventKinds).toEqual([
      "need-parked",
      "pr-ready",
      "followup-failed",
      "publication-waiting",
    ]);
    expect(toggle.checked).toBe(true);

    // Uncheck one event kind while ON -> updates Hub subscription in place
    const prReadyBox = settings.root.querySelector<HTMLInputElement>(
      'input[value="pr-ready"]',
    );
    if (!prReadyBox) throw new Error("missing pr-ready checkbox");
    prReadyBox.checked = false;
    prReadyBox.dispatchEvent(new window.Event("change"));
    await flush();

    expect(subscribedCalls).toHaveLength(2);
    expect(subscribedCalls[1]?.eventKinds).toEqual([
      "need-parked",
      "followup-failed",
      "publication-waiting",
    ]);

    // Turn notifications OFF -> calls push.unsubscribe and unsubscribes browser
    toggle.checked = false;
    toggle.dispatchEvent(new window.Event("change"));
    await flush();

    expect(unsubscribedEndpoints).toEqual([
      "https://push.example.test/sub/device-1",
    ]);
    expect(fakeEnv.createdUnsubscribed()).toBe(true);
    expect(toggle.checked).toBe(false);
  });

  test("unchecking the last event kind while on disables notifications cleanly", async () => {
    const initial = makeFakeSubscription("https://push.example.test/sub/only");
    const unsubscribed: string[] = [];
    const fakeEnv = makeFakeEnv({
      permission: "granted",
      initialSub: initial.sub,
    });
    const viewer = makeFakeViewer({
      async pushConfig() {
        return {
          enabled: true,
          vapidPublicKey: VAPID_PUBLIC_KEY,
          maxDevices: 10,
          activeCount: 1,
          subscription: {
            subscriptionId: "sub_only",
            eventKinds: ["pr-ready"] as readonly PushEventKind[],
          },
        };
      },
      async pushUnsubscribe(endpoint) {
        unsubscribed.push(endpoint);
        return { removed: true, activeCount: 0 };
      },
    });

    const settings = new PushSettings(viewer, fakeEnv.env);
    settings.update(humanLiveState());
    await flush();

    const toggle = settings.root.querySelector<HTMLInputElement>(
      'input[role="switch"]',
    );
    expect(toggle?.checked).toBe(true);

    const prReadyBox = settings.root.querySelector<HTMLInputElement>(
      'input[value="pr-ready"]',
    );
    if (!prReadyBox) throw new Error("missing checkbox");
    prReadyBox.checked = false;
    prReadyBox.dispatchEvent(new window.Event("change"));
    await flush();

    expect(unsubscribed).toEqual(["https://push.example.test/sub/only"]);
    expect(initial.wasUnsubscribed()).toBe(true);
    expect(toggle?.checked).toBe(false);
  });

  test("handles 10-device cap refusal by reverting switch and cleaning up fresh browser subscription", async () => {
    const fakeEnv = makeFakeEnv({ permission: "granted" });
    const viewer = makeFakeViewer({
      async pushConfig() {
        return {
          enabled: true,
          vapidPublicKey: VAPID_PUBLIC_KEY,
          maxDevices: 10,
          activeCount: 10,
          subscription: null,
        };
      },
      async pushSubscribe() {
        throw new ViewerRefusal("budget-exhausted");
      },
    });

    const settings = new PushSettings(viewer, fakeEnv.env);
    settings.update(humanLiveState());
    await flush();

    const toggle = settings.root.querySelector<HTMLInputElement>(
      'input[role="switch"]',
    );
    if (!toggle) throw new Error("missing switch");
    toggle.checked = true;
    toggle.dispatchEvent(new window.Event("change"));
    await flush();

    expect(toggle.checked).toBe(false);
    expect(fakeEnv.createdUnsubscribed()).toBe(true);
    expect(settings.root.textContent).toContain("already have 10 devices");
  });

  test("falls back gracefully on older Hubs (404), Hubs without a VAPID key, and unsupported browsers", async () => {
    // Older Hub returning 404
    const olderViewer = makeFakeViewer({
      async pushConfig() {
        throw new ViewerRefusal("not-found");
      },
    });
    const olderSettings = new PushSettings(olderViewer, makeFakeEnv().env);
    olderSettings.update(humanLiveState());
    await flush();
    expect(
      olderSettings.root.querySelector<HTMLInputElement>('input[role="switch"]')
        ?.disabled,
    ).toBe(true);
    expect(olderSettings.root.textContent).toContain(
      "not available on this Hub",
    );

    // Hub with Web Push off (no VAPID key)
    const offViewer = makeFakeViewer({
      async pushConfig() {
        return {
          enabled: false,
          vapidPublicKey: null,
          maxDevices: 10,
          activeCount: 0,
          subscription: null,
        };
      },
    });
    const offSettings = new PushSettings(offViewer, makeFakeEnv().env);
    offSettings.update(humanLiveState());
    await flush();
    expect(
      offSettings.root.querySelector<HTMLInputElement>('input[role="switch"]')
        ?.disabled,
    ).toBe(true);
    expect(offSettings.root.textContent).toContain("off on this Hub");

    // iOS Safari not added to Home Screen
    const iosEnv = makeFakeEnv({
      hasPushManager: false,
      isAppleMobile: true,
      isStandalone: false,
    });
    const iosSettings = new PushSettings(offViewer, iosEnv.env);
    iosSettings.update(humanLiveState());
    await flush();
    expect(
      iosSettings.root.querySelector<HTMLInputElement>('input[role="switch"]')
        ?.disabled,
    ).toBe(true);
    expect(iosSettings.root.textContent).toContain("Home Screen");
  });
});

describe("ReadyBadge", () => {
  test("updates page title and app icon badge, clears at zero, and stays consistent across two windows", () => {
    const channels: {
      listeners: ((event: { data: unknown }) => void)[];
      closed: boolean;
    }[] = [];
    const createChannel = () => {
      const entry = {
        listeners: [] as ((event: { data: unknown }) => void)[],
        closed: false,
      };
      channels.push(entry);
      return {
        postMessage(data: unknown) {
          for (const peer of channels) {
            if (peer === entry || peer.closed) continue;
            for (const listener of peer.listeners) listener({ data });
          }
        },
        addEventListener(
          _type: "message",
          listener: (event: { data: unknown }) => void,
        ) {
          entry.listeners.push(listener);
        },
        close() {
          entry.closed = true;
        },
      };
    };

    const docA = { title: "Relay · Jig" };
    const docB = { title: "Relay · Jig" };
    const callsA: (number | "clear")[] = [];
    const callsB: (number | "clear")[] = [];
    const badgeA = new ReadyBadge({
      doc: docA,
      badgeHost: {
        async setAppBadge(n) {
          callsA.push(n ?? 0);
        },
        async clearAppBadge() {
          callsA.push("clear");
        },
      },
      createChannel,
    });
    const badgeB = new ReadyBadge({
      doc: docB,
      badgeHost: {
        async setAppBadge(n) {
          callsB.push(n ?? 0);
        },
        async clearAppBadge() {
          callsB.push("clear");
        },
      },
      createChannel,
    });

    badgeA.update(3);
    expect(docA.title).toBe("(3) Relay · Jig");
    expect(docB.title).toBe("(3) Relay · Jig");
    expect(callsA).toEqual([3]);
    expect(callsB).toEqual([3]);

    // Clearing at zero in window B clears both windows
    badgeB.update(0);
    expect(docA.title).toBe("Relay · Jig");
    expect(docB.title).toBe("Relay · Jig");
    expect(callsA).toEqual([3, "clear"]);
    expect(callsB).toEqual([3, "clear"]);

    badgeA.dispose();
    badgeB.dispose();
  });

  test("ignores unsupported or rejecting Badging APIs without throwing", () => {
    const doc = { title: "Relay · Jig" };
    const badge = new ReadyBadge({
      doc,
      badgeHost: {
        setAppBadge: () => Promise.reject(new Error("unsupported")),
        clearAppBadge: () => Promise.reject(new Error("unsupported")),
      },
      createChannel: () => undefined,
    });
    badge.update(2);
    expect(doc.title).toBe("(2) Relay · Jig");
    badge.update(0);
    expect(doc.title).toBe("Relay · Jig");
    badge.dispose();
  });
});
