// Scope: how the page shows an answer that an agent reported from the chat, and
// what a press beside such a report records.
import { expect, test } from "bun:test";
import type {
  DecisionAnswer,
  DecisionCard,
} from "@jig/protocol/decision-calls";
import { DecisionPanel } from "../decision-panel.ts";
import { ViewerError, ViewerRefusal } from "../protocol.ts";
import { canSend } from "../topic-questions.ts";
import { useDocument } from "./dom.ts";
import {
  askId,
  card,
  answered,
  hubLists,
  pageOf,
  receipt,
  said,
} from "./topic-questions-page.ts";

useDocument();

/** The same answer, as the agent reported it from the chat. */
const reported = (
  from: "message" | "dialog" | "hidden" = "message",
  { you = true, quote = "D1: one page." as string | null, key = "o1" } = {},
): DecisionCard => {
  const { answer, ...rest } = answered(1, you, key, true);
  return {
    ...rest,
    answer: answer && {
      ...answer,
      reported: { from, quote: from === "message" ? quote : null },
    },
  };
};
/** The card in the page, after the Hub said this of it. */
async function shownOf(...cards: DecisionCard[]) {
  const page = pageOf(() => Promise.reject(new ViewerRefusal("offline")));
  const [first = card, ...later] = cards;
  page.hub.list = hubLists([], [first]);
  await page.live();
  const panel = new DecisionPanel(page.topics);
  panel.update(page.state, askId);
  for (const next of later) {
    page.hub.list = hubLists([], [next]);
    await page.live();
    panel.update(page.state, askId);
  }
  const text = (selector: string) =>
    panel.root.querySelector(selector)?.textContent ?? "";
  return { page, panel, text };
}

test("a reported answer says so, with the message as the agent quoted it", async () => {
  const { panel, text } = await shownOf(reported());
  expect(text(".decision-status")).toMatch(
    /^Reported by the agent .+ at \d\d:\d\d, from your chat with it\.$/,
  );
  expect(text(".decision-quote h3")).toBe(
    "Your message, as the agent quoted it",
  );
  expect(text(".decision-quote blockquote")).toBe("D1: one page.");
  expect(text(".decision-quote p")).toBe(
    "The quote comes from the agent. Jig did not see the message itself.",
  );
  expect(text(".decision-send")).toBe("Reported “One page”");
  expect(text(".decision-note")).toEndWith(
    "To change it, choose another option.",
  );
  // Nothing on the card says that the person answered in Jig.
  const all = panel.root.textContent ?? "";
  for (const never of ["You answered", "Recorded ", "Answered “", "Hub"])
    expect({ never, there: all.includes(never) }).toEqual({
      never,
      there: false,
    });
  expect(all).toContain("The agent has this answer from the chat.");
});

test("a pressed option, erased words and somebody else's message each have their own words", async () => {
  const pressed = await shownOf(reported("dialog"));
  expect(pressed.text(".decision-quote")).toBe(
    "Your press, as the agent reported itThe agent says that this was pressed in its own dialog. Jig did not see that itself.",
  );
  const erased = await shownOf(
    reported(),
    reported("message", { quote: null }),
  );
  expect(erased.text(".decision-quote")).toBe(
    "Your message, as the agent quoted itThe words of this message are not shown any more.",
  );
  const theirs = await shownOf(reported("message", { you: false }));
  expect(theirs.text(".decision-quote h3")).toBe(
    "Sam’s message, as the agent quoted it",
  );
  const hidden = await shownOf(reported("hidden", { you: false }));
  expect(hidden.panel.root.querySelector(".decision-quote")).toBeNull();
  expect(hidden.text(".decision-status")).toMatch(
    /^Reported by the agent (today|on Dec \d+), as the answer of Sam\.$/,
  );
});

test("a quote is shown as the characters it is", async () => {
  const quote = "<img src=x onerror=alert(1)> [here](javascript:1)";
  const { panel, text } = await shownOf(reported("message", { quote }));
  expect(text(".decision-quote blockquote")).toBe(quote);
  expect(panel.root.querySelector(".decision-quote :is(img, a)")).toBeNull();
});

test("a press that comes after the report is not recorded, and the next one changes it", async () => {
  const page = pageOf((_kind, payload) =>
    (payload as DecisionAnswer).answerSeen === 0
      ? Promise.reject(new ViewerRefusal("already-consumed"))
      : Promise.resolve({ ...receipt, answerNo: 2, changes: 1 }),
  );
  await page.live();
  const panel = new DecisionPanel(page.topics);
  const label = () => {
    panel.update(page.state, askId);
    return panel.root.querySelector(".decision-send")?.textContent;
  };
  page.topics.open(askId);
  page.topics.pick(askId, "o2");
  page.hub.list = hubLists([], [reported()]);
  await page.topics.answer(askId);
  await Bun.sleep(0);
  expect(said(page)).toMatch(
    /^“One page” was reported by the agent .+, from your chat with it\. Your answer was not recorded\. Press again to change it\.$/,
  );
  expect(label()).toBe("Change to “Two pages”");
  await page.topics.answer(askId);
  expect(page.sent.map(({ payload }) => payload.answerSeen)).toEqual([0, 1]);
  expect(said(page)).toStartWith("Recorded ");
  expect(label()).toBe("Answered “Two pages”");
  expect(panel.root.querySelector(".decision-quote")).toBeNull();
});

test("a press for the option that was reported meanwhile needs no second one", async () => {
  const page = pageOf(() =>
    Promise.reject(new ViewerRefusal("already-consumed")),
  );
  await page.live();
  page.topics.open(askId);
  page.topics.pick(askId, "o1");
  page.hub.list = hubLists([], [reported()]);
  await page.topics.answer(askId);
  await Bun.sleep(0);
  expect(said(page)).toEndWith("Your answer was not recorded.");
  const draft = page.topics.open(askId);
  expect(draft && canSend(draft)).toBe(false);
});

test("a report that comes before any press is changed only after a look at it", async () => {
  const page = pageOf(() => Promise.resolve(receipt));
  await page.live();
  page.topics.open(askId);
  page.topics.pick(askId, "o2");
  page.hub.list = hubLists([], [reported()]);
  await page.live();
  expect(said(page)).toMatch(/^“One page” was reported by the agent .+\.$/);
  expect(said(page)).not.toContain("not recorded");
  await page.topics.answer(askId);
  expect(page.sent).toHaveLength(0);
  page.topics.showNow(askId);
  expect(page.topics.open(askId)?.pick).toBe("o1");
  page.topics.pick(askId, "o2");
  await page.topics.answer(askId);
  expect(page.sent.map(({ payload }) => payload.answerSeen)).toEqual([1]);
});

test("a lost press is not taken for the answer that the agent reported", async () => {
  const page = pageOf(() => Promise.reject(new ViewerError("internal-defect")));
  await page.live();
  page.topics.open(askId);
  page.topics.pick(askId, "o1");
  page.hub.list = hubLists([], [reported()]);
  await page.topics.answer(askId);
  await Bun.sleep(0);
  expect(said(page)).toContain("was reported by the agent");
  expect(said(page)).not.toStartWith("Recorded ");
});
