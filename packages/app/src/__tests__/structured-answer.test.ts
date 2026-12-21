import { expect, test } from "bun:test";
import type { ViewerInboxItem } from "@jig/protocol/contract";
import {
  answerable,
  answerLines,
  earlierAnswer,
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
