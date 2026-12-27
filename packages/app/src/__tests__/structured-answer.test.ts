import { expect, test } from "bun:test";
import type { ViewerInboxItem } from "@jig/protocol/contract";
import {
  answerable,
  answerLines,
  answerFault,
  earlierAnswer,
  IN_WORDS,
  issueNumber,
  lineFault,
  orderedOptions,
} from "../structured-answer.ts";
import { question, REPO } from "./personal-fixtures.ts";

const { decision } = question;
if (!decision) throw new Error("Missing test decision");
const { framing } = decision;

function reframed(
  change: Partial<typeof framing.call>,
  rest: Partial<typeof decision> = {},
): ViewerInboxItem {
  const call = { ...framing.call, ...change };
  return {
    ...question,
    decision: { ...decision, ...rest, framing: { ...framing, call } },
  } as ViewerInboxItem;
}

test("Relay offers choices only for a question whose parts agree", () => {
  expect(answerable(question)).toEqual({ decision });
  const [first, second] = framing.call.options;
  if (!first || !second) throw new Error("Missing test options");
  const faulty: ViewerInboxItem[] = [
    { ...question, category: "review-ready" },
    { ...question, occurrenceId: "park9" },
    { ...question, questionDigest: `sha256:${"1".repeat(64)}` },
    { ...question, repoId: "example/other" },
    reframed({}, { receiver: `drive@${REPO}#9` }),
    reframed({}, { receiver: `pickup@${REPO}#8` }),
    reframed({ recommended: "absent" }),
    reframed({ question: "Not a question" }),
    reframed({ options: [first, { ...second, name: "**include**" }] }),
    reframed({ options: [first, { ...second, name: "Wait <!-- x" }] }),
    reframed({ why: "x".repeat(9_000) }),
  ];
  for (const item of faulty) expect(answerable(item)).toHaveProperty("fault");
});

test("the recommendation leads and is approved rather than named", () => {
  expect(orderedOptions(decision).map(({ id }) => id)).toEqual(["no", "yes"]);
  expect(answerLines(decision, { optionId: "no", note: " " })).toEqual([
    "answer scope: approve [16b74bb8ddf6]",
  ]);
  expect(answerLines(decision, { optionId: "", note: "x" })).toEqual([]);
});

test("an answer in words is bound to the framing the person read", () => {
  const words = (note: string) => ({ optionId: IN_WORDS, note });
  expect(answerLines(decision, words(" Ship it after Friday "))).toEqual([
    "answer scope: Ship it after Friday [16b74bb8ddf6]",
  ]);
  expect(answerFault(decision, words("Ship it after Friday"))).toBeUndefined();
  expect(answerLines(decision, words("  "))).toEqual([]);
  expect(answerFault(decision, words("  "))).toBe("Write your answer first.");
  expect(answerFault(decision, { optionId: "", note: "x" })).toBe(
    "Choose an option first.",
  );
});

test("words that read as a choice or name a framing are refused", () => {
  const fault = (note: string) =>
    answerFault(decision, { optionId: IN_WORDS, note });
  for (const text of [
    "approve",
    "Approve.",
    "choose include",
    "Choose **Wait**!",
    "choose Include..",
    "keep it [aaaaaaaaaaaa] for now",
    "ship it [16b74bb8ddf6]",
  ])
    expect([text, fault(text)]).toEqual([text, expect.any(String)]);
  for (const text of [
    "approve, but keep the old flag",
    "choose neither",
    "see abc[aaaaaaaaaaaa]",
  ])
    expect([text, fault(text)]).toEqual([text, undefined]);
  expect(fault("a\nb")).toBe("Use one line without control characters.");
  // Stations cap the text after `answer <key>:`, its digest included.
  expect(fault("y".repeat(485))).toBeUndefined();
  expect(fault("y".repeat(486))).toBe("Use at most 500 characters.");
});

test("a retired hold name names only the other retired spelling", () => {
  const held = (name: string) => {
    const item = reframed({
      options: [
        ...framing.call.options,
        { id: "hold", name, summary: "Hold", pay: ["Wait"] },
      ],
      recommended: "no",
    });
    if (!item.decision) throw new Error("Missing test decision");
    return item.decision;
  };
  const refused = "These words choose an option. Pick that option instead.";
  const fault = (name: string, note: string) =>
    answerFault(held(name), { optionId: IN_WORDS, note });
  expect(
    fault("I'll handle it — hide this card", "choose Leave it to me"),
  ).toBe(refused);
  expect(
    fault("Leave it to me", "choose I'll handle it — hide this card"),
  ).toBe(refused);
  expect(fault("Park it", "choose Leave it to me")).toBeUndefined();
  expect(
    fault("Park it", "choose I'll handle it — hide this card"),
  ).toBeUndefined();
  expect(fault("Park it", "choose Park it")).toBe(refused);
});

test("a note cannot add a line or a hidden marker", () => {
  for (const text of ["plain", "fine ❤\ufe0f 👩\u200d💻"])
    expect(lineFault(text)).toBeUndefined();
  for (const text of [
    "a\nb",
    "a\u2028b",
    "a\u202eb",
    "a\u200bb",
    "a\ufe0fb",
    "<!-- x",
    "x".repeat(501),
  ])
    expect(lineFault(text)).toBeString();
});

test("an earlier answer counts however it was spelled", () => {
  const pick = { optionId: "yes", note: "" };
  const read = (body: string) => earlierAnswer(body, decision, pick);
  expect(read("answer scope: Choose **Include**. [16b74bb8ddf6]")).toBe(
    "different",
  );
  expect(read("answer scope: choose `include` [16b74bb8ddf6]")).toBe("same");
  expect(read("answer scope: approve")).toBe("different");
  expect(read("answer scope: approve [aaaaaaaaaaaa]")).toBe("none");
  expect(read("answer other: approve [16b74bb8ddf6]")).toBe("none");
  expect(read("text <!-- answer scope: approve -->")).toBe("none");
});

test("only a GitHub-shaped key names an issue number", () => {
  const number = (issueKey: string) =>
    issueNumber({ namespace: REPO, issueKey });
  expect(number("12")).toBe(12);
  expect(number(`${REPO}/12`)).toBe(12);
  expect(number("ENG-12")).toBeUndefined();
  expect(number("012")).toBeUndefined();
});
