// Scope: the Inbox line that says once that a device can get notices for an
// agent's questions: to whom, when, and never a second time.
import { expect, spyOn, test } from "bun:test";
import type { PushConfigReply, PushEventKind } from "@jig/protocol/web-push";
import { QuestionOffer } from "../question-offer.ts";
import { useDocument } from "./dom.ts";
import {
  flush,
  humanLiveState,
  makeFakeEnv,
  makeFakeSubscription,
  makeFakeViewer,
  VAPID_PUBLIC_KEY,
} from "./push-fixture.ts";

useDocument();

const { sub } = makeFakeSubscription("https://push.example.test/device");

/** Another app stands before the page, or this page does. */
const pageIs = (value: DocumentVisibilityState) =>
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value,
  });

/** The line on a device that has these kinds on, or none, after one update. */
async function offer(
  kinds: readonly PushEventKind[] | null,
  {
    offered = true,
    waits = true,
    isOn = true,
    isLive = true,
    isOpen = true,
    isAway = false,
  } = {},
) {
  let asked = 0;
  const viewer = makeFakeViewer({
    async pushConfig(): Promise<PushConfigReply["payload"]> {
      asked += 1;
      if (isAway) pageIs("hidden");
      return {
        enabled: true,
        vapidPublicKey: VAPID_PUBLIC_KEY,
        maxDevices: 10,
        activeCount: 1,
        subscription: kinds && {
          subscriptionId: "sub_1",
          eventKinds: [...kinds],
        },
        ...(offered ? { questionNotices: true as const } : {}),
      };
    },
  });
  const { env } = makeFakeEnv({
    initialSub: isOn ? sub : null,
    permission: isOn ? "granted" : "default",
  });
  let shown: Node | undefined;
  const line = new QuestionOffer(
    viewer,
    (next) => {
      shown = next;
      if (isOpen) document.body.replaceChildren(...(next ? [next] : []));
    },
    env,
  );
  const state = humanLiveState(1, isLive ? "live" : "connecting");
  line.update(state, waits);
  await flush();
  return {
    line,
    asked: () => asked,
    text: () => shown?.textContent ?? "",
    href: () =>
      (shown as HTMLElement | undefined)
        ?.querySelector("a")
        ?.getAttribute("href"),
  };
}

test("a first question that waits brings the line once on a device that gets other notices", async () => {
  const first = await offer(["need-parked"]);
  expect(first.text()).toBe(
    "Jig can also notify this device when an agent has questions for you. Turn it on in Account",
  );
  expect(first.href()).toEndWith("#account");
  // It stays while the page is open, and the Hub is asked no second time.
  first.line.update(humanLiveState(), true);
  await flush();
  expect([first.text().length > 0, first.asked()]).toEqual([true, 1]);
  // Another person at this device does not see what was meant for the first.
  first.line.update(humanLiveState(2), true);
  await flush();
  expect(first.text()).toBe("");

  const second = await offer(["need-parked"]);
  expect([second.text(), second.asked()]).toEqual(["", 0]);
});

test("the line stays away where it is of no use, and may still come later", async () => {
  for (const [kinds, options, asks] of [
    [["need-parked"], { waits: false }, 0],
    [["need-parked"], { isLive: false }, 0],
    [null, { isOn: false }, 0],
    [null, {}, 1],
    [["topic-questions"], {}, 1],
    [["need-parked"], { offered: false }, 1],
  ] as const) {
    const { text, asked } = await offer(kinds, options);
    expect([text(), asked()]).toEqual(["", asks]);
  }
  expect((await offer(["pr-ready"])).text()).not.toBe("");
});

test("a line that comes after the person left the Inbox or the app is not the one time", async () => {
  window.localStorage.clear();
  const left = await offer(["need-parked"], { isOpen: false });
  expect(left.asked()).toBe(1);
  const away = await offer(["need-parked"], { isAway: true });
  pageIs("visible");
  // It stands there when they come back to this page.
  expect(away.text()).not.toBe("");
  expect((await offer(["need-parked"])).text()).not.toBe("");
  expect((await offer(["need-parked"])).text()).toBe("");
});

test("a read that fails or finds no device yet is made again later", async () => {
  window.localStorage.clear();
  const replies: (Error | readonly PushEventKind[] | null)[] = [
    new Error("no connection"),
    null,
    ["need-parked"],
  ];
  const asked: string[] = [];
  const viewer = makeFakeViewer({
    async pushConfig(endpoint): Promise<PushConfigReply["payload"]> {
      asked.push(String(endpoint));
      const kinds = replies.shift();
      if (kinds instanceof Error) throw kinds;
      return {
        enabled: true,
        vapidPublicKey: VAPID_PUBLIC_KEY,
        maxDevices: 10,
        activeCount: 1,
        subscription: kinds
          ? { subscriptionId: "sub_1", eventKinds: [...kinds] }
          : null,
        questionNotices: true,
      };
    },
  });
  const { env } = makeFakeEnv({ initialSub: null, permission: "granted" });
  let text = "";
  const line = new QuestionOffer(
    viewer,
    (next) => {
      document.body.replaceChildren(...(next ? [next] : []));
      text = document.body.textContent;
    },
    env,
  );
  let nowMs = 1_000_000;
  const clock = spyOn(performance, "now").mockImplementation(() => nowMs);
  const update = async () => {
    line.update(humanLiveState(), true);
    line.update(humanLiveState(), true);
    await flush();
    return [asked.length, text !== ""];
  };
  try {
    // This device gets no notices yet, and nobody asks the Hub about it.
    expect(await update()).toEqual([0, false]);
    await (await env.getRegistration())?.pushManager?.subscribe({
      userVisibleOnly: true,
      applicationServerKey: new Uint8Array(),
    });
    expect(await update()).toEqual([1, false]);
    // Not with each change of the Inbox, but after a minute.
    expect(await update()).toEqual([1, false]);
    nowMs += 60_000;
    expect(await update()).toEqual([2, false]);
    nowMs += 60_000;
    expect(await update()).toEqual([3, true]);
    nowMs += 60_000;
    expect(await update()).toEqual([3, true]);
  } finally {
    clock.mockRestore();
  }
});
