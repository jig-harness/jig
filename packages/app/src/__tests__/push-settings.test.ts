// Scope: unit tests for PushSettings (per-device switch, plain-word event
// kinds, older-Hub / disabled-Hub / 10-device-cap handling) and ReadyBadge
// (page title, Badging API, and multi-window consistency).
import { describe, expect, test } from "bun:test";
import type {
  PushEventKind,
  PushSubscribeRequest,
} from "@jig/protocol/web-push";
import { ViewerError, ViewerRefusal } from "../protocol.ts";
import {
  decodeBase64Url,
  encodeBase64Url,
  type PushBrowserEnv,
  type PushSubscriptionLike,
} from "../push-device.ts";
import { PUSH_EVENT_LABELS, PushSettings } from "../push-settings.ts";
import { ReadyBadge } from "../ready-badge.ts";
import { useDocument } from "./dom.ts";
import {
  AUTH_BYTES,
  flush,
  humanLiveState,
  makeFakeEnv,
  makeFakeSubscription,
  makeFakeViewer,
  OTHER_VAPID_PUB_BYTES,
  P256DH_BYTES,
  type UnsubscribeSelector,
  VAPID_PUBLIC_KEY,
} from "./push-fixture.ts";

useDocument();

describe("PushSettings", () => {
  for (const change of ["denied", "withdrawn", "expired"] as const) {
    test(`shows Off when the browser's permission or subscription is ${change}`, async () => {
      const existing = makeFakeSubscription("https://push.example.test/device");
      const fakeEnv = makeFakeEnv({
        initialSub: existing.sub,
        permission: change === "denied" ? "denied" : "granted",
      });
      const viewer = makeFakeViewer({
        async pushConfig(endpoint) {
          return {
            enabled: true,
            vapidPublicKey: VAPID_PUBLIC_KEY,
            maxDevices: 10,
            activeCount: 1,
            subscription: endpoint
              ? { subscriptionId: "sub_1", eventKinds: ["pr-ready"] }
              : null,
          };
        },
      });
      const settings = new PushSettings(viewer, fakeEnv.env);
      settings.update(humanLiveState());
      await flush();
      const toggle = settings.root.querySelector<HTMLInputElement>(
        'input[role="switch"]',
      );
      expect(toggle?.checked).toBe(change !== "denied");
      if (change === "withdrawn") fakeEnv.setPermission("denied");
      if (change === "expired") fakeEnv.clearSub();
      settings.update(humanLiveState(1, "connecting"));
      settings.update(humanLiveState());
      await flush();
      expect(fakeEnv.prompts()).toBe(0);
      expect(toggle?.checked).toBe(false);
      settings.dispose();
    });
  }

  test("says after how long without a visit the notices stop, where they do", async () => {
    for (const [termDays, said] of [
      [
        7,
        "Notices stop if you don’t open the dashboard on this device for 7 days.",
      ],
      [
        1,
        "Notices stop if you don’t open the dashboard on this device for a day.",
      ],
      [undefined, undefined],
    ] as const) {
      const settings = new PushSettings(
        makeFakeViewer({
          pushConfig: async () => ({
            enabled: true,
            vapidPublicKey: VAPID_PUBLIC_KEY,
            maxDevices: 10,
            activeCount: 0,
            subscription: null,
            ...(termDays ? { termDays } : {}),
          }),
        }),
        makeFakeEnv().env,
      );
      settings.update(humanLiveState());
      await flush();
      const term = settings.root.querySelector<HTMLElement>(".push-term");
      expect(term?.hidden).toBe(said === undefined);
      if (said) expect(term?.textContent).toContain(said);
      settings.dispose();
    }
  });

  test("renders the four event kinds in plain words and toggles device subscription on, updates kinds, and turns off", async () => {
    const subscribedCalls: PushSubscribeRequest["payload"][] = [];
    const unsubscribedSelectors: UnsubscribeSelector[] = [];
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
      async pushUnsubscribe(selector) {
        unsubscribedSelectors.push(selector);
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

    expect(unsubscribedSelectors).toEqual([
      { endpoint: "https://push.example.test/sub/device-1" },
    ]);
    expect(fakeEnv.createdUnsubscribed()).toBe(true);
    expect(toggle.checked).toBe(false);
  });

  test("unchecking the last event kind while on disables notifications cleanly", async () => {
    const initial = makeFakeSubscription("https://push.example.test/sub/only");
    const unsubscribed: UnsubscribeSelector[] = [];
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
      async pushUnsubscribe(selector) {
        unsubscribed.push(selector);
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

    expect(unsubscribed).toEqual([
      { endpoint: "https://push.example.test/sub/only" },
    ]);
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

  test("shows Off when the person blocks notices elsewhere and comes back to this page", async () => {
    const existing = makeFakeSubscription("https://push.example.test/device");
    const fakeEnv = makeFakeEnv({
      initialSub: existing.sub,
      permission: "granted",
    });
    const viewer = makeFakeViewer({
      async pushConfig(endpoint) {
        return {
          enabled: true,
          vapidPublicKey: VAPID_PUBLIC_KEY,
          maxDevices: 10,
          activeCount: 1,
          subscription: endpoint
            ? { subscriptionId: "sub_1", eventKinds: ["pr-ready"] }
            : null,
        };
      },
    });
    const settings = new PushSettings(viewer, fakeEnv.env);
    settings.update(humanLiveState());
    await flush();
    const toggle = settings.root.querySelector<HTMLInputElement>(
      'input[role="switch"]',
    );
    expect(toggle?.checked).toBe(true);
    fakeEnv.setPermission("denied");
    document.dispatchEvent(new Event("visibilitychange"));
    await flush();
    expect(toggle?.checked).toBe(false);
    settings.dispose();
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
    // A Hub that cannot send shows nothing that cannot work.
    expect(olderSettings.root.hidden).toBe(true);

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
    expect(offSettings.root.hidden).toBe(true);

    // iOS Safari not added to Home Screen: no advice to install for a Hub that
    // cannot send, the way there for one that can.
    const iosEnv = makeFakeEnv({
      hasPushManager: false,
      isAppleMobile: true,
      isStandalone: false,
    });
    const iosOff = new PushSettings(offViewer, iosEnv.env);
    iosOff.update(humanLiveState());
    await flush();
    expect(iosOff.root.hidden).toBe(true);
    const onViewer = makeFakeViewer({
      async pushConfig() {
        return {
          enabled: true,
          vapidPublicKey: VAPID_PUBLIC_KEY,
          maxDevices: 10,
          activeCount: 0,
          subscription: null,
        };
      },
    });
    const iosSettings = new PushSettings(onViewer, iosEnv.env);
    iosSettings.update(humanLiveState());
    await flush();
    expect(iosSettings.root.hidden).toBe(false);
    expect(
      iosSettings.root.querySelector<HTMLInputElement>('input[role="switch"]')
        ?.disabled,
    ).toBe(true);
    expect(iosSettings.root.textContent).toContain("Home Screen");
  });

  test("refuses enabling with zero kinds checked instead of silently re-enabling all kinds", async () => {
    const fakeEnv = makeFakeEnv({ permission: "granted" });
    const viewer = makeFakeViewer({
      async pushConfig() {
        return {
          enabled: true,
          vapidPublicKey: VAPID_PUBLIC_KEY,
          maxDevices: 10,
          activeCount: 0,
          subscription: null,
        };
      },
    });
    const settings = new PushSettings(viewer, fakeEnv.env);
    settings.update(humanLiveState());
    await flush();

    for (const box of settings.root.querySelectorAll<HTMLInputElement>(
      ".push-kind input",
    )) {
      box.checked = false;
      box.dispatchEvent(new window.Event("change"));
    }
    const toggle = settings.root.querySelector<HTMLInputElement>(
      'input[role="switch"]',
    );
    if (!toggle) throw new Error("missing switch");
    toggle.checked = true;
    toggle.dispatchEvent(new window.Event("change"));
    await flush();

    expect(toggle.checked).toBe(false);
    expect(fakeEnv.subscribeCalls()).toBe(0);
    expect(settings.root.textContent).toContain(
      "Select at least one notification type first.",
    );
  });

  test("preserves Hub-confirmed kind selection when saving preference changes fails", async () => {
    const initial = makeFakeSubscription("https://push.example.test/sub/keep");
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
            subscriptionId: "sub_keep",
            eventKinds: ["need-parked", "pr-ready"],
          },
        };
      },
      async pushSubscribe() {
        throw new ViewerError("offline");
      },
    });
    const settings = new PushSettings(viewer, fakeEnv.env);
    settings.update(humanLiveState());
    await flush();

    const prReadyBox = settings.root.querySelector<HTMLInputElement>(
      'input[value="pr-ready"]',
    );
    if (!prReadyBox) throw new Error("missing checkbox");
    expect(prReadyBox.checked).toBe(true);
    prReadyBox.checked = false;
    prReadyBox.dispatchEvent(new window.Event("change"));
    await flush();

    // Reverted back to Hub-confirmed state after failure!
    expect(prReadyBox.checked).toBe(true);
  });

  test("re-enrolls cleanly when the browser subscription uses an old rotated VAPID key", async () => {
    const stale = makeFakeSubscription("https://push.example.test/sub/old", {
      applicationServerKey: OTHER_VAPID_PUB_BYTES.buffer,
    });
    const subscribed: PushSubscribeRequest["payload"][] = [];
    const fakeEnv = makeFakeEnv({
      permission: "granted",
      initialSub: stale.sub,
      newEndpoint: "https://push.example.test/sub/rotated",
    });
    const viewer = makeFakeViewer({
      async pushConfig() {
        return {
          enabled: true,
          vapidPublicKey: VAPID_PUBLIC_KEY,
          maxDevices: 10,
          activeCount: 1,
          subscription: {
            subscriptionId: "sub_old",
            eventKinds: ["pr-ready"],
          },
        };
      },
      async pushSubscribe(payload) {
        subscribed.push(payload);
        return {
          subscriptionId: "sub_new",
          eventKinds: payload.eventKinds,
          activeCount: 1,
          maxDevices: 10,
        };
      },
    });
    const settings = new PushSettings(viewer, fakeEnv.env);
    settings.update(humanLiveState());
    await flush();

    const toggle = settings.root.querySelector<HTMLInputElement>(
      'input[role="switch"]',
    );
    expect(toggle?.checked).toBe(false);
    expect(settings.root.textContent).toContain("rotated its push key");

    if (!toggle) throw new Error("missing switch");
    toggle.checked = true;
    toggle.dispatchEvent(new window.Event("change"));
    await flush();

    expect(stale.wasUnsubscribed()).toBe(true);
    expect(fakeEnv.subscribeCalls()).toBe(1);
    expect(subscribed[0]?.endpoint).toBe(
      "https://push.example.test/sub/rotated",
    );
    expect(toggle.checked).toBe(true);
  });

  test("keeps fresh browser subscription on inconclusive transport timeout instead of orphaning a Hub slot", async () => {
    const fakeEnv = makeFakeEnv({ permission: "granted" });
    const viewer = makeFakeViewer({
      async pushConfig() {
        return {
          enabled: true,
          vapidPublicKey: VAPID_PUBLIC_KEY,
          maxDevices: 10,
          activeCount: 0,
          subscription: null,
        };
      },
      async pushSubscribe() {
        throw new ViewerError("offline");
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
    expect(fakeEnv.createdUnsubscribed()).toBe(false);
  });

  test("recovers from transient initial push.config failure via Try again button and on live reconnect", async () => {
    let calls = 0;
    const fakeEnv = makeFakeEnv({ permission: "granted" });
    const viewer = makeFakeViewer({
      async pushConfig() {
        calls += 1;
        if (calls === 1) throw new ViewerError("offline");
        return {
          enabled: true,
          vapidPublicKey: VAPID_PUBLIC_KEY,
          maxDevices: 10,
          activeCount: 0,
          subscription: null,
        };
      },
    });
    const settings = new PushSettings(viewer, fakeEnv.env);
    settings.update(humanLiveState(1, "live"));
    await flush();

    const retry = settings.root.querySelector<HTMLButtonElement>("button");
    expect(retry?.textContent).toBe("Try again");
    retry?.click();
    await flush();

    expect(calls).toBe(2);
    expect(
      settings.root.querySelector<HTMLInputElement>('input[role="switch"]')
        ?.disabled,
    ).toBe(false);

    // Also retries automatically on connecting -> live transition.
    calls = 0;
    const settings2 = new PushSettings(viewer, fakeEnv.env);
    settings2.update(humanLiveState(1, "live"));
    await flush();
    expect(calls).toBe(1);
    settings2.update(humanLiveState(1, "connecting"));
    settings2.update(humanLiveState(1, "live"));
    await flush();
    expect(calls).toBe(2);
    expect(
      settings2.root.querySelector<HTMLInputElement>('input[role="switch"]')
        ?.disabled,
    ).toBe(false);
  });

  test("unsubscribes Hub by subscriptionId if browser getSubscription fails, and surfaces failed browser unsubscribe", async () => {
    const stuck = makeFakeSubscription("https://push.example.test/sub/stuck", {
      unsubscribeResult: false,
    });
    const unsubscribed: UnsubscribeSelector[] = [];
    const fakeEnv = makeFakeEnv({
      permission: "granted",
      initialSub: stuck.sub,
    });
    const viewer = makeFakeViewer({
      async pushConfig() {
        return {
          enabled: true,
          vapidPublicKey: VAPID_PUBLIC_KEY,
          maxDevices: 10,
          activeCount: 1,
          subscription: {
            subscriptionId: "sub_stuck",
            eventKinds: ["pr-ready"],
          },
        };
      },
      async pushUnsubscribe(selector) {
        unsubscribed.push(selector);
        return { removed: true, activeCount: 0 };
      },
    });
    const settings = new PushSettings(viewer, fakeEnv.env);
    settings.update(humanLiveState());
    await flush();

    // Case 1: browser unsubscribe() returns false -> Hub removed, warning surfaced.
    const toggle = settings.root.querySelector<HTMLInputElement>(
      'input[role="switch"]',
    );
    if (!toggle) throw new Error("missing switch");
    toggle.checked = false;
    toggle.dispatchEvent(new window.Event("change"));
    await flush();

    expect(unsubscribed).toEqual([
      { endpoint: "https://push.example.test/sub/stuck" },
    ]);
    expect(toggle.checked).toBe(false);
    expect(settings.root.textContent).toContain(
      "browser did not clear its push subscription",
    );

    // Case 2: browser getSubscription() rejects during disable -> Hub unsubscribes by subscriptionId.
    unsubscribed.length = 0;
    const fakeEnv2 = makeFakeEnv({
      permission: "granted",
      initialSub: makeFakeSubscription("https://push.example.test/sub/ok").sub,
    });
    const settings2 = new PushSettings(viewer, fakeEnv2.env);
    settings2.update(humanLiveState());
    await flush();
    fakeEnv2.setGetSubscriptionError(new Error("push db broken"));

    const toggle2 = settings2.root.querySelector<HTMLInputElement>(
      'input[role="switch"]',
    );
    if (!toggle2) throw new Error("missing switch");
    toggle2.checked = false;
    toggle2.dispatchEvent(new window.Event("change"));
    await flush();

    expect(unsubscribed).toEqual([{ subscriptionId: "sub_stuck" }]);
    expect(toggle2.checked).toBe(false);
    expect(settings2.root.textContent).toContain(
      "browser push state could not be read",
    );
  });

  test("completes initial push.config cleanly when no service worker registration exists", async () => {
    const fakeEnv = makeFakeEnv({
      permission: "granted",
      noRegistration: true,
    });
    const viewer = makeFakeViewer({
      async pushConfig() {
        return {
          enabled: true,
          vapidPublicKey: VAPID_PUBLIC_KEY,
          maxDevices: 10,
          activeCount: 0,
          subscription: null,
        };
      },
    });
    const settings = new PushSettings(viewer, fakeEnv.env);
    settings.update(humanLiveState());
    await flush();

    const toggle = settings.root.querySelector<HTMLInputElement>(
      'input[role="switch"]',
    );
    expect(toggle?.disabled).toBe(false);
    if (!toggle) throw new Error("missing switch");
    toggle.checked = true;
    toggle.dispatchEvent(new window.Event("change"));
    await flush();

    expect(toggle.checked).toBe(false);
    expect(settings.root.textContent).toContain("Service worker is not ready");
  });

  test("stops cleanly and detaches late browser subscriptions if disposed or scope changes during prompts", async () => {
    // Case 1: scope changes while requestPermission() is pending -> never subscribes or mutates new scope.
    let resolvePermission: ((p: NotificationPermission) => void) | undefined;
    const hubSubCalls: PushSubscribeRequest["payload"][] = [];
    let browserSubCalls = 0;
    const permEnv: PushBrowserEnv = {
      isSecureContext: true,
      hasPushManager: true,
      isAppleMobile: false,
      isStandalone: false,
      permission: () => "default",
      requestPermission: () =>
        new Promise((resolve) => {
          resolvePermission = resolve;
        }),
      async getRegistration() {
        return {
          pushManager: {
            async getSubscription() {
              return null;
            },
            async subscribe() {
              browserSubCalls += 1;
              return makeFakeSubscription("https://push.example.test/sub/late")
                .sub;
            },
          },
        };
      },
    };
    const viewer = makeFakeViewer({
      async pushConfig() {
        return {
          enabled: true,
          vapidPublicKey: VAPID_PUBLIC_KEY,
          maxDevices: 10,
          activeCount: 0,
          subscription: null,
        };
      },
      async pushSubscribe(payload) {
        hubSubCalls.push(payload);
        return {
          subscriptionId: "sub_late",
          eventKinds: payload.eventKinds,
          activeCount: 1,
          maxDevices: 10,
        };
      },
    });
    const settings1 = new PushSettings(viewer, permEnv);
    settings1.update(humanLiveState(1));
    await flush();
    const toggle1 = settings1.root.querySelector<HTMLInputElement>(
      'input[role="switch"]',
    );
    if (!toggle1) throw new Error("missing switch");
    toggle1.checked = true;
    toggle1.dispatchEvent(new window.Event("change"));
    await flush();

    // Scope changes while permission prompt is open!
    settings1.update(humanLiveState(2));
    resolvePermission?.("granted");
    await flush();

    expect(browserSubCalls).toBe(0);
    expect(hubSubCalls).toHaveLength(0);
    expect(toggle1.checked).toBe(false);

    // Case 2: dispose() called while pushManager.subscribe() is in flight -> late subscription is detached immediately.
    const lateSub = makeFakeSubscription(
      "https://push.example.test/sub/late-sub",
    );
    let resolveSub: ((s: PushSubscriptionLike) => void) | undefined;
    const subEnv: PushBrowserEnv = {
      isSecureContext: true,
      hasPushManager: true,
      isAppleMobile: false,
      isStandalone: false,
      permission: () => "granted",
      requestPermission: async () => "granted",
      async getRegistration() {
        return {
          pushManager: {
            async getSubscription() {
              return null;
            },
            subscribe: () =>
              new Promise((resolve) => {
                resolveSub = resolve;
              }),
          },
        };
      },
    };
    const settings2 = new PushSettings(viewer, subEnv);
    settings2.update(humanLiveState(1));
    await flush();
    const toggle2 = settings2.root.querySelector<HTMLInputElement>(
      'input[role="switch"]',
    );
    if (!toggle2) throw new Error("missing switch");
    toggle2.checked = true;
    toggle2.dispatchEvent(new window.Event("change"));
    await flush();

    settings2.dispose();
    resolveSub?.(lateSub.sub);
    await flush();

    expect(lateSub.wasUnsubscribed()).toBe(true);
    expect(hubSubCalls).toHaveLength(0);
    expect(toggle2.checked).toBe(false);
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

    badgeA.setScope("inst_1\0alice\0digest_1");
    badgeB.setScope("inst_1\0alice\0digest_1");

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

    // Repeated explicit clear still forwards clearAppBadge so background SW
    // push counts are overwritten by live dashboard state.
    badgeA.clear(false);
    expect(callsA).toEqual([3, "clear", "clear"]);

    // Peer messages from a different grant scope or after scope loss are ignored.
    badgeB.setScope("inst_1\0bob\0digest_2");
    badgeA.update(5);
    expect(docA.title).toBe("(5) Relay · Jig");
    expect(docB.title).toBe("Relay · Jig");

    badgeA.setScope(undefined);
    expect(docA.title).toBe("Relay · Jig");
    badgeB.update(7);
    expect(docA.title).toBe("Relay · Jig");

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
    badge.setScope("inst_1\0alice\0digest_1");
    badge.update(2);
    expect(doc.title).toBe("(2) Relay · Jig");
    badge.update(0);
    expect(doc.title).toBe("Relay · Jig");
    badge.dispose();
  });
});
