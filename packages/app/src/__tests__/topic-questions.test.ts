// Scope: what the page keeps of agents' questions between the Hub's answers:
// one key for one press, what a refusal and a lost reply leave, whose answer a
// press may change, and what ends with the person's access.
import { expect, test } from "bun:test";
import type {
  DecisionCard,
  DecisionListed,
} from "@jig/protocol/decision-calls";
import { DecisionPanel } from "../decision-panel.ts";
import { versions as versionsOf } from "../decision-parts.ts";
import { UNREAD } from "../decision-words.ts";
import { ViewerError, ViewerRefusal } from "../protocol.ts";
import { canSend, type Draft } from "../topic-questions.ts";
import { until, useDocument } from "./dom.ts";
import {
  NOW,
  askId,
  card,
  answered,
  hubLists,
  pageOf,
  receipt,
  said,
} from "./topic-questions-page.ts";

useDocument();

test("a lost reply is sent again with its key, and another choice with a new one", async () => {
  let fails = true;
  const page = pageOf(() =>
    fails
      ? Promise.reject(new ViewerError("internal-defect"))
      : Promise.resolve(receipt),
  );
  await page.live();
  page.topics.open(askId);
  page.topics.pick(askId, "o1");
  await page.topics.answer(askId);
  expect(said(page)).toBe(
    "Jig’s reply did not arrive, so your answer may be recorded or not. Sending it again is safe.",
  );
  // A refusal for want of a connection says nothing of the press before.
  page.topics.pick(askId, "o1");
  fails = false;
  await page.topics.answer(askId);
  page.topics.pick(askId, "o2");
  await page.topics.answer(askId);
  const keys = page.sent.map(({ payload }) => payload.idempotencyKey);
  expect(keys[1]).toBe(keys[0] ?? "");
  expect(keys[2]).not.toBe(keys[0]);
  expect(page.sent.map(({ payload }) => payload.answerSeen)).toEqual([0, 0, 1]);
});

test("a press under way takes no second one", async () => {
  const reply = Promise.withResolvers<object>();
  const page = pageOf(() => reply.promise);
  await page.live();
  page.topics.open(askId);
  page.topics.pick(askId, "o1");
  const first = page.topics.answer(askId);
  await page.topics.answer(askId);
  reply.resolve(receipt);
  await first;
  await page.topics.answer(askId);
  expect(page.sent).toHaveLength(1);
});

test("an answer that came meanwhile is changed only once the person has seen it", async () => {
  const page = pageOf(() =>
    Promise.reject(new ViewerRefusal("already-consumed")),
  );
  await page.live();
  page.topics.open(askId);
  page.topics.pick(askId, "o2");
  page.hub.list = hubLists([], [answered(1, false)]);
  await page.topics.answer(askId);
  await Bun.sleep(0);
  expect(said(page)).toBe(
    "Sam answered this today. Your answer was not recorded.",
  );
  const draft = page.topics.open(askId);
  expect(draft && canSend(draft)).toBe(false);
  page.topics.showNow(askId);
  page.topics.pick(askId, "o2");
  await page.topics.answer(askId);
  expect(page.sent.map(({ payload }) => payload.answerSeen)).toEqual([0, 1]);
});

test("a list read before the answer does not take the answer back", async () => {
  const page = pageOf(() => Promise.resolve(receipt));
  await page.live();
  page.topics.open(askId);
  page.topics.pick(askId, "o1");
  await page.topics.answer(askId);
  await Bun.sleep(0);
  expect(page.hub.reads).toBe(2);
  expect(said(page)).toStartWith("Recorded ");
});

test("a read that a broken connection cut off is made again soon, and then less often", async () => {
  const page = pageOf(() => Promise.reject(new TypeError("Failed to fetch")));
  await page.live();
  page.topics.open(askId);
  page.topics.pick(askId, "o1");
  page.hub.list = hubLists([], [answered(1, true)]);
  page.hub.cut = 2;
  await page.topics.answer(askId);
  await Bun.sleep(0);
  expect(said(page)).toStartWith("Jig’s reply did not arrive");
  expect(page.hub.reads).toBe(2);
  await page.live({}, 1_000);
  expect(page.hub.reads).toBe(2);
  await page.live({}, 1_000);
  expect(page.hub.reads).toBe(3);
  await page.live({}, 3_000);
  expect(page.hub.reads).toBe(3);
  await page.live({}, 1_000);
  expect(page.hub.reads).toBe(4);
  expect(said(page)).toStartWith("Recorded ");
});

test("without any news of the feed the page reads again when it is time", async () => {
  const page = pageOf(() => Promise.resolve(receipt));
  // After a read that was cut off the next one is due in two seconds.
  page.hub.cut = 1;
  await page.live();
  expect([page.hub.reads, page.topics.count]).toEqual([1, 0]);
  page.pass(2_000);
  await Bun.sleep(2_200);
  expect([page.hub.reads, page.topics.count]).toEqual([2, 1]);
  // Without a connection, and after its end, it reads nothing.
  page.hub.cut = 2;
  await page.live({}, 30_000);
  await page.live({ phase: "offline" }, 0);
  page.pass(60_000);
  await Bun.sleep(2_200);
  expect(page.hub.reads).toBe(3);
  await page.live({ phase: "live" }, 0);
  expect(page.hub.reads).toBe(4);
  page.topics.dispose();
  page.pass(60_000);
  await Bun.sleep(4_200);
  expect(page.hub.reads).toBe(4);
}, 15_000);

test("every part of the list is read, and only what was put aside is not counted", async () => {
  const many = Array.from({ length: 120 }, (_, index) => ({
    ...card,
    askId: `ask_${String(index).padStart(32, "0")}`,
    number: index + 1,
    laterUntilMs: index < 50 ? NOW + 3_600_000 : null,
  }));
  const page = pageOf(() => Promise.resolve({ untilMs: null }));
  const part = (from: number, to: number, next?: string): DecisionListed => ({
    ...hubLists(many.slice(from, to)),
    waitingInAll: 120,
    ...(next ? { next } : {}),
  });
  const [gone] = many.slice(60);
  if (!gone) throw new Error("no card");
  page.hub.parts = {
    "": part(0, 50, "two"),
    two: part(50, 100, "three"),
    // One of the second part was answered while the third was asked for.
    three: {
      ...part(100, 120),
      waitingInAll: 119,
      settled: [{ ...answered(1, false), askId: gone.askId }],
    },
  };
  await page.live();
  await until(() => page.hub.reads === 3);
  await Bun.sleep(0);
  expect(page.topics.aside()).toHaveLength(50);
  const waiting = page.topics.waiting().map(({ number }) => number);
  expect(waiting).toEqual(
    many.slice(50).flatMap(({ number }) => (number === 61 ? [] : [number])),
  );
  expect(page.topics.count).toBe(69);
  // A part that fails leaves the list of before whole.
  page.hub.parts = { "": part(0, 50, "two"), two: undefined as never };
  page.hub.list = undefined as never;
  await page.live();
  expect(page.topics.count).toBe(69);
}, 15_000);

test("a question that came while the parts were read is counted", async () => {
  const later = { ...card, askId: `ask_${"3".repeat(32)}`, number: 2 };
  const page = pageOf(() => Promise.resolve({}));
  page.hub.parts = {
    "": { ...hubLists([card]), waitingInAll: 2, next: "two" },
    // The third stands before this place, so no part of this read has it.
    two: { ...hubLists([later]), waitingInAll: 3 },
  };
  await page.live();
  await until(() => page.topics.count === 3);
  expect(page.topics.waiting()).toHaveLength(2);
});

test("a list that can't be read is never taken for an empty or a new one", async () => {
  const page = pageOf(() => Promise.resolve({}));
  page.hub.fails = new ViewerError("internal");
  await page.live();
  expect([page.topics.unread, page.topics.count]).toEqual([true, 0]);
  page.topics.open(askId);
  await page.live();
  expect(said(page)).toBe(UNREAD);
  page.hub.fails = undefined;
  await page.live();
  expect([page.topics.unread, page.topics.count]).toEqual([false, 1]);
  expect(said(page)).toStartWith("Waits for your answer.");
  // The list of before stays, and is called old.
  page.hub.fails = new ViewerError("internal");
  await page.live();
  expect([page.topics.unread, page.topics.count]).toEqual([true, 1]);
  expect(said(page)).toStartWith("Waits for your answer.");
  // Another person hears nothing of it, and neither does one short cut.
  page.hub.fails = undefined;
  page.hub.cut = 2;
  await page.live({ scopeEpoch: 2 });
  expect(page.topics.unread).toBe(false);
  await page.live();
  expect(page.topics.unread).toBe(true);
  // A Hub that has no such call has no questions.
  page.hub.fails = new ViewerError("not-found");
  await page.live();
  expect([page.topics.unread, page.topics.count]).toEqual([false, 0]);
});

test("a page that can't tell what was put aside says so", async () => {
  const page = pageOf(() => Promise.resolve({}));
  await page.live();
  expect(page.topics.asideUnknown).toBe(false);
  page.hub.list = { ...hubLists([card]), asideUnknown: true };
  await page.live();
  expect([page.topics.asideUnknown, page.topics.count]).toEqual([true, 1]);
});

test("a protected question says where to answer also after *Explain this*", async () => {
  const page = pageOf(() => Promise.resolve({}));
  page.hub.list = hubLists([{ ...card, closedBy: "protected" }]);
  await page.live();
  page.topics.open(askId);
  await page.topics.tell(askId, "explain");
  const words =
    "Recorded: the agent is asked to explain this. This question is protected. Tell the agent in your chat with it.";
  expect(said(page)).toBe(words);
  await page.live();
  expect(said(page)).toBe(words);
});

test("words name the answer that the card shows, and stay when another one came", async () => {
  let refuses = true;
  const page = pageOf(async () => {
    if (refuses) throw new ViewerRefusal("already-consumed");
    return {};
  });
  await page.live();
  page.topics.open(askId);
  page.topics.write(askId, "Please include the sketch.");
  page.hub.list = listOf(answered(1, false));
  await page.topics.tell(askId, "words");
  await Bun.sleep(0);
  expect(said(page)).toBe(
    "Sam answered this today. The agent has not received it yet. Your words were not recorded. Send them again if you still want to.",
  );
  expect(page.topics.open(askId)?.words).toBe("Please include the sketch.");
  refuses = false;
  await page.topics.tell(askId, "words");
  expect(page.sent.map(({ payload }) => payload.answerSeen)).toEqual([0, 1]);
  expect(page.topics.open(askId)?.words).toBe("");
  expect(said(page)).toEndWith(`${wordsRecorded} ${answerStands}`);
});

test("words whose reply was lost keep their key also when an answer came since", async () => {
  const page = await unresolved("own words");
  page.hub.cut = 0;
  page.hub.list = listOf(answered(1, false));
  await page.live();
  page.next.press = async () => ({});
  await make(page, "own words");
  const keys = page.sent.map(({ payload }) => payload.idempotencyKey);
  expect(keys[1]).toBe(keys[0] ?? "");
});

test("other words after lost ones say that the first may be recorded or not", async () => {
  const page = await unresolved("own words");
  page.hub.cut = 0;
  page.next.press = async () => ({});
  page.topics.write(askId, "Ask Kim first.");
  await page.topics.tell(askId, "words");
  expect(said(page)).toBe(
    "Your words are recorded for the agent. Your earlier words may be recorded or not.",
  );
});

test("without a connection nothing is recorded, and the choice stays", async () => {
  const page = pageOf(() => Promise.reject(new ViewerRefusal("offline")));
  await page.live();
  page.topics.open(askId);
  page.topics.pick(askId, "o1");
  await page.topics.answer(askId);
  expect(said(page)).toBe("No connection to Jig. Your answer was not sent.");
  expect(page.topics.open(askId)?.pick).toBe("o1");
});

test("what a person put aside is not counted, and is back when its time is over", async () => {
  const page = pageOf(() => Promise.resolve({}));
  page.hub.list = hubLists([{ ...card, laterUntilMs: NOW + 100_000 }]);
  await page.live();
  expect([page.topics.count, page.topics.aside().length]).toEqual([0, 1]);
  await page.live();
  expect([page.topics.count, page.topics.aside().length]).toEqual([1, 0]);
});

test("another person's access shows nothing of the one before", async () => {
  const page = pageOf(() => Promise.resolve(receipt));
  await page.live();
  page.topics.open(askId);
  page.topics.write(askId, "Ask Sam first.");
  page.hub.list = hubLists([]);
  await page.live({ scopeEpoch: 2 });
  expect(page.topics.count).toBe(0);
  expect(page.topics.open(askId)?.words).toBe("");
});

test("a press waits out a short break, and ends with the person's access", async () => {
  const page = pageOf(() => Promise.resolve(receipt));
  await page.live();
  page.topics.open(askId);
  page.topics.pick(askId, "o1");
  await page.live({ phase: "offline" });
  const pressed = page.topics.answer(askId);
  await Bun.sleep(0);
  expect(page.sent).toHaveLength(0);
  await page.live({ phase: "live" });
  await pressed;
  expect(page.sent).toHaveLength(1);

  page.topics.pick(askId, "o2");
  await page.live({ phase: "offline" });
  const other = page.topics.answer(askId);
  await page.live({ phase: "live", scopeEpoch: 2 });
  await other;
  expect(page.sent).toHaveLength(1);
});

const wordsRecorded = "Your words are recorded for the agent.";
const explanationRecorded = "Recorded: the agent is asked to explain this.";
const startsOpen = "The question stays open.";
const answerStands = "The answer stands.";
const received = answered(1, true, "o1", true);
const newer = { ...card, revision: 2, digest: `sha256:${"b".repeat(64)}` };
const versions = "This question now cites version 2. You read version 1.";
const recorded =
  /^Recorded today at \d\d:\d\d\. The agent has not received it yet\.$/;
const receiptSeen = /^Recorded today at \d\d:\d\d\. Received by the agent\.$/;
const putAside = /Put aside until .+\. Only you see that\.$/;

const acts = [
  ["Answer", "send-action", "decision.answer"],
  ["Own words", "send-words", "decision.tell"],
  ["Later", "later", "decision.later"],
  ["Explain this", "explain", "decision.tell"],
] as const;
const ended = [
  ["withdrawn", "The agent withdrew this question."],
  ["expired", "This question expired without an answer."],
  ["replaced", "Another question took the place of this one."],
] as const;
type Cell = readonly [shows: string | RegExp, sends: boolean];
type Row = readonly [
  state: string,
  current: DecisionCard,
  ...cells: [Cell, Cell, Cell, Cell],
];

const rows: Row[] = [
  [
    "open",
    card,
    [recorded, true],
    [`${wordsRecorded} ${startsOpen}`, true],
    [putAside, true],
    [`${explanationRecorded} ${startsOpen}`, true],
  ],
  ...(
    [
      ["answered", answered(1, true), recorded],
      ["changed", answered(2, true), recorded],
      ["received by the agent", received, receiptSeen],
    ] as const
  ).map(
    ([name, current, previous]): Row => [
      name,
      current,
      [recorded, true],
      [`${wordsRecorded} ${answerStands}`, true],
      [previous, false],
      [`${explanationRecorded} ${answerStands}`, true],
    ],
  ),
  ...ended.map(
    ([state, shows]): Row => [
      state,
      { ...card, state, closedBy: "settled" },
      [shows, false],
      [shows, false],
      [shows, false],
      [shows, false],
    ],
  ),
  [
    "newer version",
    newer,
    [versions, false],
    [versions, false],
    [
      /^This question now cites version 2\. You read version 1\. Put aside until .+\. Only you see that\.$/,
      true,
    ],
    [versions, false],
  ],
];

function cardPage(press: Parameters<typeof pageOf>[0]) {
  const page = pageOf(press);
  const panel = new DecisionPanel(page.topics);
  const paint = () => panel.update(page.state, askId);
  page.topics.subscribe(paint);
  const text = (selector: string) =>
    panel.root.querySelector(selector)?.textContent ?? "";
  return { ...page, panel, paint, text };
}

const listOf = (current: DecisionCard) =>
  current.state === "open" ? hubLists([current]) : hubLists([], [current]);

test.each(
  rows.flatMap(([state, current, ...cells]) =>
    acts.map(
      ([act, focus, kind], index) =>
        [state, act, current, focus, kind, cells[index] as Cell] as const,
    ),
  ),
)(
  "%s × %s shows what the press really did",
  async (_, act, current, focus, kind, [shows, sends]) => {
    const page = cardPage(async (called) => {
      if (called === "decision.answer") {
        const changed = answered(current.answerNo + 1, true, "o2");
        page.hub.list = listOf(changed);
        return {
          ...receipt,
          answerNo: changed.answerNo,
          changes: current.answerNo || null,
        };
      }
      if (called === "decision.later") {
        const untilMs = NOW + 86_400_000;
        page.hub.list = listOf({ ...current, laterUntilMs: untilMs });
        return { askId, untilMs };
      }
      return {};
    });
    if (current.state === "answered") page.hub.list = listOf(current);
    await page.live();
    page.paint();
    // Keep the card open as the state changes. A disabled control may still be
    // under the reader's finger when the card learns of a newer state.
    page.hub.list = listOf(current);
    await page.live();
    const control = (key: string) =>
      page.panel.root.querySelector<HTMLButtonElement>(`[data-focus="${key}"]`);
    if (act === "Answer") {
      const option = page.panel.root.querySelector('input[value="o2"]');
      option?.dispatchEvent(new Event("change"));
    }
    if (act === "Own words") {
      const field = page.panel.root.querySelector("textarea");
      if (!field) throw new Error("No words field");
      field.value = "Please include the sketch.";
      field.dispatchEvent(new Event("input"));
    }
    const pressed = control(focus);
    expect(Boolean(pressed && !pressed.hasAttribute("aria-disabled"))).toBe(
      sends,
    );
    pressed?.click();
    await until(() => !page.topics.open(askId)?.sending);
    expect(page.sent.map(({ kind }) => kind)).toEqual(sends ? [kind] : []);
    const status = page.text(".decision-status");
    if (typeof shows === "string") expect(status).toBe(shows);
    else expect(status).toMatch(shows);
    if (current === received && (act === "Own words" || act === "Explain this"))
      expect(page.text(".decision-below")).toContain(
        "The agent has received this answer.",
      );
    if (current.closedBy === "settled" || current === newer)
      expect(page.text(".decision-note")).not.toContain("To change it");
  },
);

test.each(ended)(
  "%s replaces a known receipt and keeps uncertainty about a lost reply",
  async (state, shows) => {
    let losesReply = false;
    const page = pageOf(async () => {
      if (losesReply) throw new TypeError("Failed to fetch");
      return {};
    });
    await page.live();
    page.topics.open(askId);
    await page.topics.tell(askId, "explain");
    expect(said(page)).toBe(`${explanationRecorded} ${startsOpen}`);
    const closed = { ...card, state, closedBy: "settled" } as const;
    page.hub.list = listOf(closed);
    await page.live();
    expect(said(page)).toBe(shows);

    page.hub.list = listOf(card);
    await page.live();
    losesReply = true;
    page.topics.write(askId, "Please include the sketch.");
    await page.topics.tell(askId, "words");
    expect(said(page)).toContain("Sending it again is safe.");
    page.hub.list = listOf(closed);
    await page.live();
    expect(said(page)).toBe(
      `${shows} Your earlier words may be recorded or not.`,
    );
  },
);

test.each(["answer", "words", "explain"] as const)(
  "a new version makes no claim that an earlier %s was unsent",
  async (act) => {
    const page = pageOf(async () => receipt);
    await page.live();
    page.topics.open(askId);
    if (act === "answer") {
      page.topics.pick(askId, "o1");
      await page.topics.answer(askId);
      page.hub.list = listOf({
        ...answered(1, true),
        revision: 2,
        digest: newer.digest,
      });
    } else {
      page.topics.write(askId, "Please include the sketch.");
      await page.topics.tell(askId, act);
      page.hub.list = listOf(newer);
    }
    expect(page.sent).toHaveLength(1);
    expect(said(page)).toStartWith(
      act === "words" ? wordsRecorded : "Recorded",
    );
    await page.live();
    expect(said(page)).toBe(versions);
  },
);

test("another option after a lost reply says which answer still counts", async () => {
  let first = true;
  const page = pageOf(async () => {
    if (first) {
      first = false;
      throw new TypeError("Failed to fetch");
    }
    page.hub.list = listOf(answered(1, true));
    throw new ViewerRefusal("already-consumed");
  });
  await page.live();
  page.topics.open(askId);
  page.topics.pick(askId, "o1");
  await page.topics.answer(askId);
  expect(said(page)).toContain("may be recorded or not");
  page.topics.pick(askId, "o2");
  await page.topics.answer(askId);
  await until(() => !page.topics.open(askId)?.sending);
  expect(page.sent.map(({ payload }) => payload.option)).toEqual(["o1", "o2"]);
  expect(page.topics.open(askId)?.latest?.answer?.option).toBe("o1");
  expect(said(page)).toMatch(
    /^You answered this today at \d\d:\d\d\. This press did not change your recorded answer\.$/,
  );
});

/** One press by its name. A changed one is of the same kind with another
 * content, so it has a key of its own. */
const presses = {
  "an answer": ["answer", "o1"],
  "a changed answer": ["answer", "o2"],
  "own words": ["words", "Please include the sketch."],
  "changed words": ["words", "Leave the sketch out."],
  "Explain this": ["explain", ""],
  Later: ["later", ""],
} as const;
type PressName = keyof typeof presses;
const make = async ({ topics }: ReturnType<typeof pageOf>, name: PressName) => {
  const [act, content] = presses[name];
  if (act === "later") return await topics.later(askId, true);
  if (act === "answer") {
    topics.pick(askId, content);
    return await topics.answer(askId);
  }
  if (act === "words") topics.write(askId, content);
  return await topics.tell(askId, act);
};
const lostReply = () => Promise.reject(new TypeError("Failed to fetch"));
const refusal = (code: ConstructorParameters<typeof ViewerRefusal>[0]) => () =>
  Promise.reject(new ViewerRefusal(code));

/** A page on which `earlier` was sent and its reply lost, and which can read
 * nothing since. The next press meets what `hub.press` then does. */
async function unresolved(earlier: PressName, press = lostReply) {
  const next: { press: () => Promise<object> } = { press };
  const page = pageOf(() => next.press());
  await page.live();
  page.topics.open(askId);
  page.hub.cut = Number.POSITIVE_INFINITY;
  await make(page, earlier);
  return { ...page, next };
}
const NOTHING = /\bnot (sent|recorded)\b|stays open/;
const MAYBE = /may be recorded or not/;
const kindOf = (name: PressName) => presses[name][0];
const names = Object.keys(presses) as PressName[];

const outcomes = [
  ["offline", refusal("offline")],
  ["Jig is busy", refusal("hub-busy")],
  ["the hourly limit", refusal("rate-limited")],
  ["the sign-in ended", refusal("csrf-failed")],
  ["refused", refusal("outside-scope")],
  ["paused", refusal("recovery-paused")],
  ["another version", refusal("stale-revision")],
  ["closed", refusal("attempt-closed")],
  ["another answer", refusal("already-consumed")],
  ["lost again", lostReply],
] as const;
/** The Hub looks for the receipt of a key before it refuses for these, so the
 * same press has none. */
const decided = new Set(["another version", "closed", "another answer"]);

test.each(
  names.flatMap((earlier) =>
    names.flatMap((later) =>
      outcomes.map(
        ([outcome, press]) => [earlier, later, outcome, press] as const,
      ),
    ),
  ),
)(
  "while %s may have arrived, %s met by '%s' does not say that nothing did",
  async (earlier, later, outcome, press) => {
    const page = await unresolved(earlier);
    page.next.press = press;
    await make(page, later);
    expect(page.sent).toHaveLength(2);
    const isSame = earlier === later;
    const status = said(page);
    // Later has no key whose refusal could settle the earlier press.
    if (isSame && earlier !== "Later" && decided.has(outcome)) {
      expect(status).toMatch(NOTHING);
      expect(status).not.toMatch(MAYBE);
      return;
    }
    expect(status).toMatch(MAYBE);
    if (kindOf(earlier) === kindOf(later)) {
      expect(status).not.toMatch(NOTHING);
      // It still says what to do about it, as "Try again later".
      if (outcome === "the hourly limit")
        expect(status).toContain("Try again later.");
    }
  },
);

test.each(["own words", "Explain this"] as const)(
  "while an answer may have arrived, %s that is recorded says nothing of an open question",
  async (later) => {
    const page = await unresolved("an answer");
    page.next.press = async () => ({});
    await make(page, later);
    expect(said(page)).toEndWith("Your earlier answer may be recorded or not.");
    expect(said(page)).not.toMatch(NOTHING);
    // The answer is found, and what was recorded stays on the card.
    page.hub.cut = 0;
    page.hub.list = listOf(answered(1, true));
    await page.live();
    expect(said(page)).toEndWith(answerStands);
  },
);

/** What a person does after a press whose reply was lost, before the page hears
 * from the Hub again. */
const afterwards = {
  "chose another": [],
  "pressed another": ["answer"],
  "pressed another and wrote": ["answer", "words"],
  "wrote and pressed another": ["words", "answer"],
  "pressed another and asked why": ["answer", "explain"],
  "pressed another and put it aside": ["answer", "later"],
} as const;
const others = [
  ["offline", refusal("offline")],
  ["Jig is busy", refusal("hub-busy")],
  ["lost", lostReply],
] as const;

test.each(
  [0, 1].flatMap((before) =>
    (["o2", "o3"] as const).flatMap((other) =>
      (Object.keys(afterwards) as (keyof typeof afterwards)[]).flatMap((what) =>
        others.map(
          ([met, press]) => [before, other, what, met, press] as const,
        ),
      ),
    ),
  ),
)(
  "after %i answers, a lost one and then %s, %s (%s): no other option is called recorded",
  async (before, other, what, _met, press) => {
    // The changed answer is the lost one where there was one before.
    const lost = before ? "o4" : "o1";
    let meets: () => Promise<object> = async () => receipt;
    const page = pageOf((kind) =>
      kind === "decision.answer" ? meets() : Promise.resolve({ untilMs: NOW }),
    );
    await page.live();
    page.topics.open(askId);
    if (before) {
      await make(page, "an answer");
      page.hub.list = listOf(answered(1, true));
      await page.live();
    }
    page.hub.cut = Number.POSITIVE_INFINITY;
    meets = lostReply;
    page.topics.pick(askId, lost);
    await page.topics.answer(askId);
    meets = press;
    page.topics.pick(askId, other);
    for (const act of afterwards[what])
      if (act === "answer") await page.topics.answer(askId);
      else if (act === "later") await page.topics.later(askId, true);
      else {
        page.topics.write(askId, "And tell Sam.");
        await page.topics.tell(askId, act);
      }
    page.hub.cut = 0;
    page.hub.list = listOf(answered(before + 1, true, lost));
    await page.live();
    const draft = page.topics.open(askId);
    expect(draft?.pick).toBe(other);
    expect(said(page)).toMatch(/^You answered this today at \d\d:\d\d\. /);
    expect(said(page)).toEndWith(
      afterwards[what].at(-1) === "answer"
        ? "This press did not change your recorded answer."
        : "The agent has not received it yet.",
    );
    // The answer that counts is seen before it can be changed.
    expect(draft && canSend(draft)).toBe(false);
    page.topics.showNow(askId);
    expect(page.topics.open(askId)?.pick).toBe(lost);
    expect(said(page)).toMatch(recorded);
    page.topics.pick(askId, other);
    expect(canSend(page.topics.open(askId) as Draft)).toBe(true);
  },
);

test("the press that was lost last is the one that is recorded", async () => {
  const page = await unresolved("an answer");
  await make(page, "a changed answer");
  page.hub.cut = 0;
  page.hub.list = listOf(answered(1, true, "o2"));
  await page.live();
  expect(said(page)).toMatch(recorded);
  // Pressed again in between, the first one is the last press again.
  const back = await unresolved("an answer");
  back.next.press = refusal("offline");
  await make(back, "a changed answer");
  await make(back, "an answer");
  back.hub.cut = 0;
  back.hub.list = listOf(answered(1, true));
  await back.live();
  expect(said(back)).toMatch(recorded);
});

test("a refused change forgets neither of two lost answers", async () => {
  const page = await unresolved("an answer");
  await make(page, "a changed answer");
  page.next.press = refusal("already-consumed");
  await make(page, "a changed answer");
  page.next.press = refusal("offline");
  await make(page, "a changed answer");
  expect(said(page)).toBe(
    "No connection to Jig. Your earlier answer may be recorded or not. Sending it again is safe.",
  );
  await make(page, "an answer");
  const keys = page.sent.map(({ payload }) => payload.idempotencyKey);
  expect([keys[2], keys[4]]).toEqual([keys[1] ?? "", keys[0] ?? ""]);
  expect(keys[3]).not.toBe(keys[1]);
  page.hub.cut = 0;
  page.hub.list = listOf(answered(1, true));
  await page.live();
  expect(said(page)).toMatch(recorded);
  await make(page, "a changed answer");
  expect(said(page)).toBe("No connection to Jig. Your answer was not sent.");
});

test("a request to explain that may have arrived outlasts a look at another question", async () => {
  const page = await unresolved("Explain this");
  page.topics.open(undefined);
  page.topics.open(askId);
  page.next.press = refusal("offline");
  await make(page, "Explain this");
  expect(said(page)).toMatch(MAYBE);
  const keys = page.sent.map(({ payload }) => payload.idempotencyKey);
  expect(keys[1]).toBe(keys[0] ?? "");
});

test("a read that does not show a lost *Later* does not say that it never comes", async () => {
  const page = await unresolved("Later");
  page.hub.cut = 0;
  await page.live();
  // The Hub may still take it after this read.
  expect(said(page)).toMatch(MAYBE);
  page.next.press = refusal("offline");
  await make(page, "Later");
  expect(said(page)).toMatch(MAYBE);
  expect(said(page)).not.toMatch(NOTHING);
  // The answered card no longer shows whether it had been put aside.
  page.hub.list = listOf(answered(1, false));
  await page.live();
  expect(page.topics.open(askId)?.lost.map(({ act }) => act)).toEqual([
    "later",
  ]);
  expect(said(page)).toMatch(MAYBE);
  expect(said(page)).not.toMatch(NOTHING);
});

test("an equal answer from another page is called recorded, and no press is named", async () => {
  // The Hub holds one answer of this person to what both pages showed. Which
  // page sent it changes nothing that the card says.
  const page = await unresolved("an answer");
  page.hub.cut = 0;
  page.hub.list = listOf(answered(1, true));
  await page.live();
  expect(said(page)).toMatch(recorded);
  expect(said(page)).not.toMatch(/press|sent|here/);
  // This page's own request, sent late or again, can change nothing there.
  const draft = page.topics.open(askId);
  expect([draft?.lost, draft && canSend(draft)]).toEqual([[], false]);
});

test("a new version that only combines other options, or asks for another act, says so", () => {
  const { words } = card;
  if (!words) throw new Error("no words");
  const text = (changed: Partial<typeof words>) =>
    versionsOf(card, { ...newer, words: { ...words, ...changed } }).textContent;
  expect(text({ combinedOptions: { a: ["b"] } })).toContain(
    "Two pages combines: One page",
  );
  expect(text({ act: "Merge" })).toContain("What the agent asks for: Merge");
  expect(text({})).toContain("The words are the same.");
});

test("what the Hub then shows settles whether *Later* arrived", async () => {
  const page = await unresolved("Later");
  page.hub.cut = 0;
  page.hub.list = listOf({ ...card, laterUntilMs: NOW + 86_400_000 });
  await page.live();
  expect(said(page)).toMatch(/^Put aside until/);
  page.next.press = refusal("offline");
  await make(page, "Later");
  expect(said(page)).toBe("No connection to Jig. That was not sent.");
});

test("an answer changed elsewhere is never shown as the one chosen here", async () => {
  const page = pageOf(() => Promise.resolve(receipt));
  await page.live();
  page.topics.open(askId);
  await make(page, "an answer");
  page.hub.list = listOf(answered(2, true, "o2"));
  await page.live();
  expect(page.topics.open(askId)?.pick).toBe("o1");
  expect(said(page)).toMatch(
    /^You answered this elsewhere today at \d\d:\d\d\. The agent has not received it yet\.$/,
  );
  page.topics.showNow(askId);
  expect(page.topics.open(askId)?.pick).toBe("o2");
  expect(said(page)).toMatch(recorded);
});

test("somebody's second answer does not deny a lost first one", async () => {
  const page = await unresolved("an answer");
  page.next.press = refusal("already-consumed");
  page.hub.cut = 0;
  page.hub.list = listOf(answered(2, false, "o2"));
  await make(page, "a changed answer");
  await Bun.sleep(0);
  expect(said(page)).toBe(
    "Sam answered this today. The agent has not received it yet. Your earlier answer may be recorded or not.",
  );
});
