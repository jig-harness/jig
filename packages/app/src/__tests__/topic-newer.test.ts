// Scope: what the card of an agent's question says and offers in a topic that
// holds an entry of a newer Jig: why it takes no answer, whatever came of a
// press, and which answer is recorded.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import type { DecisionCard } from "@jig/protocol/decision-calls";
import { NEWER } from "../decision-words.ts";
import { ViewerError, ViewerRefusal } from "../protocol.ts";
import { canSend } from "../topic-questions.ts";
import { useDocument } from "./dom.ts";
import {
  answered,
  askId,
  card,
  hubLists,
  pageOf,
  said,
} from "./topic-questions-page.ts";

useDocument();

test("a topic with an entry from a newer Jig takes words and no answer, and says why", async () => {
  const page = pageOf(() => Promise.resolve({}));
  page.hub.list = hubLists([{ ...card, closedBy: "newer" }]);
  await page.live();
  const draft = page.topics.open(askId);
  assert(draft);
  expect(said(page)).toBe(NEWER);
  expect(canSend({ ...draft, pick: "o1" })).toBe(false);
  // It is still one of the questions that wait.
  expect(page.topics.count).toBe(1);
  page.topics.write(askId, "Take the left one.");
  await page.topics.tell(askId, "words");
  expect(page.sent.map(({ kind }) => kind)).toEqual(["decision.tell"]);
});

const ofNewer = (one: DecisionCard): DecisionCard => ({
  ...one,
  closedBy: "newer",
});
for (const [act, recorded] of [
  ["words", "Your words are recorded for the agent."],
  ["explain", "Recorded: the agent is asked to explain this."],
] as const)
  test(`a newer Jig’s topic still says why it takes no answer after *${act}*`, async () => {
    const page = pageOf(() => Promise.resolve({}));
    page.hub.list = hubLists([ofNewer(card)]);
    await page.live();
    page.topics.open(askId);
    if (act === "words") page.topics.write(askId, "Take the left one.");
    await page.topics.tell(askId, act);
    const words = `${recorded} The question stays open. ${NEWER}`;
    expect(said(page)).toBe(words);
    await page.live();
    expect(said(page)).toBe(words);
  });

test("a newer Jig’s topic names the answer that is recorded, and when", async () => {
  const page = pageOf(() => Promise.resolve({}));
  const { answer } = answered(1, true);
  assert(answer);
  const reported = { from: "dialog", quote: null } as const;
  for (const [one, counts] of [
    [
      answered(1, true),
      "The answer is “One page”. Recorded today at 09:00. The agent has not received it yet.",
    ],
    [
      { ...answered(1, true), answer: { ...answer, reported } },
      "“One page” was reported by the agent today at 09:00, from your chat with it.",
    ],
  ] as const) {
    page.hub.list = hubLists([], [ofNewer(one)]);
    await page.live();
    page.topics.showNow(askId);
    page.topics.open(askId);
    expect(said(page)).toBe(`${counts} ${NEWER}`);
    await page.topics.tell(askId, "explain");
    expect(said(page)).toBe(
      `Recorded: the agent is asked to explain this. The answer stands. ${counts} ${NEWER}`,
    );
  }
});

test("a lost press that a newer Jig’s topic recorded is named on the card", async () => {
  const page = pageOf(() => Promise.reject(new ViewerError("internal-defect")));
  await page.live();
  page.topics.open(askId);
  page.topics.pick(askId, "o1");
  page.hub.list = hubLists([], [ofNewer(answered(1, true))]);
  await page.topics.answer(askId);
  await page.live();
  expect(said(page)).toBe(
    `The answer is “One page”. Recorded today at 09:00. The agent has not received it yet. ${NEWER}`,
  );
});

test("a lost press is not offered again where a newer Jig’s topic would refuse it", async () => {
  const page = pageOf(() => Promise.reject(new ViewerError("internal-defect")));
  await page.live();
  const draft = page.topics.open(askId);
  assert(draft);
  page.topics.pick(askId, "o1");
  await page.topics.answer(askId);
  const lost =
    "Jig’s reply did not arrive, so your answer may be recorded or not.";
  expect(said(page)).toBe(`${lost} Sending it again is safe.`);
  page.hub.list = hubLists([ofNewer(card)]);
  await page.live();
  expect(said(page)).toBe(`${lost} ${NEWER}`);
  expect(canSend(draft)).toBe(false);
  // Words are still taken, so those may go again.
  page.topics.write(askId, "Take the left one.");
  await page.topics.tell(askId, "words");
  expect(said(page)).toBe(
    `Jig’s reply did not arrive, so your words may be recorded or not. Sending it again is safe. Your earlier answer may be recorded or not. ${NEWER}`,
  );
  page.topics.showNow(askId);
  expect(said(page)).toBe(
    `Your earlier answer and words may be recorded or not. ${NEWER}`,
  );
});

for (const [code, why] of [
  ["work-stopped", NEWER],
  ["hub-busy", "Jig is busy. Send it again in a moment."],
] as const)
  test(`a press that was refused (${code}) is not asked for again once the topic is a newer Jig’s`, async () => {
    const page = pageOf(() => Promise.reject(new ViewerRefusal(code)));
    await page.live();
    page.topics.open(askId);
    page.topics.pick(askId, "o1");
    await page.topics.answer(askId);
    expect(said(page)).toBe(`${why} Your answer was not recorded.`);
    page.hub.list = hubLists([ofNewer(card)]);
    await page.live();
    expect(said(page)).toBe(`Your answer was not recorded. ${NEWER}`);
  });
