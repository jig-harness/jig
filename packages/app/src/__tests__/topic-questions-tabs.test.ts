// Scope: two tabs of one browser on the same question. The card of one never
// says that nothing came of a press while the press of either is uncertain.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { DecisionPresses, type PendingPress } from "../decision-presses.ts";
import { NEWER } from "../decision-words.ts";
import { ViewerError, ViewerRefusal } from "../protocol.ts";
import { canSend } from "../topic-questions.ts";
import { until } from "./dom.ts";
import {
  answered,
  askId,
  card,
  hubLists,
  NOW,
  pageOf,
  receipt,
  said,
} from "./topic-questions-page.ts";

const locks = Object.getOwnPropertyDescriptor(navigator, "locks");
beforeAll(() => {
  // The records only ask whether the browser has locks.
  Object.defineProperty(navigator, "locks", { configurable: true, value: {} });
});
afterAll(() => {
  if (locks) Object.defineProperty(navigator, "locks", locks);
  else Reflect.deleteProperty(navigator, "locks");
});

// A page that stays open would go on setting timers under every later test.
const pages: ReturnType<typeof pageOf>[] = [];
afterEach(() => {
  for (const page of pages.splice(0)) page.topics.dispose();
});

const NOTHING = /\bnot (sent|recorded)\b/;
const MAYBE = /may be recorded or not/;
const DAY_MS = 24 * 60 * 60_000;

type Act = "answer" | "words" | "explain" | "later";
const acts = ["words", "explain", "later"] as const;
const replies = {
  lost: () => Promise.reject(new ViewerError("no-answer")),
  busy: () => Promise.reject(new ViewerRefusal("hub-busy")),
  offline: () => Promise.reject(new ViewerRefusal("offline")),
  first: () => Promise.reject(new ViewerRefusal("already-consumed")),
  newer: () => Promise.reject(new ViewerRefusal("work-stopped")),
  recorded: () => Promise.resolve({ ...receipt, untilMs: NOW + DAY_MS }),
};
type Reply = keyof typeof replies;

/** The tabs of one browser, which share its retry records, if it has any. */
function device(hasDatabase = true) {
  let kept: unknown;
  let isStuck = false;
  let isRefusing = false;
  let mark: string | undefined = "mark";
  let isEnding = false;
  const records = {
    editPresses: async (change: (kept: unknown) => unknown) => {
      await Promise.resolve();
      if (isRefusing) throw new Error("QuotaExceededError");
      if (isEnding) mark = undefined;
      const next = change(kept);
      if (isStuck && next === undefined) throw new Error("UnknownError");
      kept = next;
    },
  };
  return {
    /** The browser removes no record. */
    set stuck(value: boolean) {
      isStuck = value;
    },
    /** The browser keeps no record and reads none. */
    set refuses(value: boolean) {
      isRefusing = value;
    },
    get kept() {
      return kept;
    },
    /** From now on this device keeps nothing, as after a failed removal. */
    endKeeping() {
      mark = undefined;
    },
    /** The same, while the browser works on its next record. */
    endKeepingLate() {
      isEnding = true;
    },
    /** A day goes by for what the browser keeps. */
    age() {
      const old = kept as { presses: readonly PendingPress[] };
      const presses = old.presses.map((press) => ({
        ...press,
        expiresAtMs: (press.expiresAtMs ?? 0) - DAY_MS - 1_000,
      }));
      kept = { ...old, presses };
    },
    async tab() {
      const next: { reply: Reply; after?: Promise<void> | undefined } = {
        reply: "recorded",
      };
      const page = pageOf(
        async () => {
          const { reply, after } = next;
          await after;
          return await replies[reply]();
        },
        new DecisionPresses(hasDatabase ? records : undefined, () => mark),
      );
      pages.push(page);
      const read = async () => {
        await page.live();
        await Bun.sleep(0);
      };
      await read();
      page.topics.open(askId);
      await read();
      return {
        ...page,
        read,
        says: () => said(page),
        async press(
          act: Act | "answer",
          reply: Reply,
          after?: Promise<void>,
          words = "Please wait.",
        ) {
          Object.assign(next, { reply, after });
          if (act === "words") page.topics.write(askId, words);
          if (act === "answer") {
            page.topics.pick(askId, "o1");
            await page.topics.answer(askId);
          } else if (act === "later") await page.topics.later(askId, true);
          else await page.topics.tell(askId, act);
          // The page reads again after each press.
          await Bun.sleep(0);
        },
      };
    },
  };
}
const again = acts.flatMap((act) =>
  (["busy", "offline"] as const).map((reply) => [act, reply] as const),
);

test.each(again)(
  "a lost %s pressed again (%s) is not denied once another tab has its receipt",
  async (act, reply) => {
    const browser = device();
    const one = await browser.tab();
    await one.press(act, "lost");
    await one.press(act, reply);
    expect(one.says()).toMatch(MAYBE);
    expect(one.says()).not.toMatch(NOTHING);
    const two = await browser.tab();
    await two.press(act, "recorded");
    expect(browser.kept).toBeUndefined();
    await one.read();
    expect(one.says()).not.toMatch(NOTHING);
    expect(one.says()).not.toMatch(MAYBE);
  },
);

test.each(again)(
  "a lost %s pressed again (%s) after another tab got its receipt is not denied",
  async (act, reply) => {
    const browser = device();
    const one = await browser.tab();
    await one.press(act, "lost");
    const two = await browser.tab();
    await two.press(act, "recorded");
    // This tab has not read yet that its press is settled.
    one.hub.cut = 1;
    await one.press(act, reply);
    expect(one.says()).toMatch(MAYBE);
    expect(one.says()).not.toMatch(NOTHING);
    await one.read();
    expect(one.says()).not.toMatch(NOTHING);
  },
);

test("a lost *Later* is not denied once another tab shows the question put aside", async () => {
  const browser = device();
  const one = await browser.tab();
  await one.press("later", "lost");
  one.hub.cut = 1;
  await one.press("later", "offline");
  const aside = hubLists([{ ...card, laterUntilMs: NOW + DAY_MS }]);
  const two = await browser.tab();
  two.hub.list = aside;
  await two.read();
  expect(browser.kept).toBeUndefined();
  one.hub.list = aside;
  await one.read();
  expect(one.says()).toStartWith("Put aside until ");
});

test.each(again)(
  "a lost %s pressed again (%s) is not denied when its record ends after a day",
  async (act, reply) => {
    const browser = device();
    const one = await browser.tab();
    await one.press(act, "lost");
    await one.press(act, reply);
    expect(one.says()).toMatch(MAYBE);
    browser.age();
    await one.read();
    expect(browser.kept).toBeUndefined();
    expect(one.says()).not.toMatch(NOTHING);
  },
);

test.each(acts)(
  "a refused %s leaves the key to the tab that took it up meanwhile",
  async (act) => {
    const browser = device();
    const one = await browser.tab();
    const two = await browser.tab();
    const refused = Promise.withResolvers<void>();
    const first = one.press(act, "busy", refused.promise);
    await until(() => one.sent.length === 1);
    await two.press(act, "lost");
    one.hub.cut = 1;
    refused.resolve();
    await first;
    // It says so at once, before it reads anything again.
    expect(one.says()).toMatch(MAYBE);
    await one.read();
    await two.read();
    for (const tab of [one, two]) {
      expect(tab.says()).toMatch(MAYBE);
      expect(tab.says()).not.toMatch(NOTHING);
    }
    await two.press(act, "recorded");
    expect(browser.kept).toBeUndefined();
    if (act === "later") return;
    const keys = [...one.sent, ...two.sent].map(
      ({ payload }) => payload.idempotencyKey,
    );
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(1);
  },
);

test.each(acts)(
  "a refused %s that no other tab took up is forgotten, and the card says so",
  async (act) => {
    const browser = device();
    const one = await browser.tab();
    await one.press(act, "busy");
    await one.read();
    expect(browser.kept).toBeUndefined();
    expect(one.says()).toMatch(NOTHING);
    expect(one.says()).not.toMatch(MAYBE);
  },
);

test.each(["busy", "offline"] as const)(
  "lost words pressed again (%s) are not denied once settled while a lost *Later* stays",
  async (reply) => {
    const browser = device();
    const one = await browser.tab();
    await one.press("later", "lost");
    await one.press("words", "lost");
    await one.press("words", reply);
    const two = await browser.tab();
    await two.press("words", "recorded");
    await one.read();
    expect(one.says()).not.toMatch(NOTHING);
    expect(one.says()).toMatch(MAYBE);
  },
);

test("a receipt stays on the card when another tab settles an older press", async () => {
  const browser = device();
  const one = await browser.tab();
  await one.press("words", "lost");
  await one.press("words", "recorded", undefined, "Ask Kim.");
  const two = await browser.tab();
  await two.press("words", "recorded");
  await one.read();
  expect(one.says()).toStartWith("Your words are recorded");
});

test("a receipt whose record the browser keeps is not repeated by the next press", async () => {
  const browser = device();
  const one = await browser.tab();
  browser.stuck = true;
  await one.press("words", "recorded");
  browser.stuck = false;
  await one.read();
  expect(one.says()).not.toMatch(MAYBE);
  await one.press("words", "recorded");
  const keys = one.sent.map(({ payload }) => payload.idempotencyKey);
  expect(new Set(keys).size).toBe(2);
});

test("words refused since an answer came first are named beside a lost *Later*", async () => {
  const browser = device();
  const one = await browser.tab();
  await one.press("later", "lost");
  one.hub.list = hubLists([
    {
      ...card,
      state: "answered",
      answerNo: 1,
      answer: {
        answerNo: 1,
        option: "o2",
        revision: card.revision,
        you: false,
        name: "Sam",
        atMs: NOW,
        received: false,
      },
      laterUntilMs: null,
    },
  ]);
  await one.press("words", "first");
  await one.read();
  expect(one.says()).toMatch(/Your words were not recorded\./);
  expect(one.says()).toMatch(MAYBE);
});

test.each(["words", "explain"] as const)(
  "lost %s are repeated with their key when the device stops keeping",
  async (act) => {
    const browser = device();
    const one = await browser.tab();
    await one.press(act, "lost");
    if (act === "words") await one.press(act, "lost", undefined, "Ask Kim.");
    browser.endKeeping();
    await one.read();
    expect(one.says()).toMatch(MAYBE);
    await one.press(act, "recorded");
    const keys = one.sent.map(({ payload }) => payload.idempotencyKey);
    expect(keys.at(-1)).toBe(keys[0]);
    await one.press(act, "recorded");
    expect(one.sent.at(-1)?.payload.idempotencyKey).not.toBe(keys[0]);
  },
);

test.each(["words", "explain"] as const)(
  "lost %s are repeated with their key when keeping ends during the press",
  async (act) => {
    const browser = device();
    const one = await browser.tab();
    await one.press(act, "lost");
    browser.endKeepingLate();
    await one.press(act, "recorded");
    const keys = one.sent.map(({ payload }) => payload.idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
    expect(one.says()).not.toMatch(MAYBE);
  },
);

test.each(["answer", ...acts] as const)(
  "without a database %s is sent once, and again with its key when the reply is lost",
  async (act) => {
    const one = await device(false).tab();
    await one.press(act, "lost");
    expect(one.sent).toHaveLength(1);
    expect(one.says()).toMatch(MAYBE);
    await one.press(act, "recorded");
    expect(one.sent).toHaveLength(2);
    // The same request: *Later* has no key, and needs none.
    expect(one.sent[1]).toEqual(one.sent[0]);
    expect(one.says()).not.toMatch(MAYBE);
    expect(one.says()).not.toMatch(NOTHING);
  },
);

const AGAIN = /Sending it again is safe/;
const EARLIER = "Your earlier answer may be recorded or not.";

test.each(["before", "after"] as const)(
  "a lost answer waits in both tabs while a newer Jig’s topic takes none, and keeps its key (second tab opened %s)",
  async (opened) => {
    const browser = device();
    const one = await browser.tab();
    const early = opened === "before" ? await browser.tab() : undefined;
    await one.press("answer", "lost");
    expect(one.says()).toMatch(AGAIN);
    const two = early ?? (await browser.tab());
    const newer = hubLists([{ ...card, closedBy: "newer" }]);
    for (const tab of [one, two]) {
      tab.hub.list = newer;
      await tab.read();
    }
    expect(one.says()).toBe(
      `Jig’s reply did not arrive, so your answer may be recorded or not. ${NEWER}`,
    );
    expect(two.says()).toBe(`${EARLIER} ${NEWER}`);
    for (const tab of [one, two]) {
      await tab.press("answer", "recorded");
      const draft = tab.topics.open(askId);
      expect(draft && canSend(draft)).toBe(false);
    }
    expect([one.sent.length, two.sent.length]).toEqual([1, 0]);
    // The newer Jig is back.
    for (const tab of [one, two]) {
      tab.hub.list = hubLists([card]);
      await tab.read();
    }
    expect(one.says()).toBe(
      "Jig’s reply did not arrive, so your answer may be recorded or not. Sending it again is safe.",
    );
    expect(two.says()).toBe(`Waits for your answer. ${EARLIER}`);
    const settled = hubLists([], [answered(1, true)]);
    two.hub.list = settled;
    await two.press("answer", "recorded");
    expect(two.sent[0]?.payload).toEqual(one.sent[0]?.payload);
    expect(browser.kept).toBeUndefined();
    one.hub.list = settled;
    await one.read();
    for (const tab of [one, two]) expect(tab.says()).not.toMatch(MAYBE);
  },
);

test("a lost answer that a newer Jig’s topic refuses is not offered again, and keeps its key", async () => {
  const browser = device();
  const one = await browser.tab();
  await one.press("answer", "lost");
  const two = await browser.tab();
  // This tab has not read yet that the topic takes no answer.
  two.hub.cut = 1;
  await two.press("answer", "newer");
  expect(two.says()).toBe(`${NEWER} ${EARLIER}`);
  two.hub.list = hubLists([{ ...card, closedBy: "newer" }]);
  await two.read();
  expect(two.says()).toBe(`${EARLIER} ${NEWER}`);
  two.hub.list = hubLists([card]);
  await two.read();
  await two.press("answer", "recorded");
  const keys = [...one.sent, ...two.sent].map(
    ({ payload }) => payload.idempotencyKey,
  );
  expect(keys).toHaveLength(3);
  expect(new Set(keys).size).toBe(1);
});

test("a browser that can’t keep an answer does not ask for it again in a newer Jig’s topic", async () => {
  const browser = device();
  const one = await browser.tab();
  browser.refuses = true;
  await one.press("answer", "recorded");
  const cannot = "This browser can’t keep this press.";
  expect(one.says()).toBe(`${cannot} Allow site storage and try again.`);
  one.hub.list = hubLists([{ ...card, closedBy: "newer" }]);
  await one.read();
  expect(one.says()).toBe(`${cannot} ${NEWER}`);
  expect(one.sent).toHaveLength(0);
});
