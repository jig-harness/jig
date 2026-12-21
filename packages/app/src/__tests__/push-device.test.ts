// Scope: the visit that keeps this device's notices alive at the Hub, and
// their end when the person signs out.
import { afterEach, expect, setSystemTime, test } from "bun:test";
import type { PushConfigReply } from "@jig/protocol/web-push";
import { ViewerError, ViewerRefusal } from "../protocol.ts";
import { endDevicePush, PushVisits } from "../push-device.ts";
import { PushSettings } from "../push-settings.ts";
import { useDocument } from "./dom.ts";
import {
  flush,
  humanLiveState,
  makeFakeEnv,
  makeFakeSubscription,
  makeFakeViewer,
  type UnsubscribeSelector,
  VAPID_PUBLIC_KEY,
} from "./push-fixture.ts";

useDocument();

const ENDPOINT = "https://push.example.test/device";
const MINUTE = 60_000;
const START = Date.UTC(2026, 11, 21, 12);

afterEach(() => {
  setSystemTime();
});

function config(
  subscription: PushConfigReply["payload"]["subscription"],
  enabled = true,
): PushConfigReply["payload"] {
  return {
    enabled,
    vapidPublicKey: enabled ? VAPID_PUBLIC_KEY : null,
    maxDevices: 10,
    activeCount: 1,
    subscription,
  };
}
const MINE = {
  subscriptionId: "sub_1",
  eventKinds: ["pr-ready"],
} as const;

test("a visit tells the Hub once an hour, and again at once for another person", async () => {
  setSystemTime(START);
  const asked: (string | undefined)[] = [];
  const existing = makeFakeSubscription(ENDPOINT);
  const visits = new PushVisits(
    makeFakeViewer({
      async pushConfig(endpoint) {
        asked.push(endpoint);
        return config(MINE);
      },
    }),
    makeFakeEnv({ initialSub: existing.sub }).env,
  );
  visits.update(humanLiveState(1, "connecting"));
  await flush();
  expect(asked).toEqual([]);
  for (const minutes of [0, 1, 59]) {
    setSystemTime(START + minutes * MINUTE);
    visits.update(humanLiveState());
    await flush();
  }
  expect(asked).toEqual([ENDPOINT]);
  setSystemTime(START + 60 * MINUTE);
  visits.update(humanLiveState());
  await flush();
  expect(asked).toHaveLength(2);

  const bob = humanLiveState();
  if (!bob.authority) throw new Error("No authority");
  visits.update({
    ...bob,
    authority: { ...bob.authority, principalId: "front:bob:40example.com" },
  });
  await flush();
  expect(asked).toHaveLength(3);
  expect(existing.wasUnsubscribed()).toBe(false);
});

test("a subscription that is not this person's, or that lapsed, ends in the browser", async () => {
  const existing = makeFakeSubscription(ENDPOINT);
  new PushVisits(
    makeFakeViewer({ pushConfig: async () => config(null) }),
    makeFakeEnv({ initialSub: existing.sub }).env,
  ).update(humanLiveState());
  await flush();
  expect(existing.wasUnsubscribed()).toBe(true);
});

test("a Hub that cannot say keeps the subscription, and is asked again soon", async () => {
  setSystemTime(START);
  const existing = makeFakeSubscription(ENDPOINT);
  let asked = 0;
  const visits = new PushVisits(
    makeFakeViewer({
      async pushConfig() {
        asked += 1;
        if (asked === 1) throw new ViewerError("internal-defect");
        return config(null, false);
      },
    }),
    makeFakeEnv({ initialSub: existing.sub }).env,
  );
  visits.update(humanLiveState());
  await flush();
  visits.update(humanLiveState());
  await flush();
  expect(asked).toBe(1);
  setSystemTime(START + MINUTE);
  visits.update(humanLiveState());
  await flush();
  expect(asked).toBe(2);
  expect(existing.wasUnsubscribed()).toBe(false);
});

test("a device without a subscription asks the Hub nothing", async () => {
  let asked = 0;
  new PushVisits(
    makeFakeViewer({
      async pushConfig() {
        asked += 1;
        return config(null);
      },
    }),
    makeFakeEnv().env,
  ).update(humanLiveState());
  await flush();
  expect(asked).toBe(0);
});

test("signing out ends the notices in the browser and at the Hub, each without the other", async () => {
  for (const [hub, browser, ended] of [
    [true, true, true],
    [false, true, true],
    [true, false, true],
    [false, false, false],
  ] as const) {
    const removed: UnsubscribeSelector[] = [];
    const existing = makeFakeSubscription(ENDPOINT, {
      unsubscribeResult: browser,
    });
    const viewer = makeFakeViewer({
      pushConfig: async () => config(MINE),
      async pushUnsubscribe(selector) {
        if (!hub) throw new ViewerRefusal("offline");
        removed.push(selector);
        return { removed: true, activeCount: 0 };
      },
    });
    const { env } = makeFakeEnv({ initialSub: existing.sub });
    expect(await endDevicePush(viewer, env)).toBe(ended);
    expect(existing.wasUnsubscribed()).toBe(browser);
    expect(removed).toEqual(hub ? [{ endpoint: ENDPOINT }] : []);
  }
});

test("signing out where nothing is subscribed asks the Hub nothing, and an unreadable browser is no success", async () => {
  const viewer = makeFakeViewer({ pushConfig: async () => config(null) });
  expect(await endDevicePush(viewer, makeFakeEnv().env)).toBe(true);
  expect(
    await endDevicePush(
      viewer,
      makeFakeEnv({ getSubscriptionError: new Error("unreadable") }).env,
    ),
  ).toBe(false);
});

test("a browser whose worker lookup fails is not taken for one without a subscription", async () => {
  const had = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: { getRegistration: () => Promise.reject(new Error("unreadable")) },
  });
  try {
    const viewer = makeFakeViewer({ pushConfig: async () => config(null) });
    expect(await endDevicePush(viewer)).toBe(false);
  } finally {
    if (had) Object.defineProperty(navigator, "serviceWorker", had);
    else Reflect.deleteProperty(navigator, "serviceWorker");
  }
});

test("signing out while the switch is being turned on waits, and ends what that made", async () => {
  // Happy DOM has no locks; the second round gives it some.
  for (const locks of [false, true]) {
    let last: Promise<unknown> = Promise.resolve();
    if (locks)
      Object.defineProperty(navigator, "locks", {
        configurable: true,
        value: {
          request(
            _name: string,
            _options: unknown,
            work: () => Promise<unknown>,
          ) {
            const next = last.then(work);
            last = next.catch(() => undefined);
            return next;
          },
        },
      });
    try {
      const fake = makeFakeEnv();
      const kept = new Set<string>();
      const reply = Promise.withResolvers<void>();
      const viewer = makeFakeViewer({
        pushConfig: async () => config(null),
        async pushSubscribe({ endpoint, eventKinds }) {
          await reply.promise;
          kept.add(endpoint);
          return {
            subscriptionId: "sub_1",
            eventKinds,
            activeCount: 1,
            maxDevices: 10,
          };
        },
        async pushUnsubscribe({ endpoint = "" }) {
          return { removed: kept.delete(endpoint), activeCount: 0 };
        },
      });
      const settings = new PushSettings(viewer, fake.env);
      settings.update(humanLiveState());
      await flush();
      const toggle = settings.root.querySelector<HTMLInputElement>(
        'input[role="switch"]',
      );
      if (!toggle) throw new Error("No switch");
      toggle.checked = true;
      toggle.dispatchEvent(new window.Event("change"));
      const ended = endDevicePush(viewer, fake.env);
      await flush();
      reply.resolve();
      expect(await ended).toBe(true);
      expect(fake.createdUnsubscribed()).toBe(true);
      expect([...kept]).toEqual([]);
      settings.dispose();
    } finally {
      Reflect.deleteProperty(navigator, "locks");
    }
  }
});
