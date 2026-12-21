// Scope: a browser's push subscription and the Hub's push answers, faked for
// the tests of the settings, the visits and the sign-out.
import type {
  PushConfigReply,
  PushSubscribeReply,
  PushSubscribeRequest,
  PushUnsubscribeReply,
} from "@jig/protocol/web-push";
import type { LiveState, LiveViewer } from "../live-viewer.ts";
import { ViewerRefusal } from "../protocol.ts";
import {
  encodeBase64Url,
  type PushBrowserEnv,
  type PushSubscriptionLike,
} from "../push-device.ts";

const VAPID_PUB_BYTES = new Uint8Array(65);
VAPID_PUB_BYTES[0] = 0x04;
VAPID_PUB_BYTES.fill(0x2a, 1);
export const VAPID_PUBLIC_KEY = encodeBase64Url(VAPID_PUB_BYTES.buffer);

export const P256DH_BYTES = new Uint8Array(65);
P256DH_BYTES[0] = 0x04;
P256DH_BYTES.fill(0x11, 1);
export const AUTH_BYTES = new Uint8Array(16).fill(0x22);

export const OTHER_VAPID_PUB_BYTES = new Uint8Array(65);
OTHER_VAPID_PUB_BYTES[0] = 0x04;
OTHER_VAPID_PUB_BYTES.fill(0x5b, 1);

export function humanLiveState(
  scopeEpoch = 1,
  phase: "live" | "connecting" = "live",
): LiveState {
  return {
    authority: {
      instanceId: "inst_1",
      principalId: "front:alice:40example.com",
      principalKind: "human",
      fleetScope: "all",
      scopeDigest: "digest_1",
      grantRevision: 1,
      grantExpiresAtMs: Date.UTC(2027, 0, 5, 12),
      capabilities: ["work.read", "work.operate", "fleet.read"],
      csrfToken: "csrf-token-1",
    },
    view: undefined,
    confirmedAtMs: undefined,
    current: true,
    phase,
    problem: undefined,
    diagnostic: undefined,
    now: Date.UTC(2026, 11, 21, 12),
    scopeEpoch,
    dataVersion: 1,
  } as unknown as LiveState;
}

export function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export function makeFakeSubscription(
  endpoint: string,
  options: {
    applicationServerKey?: ArrayBuffer | ArrayBufferView | null;
    unsubscribeResult?: boolean | Error;
  } = {},
) {
  let unsubscribed = false;
  const sub: PushSubscriptionLike = {
    endpoint,
    options:
      options.applicationServerKey !== undefined
        ? { applicationServerKey: options.applicationServerKey }
        : { applicationServerKey: VAPID_PUB_BYTES.buffer },
    getKey(name) {
      return name === "p256dh" ? P256DH_BYTES.buffer : AUTH_BYTES.buffer;
    },
    async unsubscribe() {
      if (options.unsubscribeResult instanceof Error) {
        throw options.unsubscribeResult;
      }
      const ok = options.unsubscribeResult ?? true;
      if (ok) unsubscribed = true;
      return ok;
    },
  };
  return { sub, wasUnsubscribed: () => unsubscribed };
}

export function makeFakeEnv(
  options: {
    isSecureContext?: boolean;
    hasPushManager?: boolean;
    isAppleMobile?: boolean;
    isStandalone?: boolean;
    permission?: NotificationPermission | "unsupported";
    requestResult?: NotificationPermission;
    initialSub?: PushSubscriptionLike | null;
    newEndpoint?: string;
    noRegistration?: boolean;
    getSubscriptionError?: Error;
  } = {},
) {
  let currentSub: PushSubscriptionLike | null = options.initialSub ?? null;
  let permission: NotificationPermission | "unsupported" =
    options.permission ?? "default";
  let subscribeCalls = 0;
  let prompts = 0;
  let lastApplicationServerKey: Uint8Array | undefined;
  let createdTracker: ReturnType<typeof makeFakeSubscription> | undefined;
  let failGetSubscription: Error | undefined = options.getSubscriptionError;

  const env: PushBrowserEnv = {
    isSecureContext: options.isSecureContext ?? true,
    hasPushManager: options.hasPushManager ?? true,
    isAppleMobile: options.isAppleMobile ?? false,
    isStandalone: options.isStandalone ?? false,
    permission: () => permission,
    async requestPermission() {
      prompts += 1;
      const next = options.requestResult ?? "granted";
      permission = next;
      return next;
    },
    async getRegistration() {
      if (options.noRegistration) return undefined;
      return {
        pushManager: {
          async getSubscription() {
            if (failGetSubscription) throw failGetSubscription;
            return currentSub;
          },
          async subscribe(opts) {
            subscribeCalls += 1;
            lastApplicationServerKey = opts.applicationServerKey;
            createdTracker = makeFakeSubscription(
              options.newEndpoint ?? "https://push.example.test/sub/device-1",
              { applicationServerKey: opts.applicationServerKey },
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
    prompts: () => prompts,
    setPermission: (next: NotificationPermission) => {
      permission = next;
    },
    lastApplicationServerKey: () => lastApplicationServerKey,
    createdUnsubscribed: () => createdTracker?.wasUnsubscribed() ?? false,
    setGetSubscriptionError: (error: Error | undefined) => {
      failGetSubscription = error;
    },
    clearSub: () => {
      currentSub = null;
    },
  };
}

export type UnsubscribeSelector = {
  readonly endpoint?: string;
  readonly subscriptionId?: string;
};

export function makeFakeViewer(handlers: {
  pushConfig: (
    endpoint: string | undefined,
  ) => Promise<PushConfigReply["payload"]>;
  pushSubscribe?: (
    payload: PushSubscribeRequest["payload"],
  ) => Promise<PushSubscribeReply["payload"]>;
  pushUnsubscribe?: (
    selector: UnsubscribeSelector,
  ) => Promise<PushUnsubscribeReply["payload"]>;
}): LiveViewer {
  return {
    state: humanLiveState(),
    pushConfig: (endpoint: string | undefined) => handlers.pushConfig(endpoint),
    pushSubscribe: (payload: PushSubscribeRequest["payload"]) =>
      handlers.pushSubscribe
        ? handlers.pushSubscribe(payload)
        : Promise.reject(new ViewerRefusal("not-found")),
    pushUnsubscribe: (selector: UnsubscribeSelector) =>
      handlers.pushUnsubscribe
        ? handlers.pushUnsubscribe(selector)
        : Promise.reject(new ViewerRefusal("not-found")),
  } as unknown as LiveViewer;
}
