// Relay writes a person's answer itself, because `packages/` cannot import
// `plugin/`. These cases hold its comment equal to the plugin's writer, and
// its rules for an answer's text equal to the ones stations read with.
import { expect, test } from "bun:test";
import {
  answerComment,
  answerFault,
  IN_WORDS,
  lineFault,
  normalizeAnswer,
} from "../../packages/app/src/structured-answer.ts";
import { answerComment as pluginComment } from "../../packages/harness/src/shared/decisions/answer-record.ts";
import { answerTextFault } from "../../plugin/shared/decisions/answer-text.ts";
import { normalizeAnswerText } from "../../plugin/shared/decisions/answer-normalize.ts";
import {
  cardAnswerText,
  choiceInText,
  structuredAnswerText,
} from "../../packages/harness/src/shared/decision-card.ts";
import { digestClaims } from "../../packages/harness/src/shared/decisions/answer-digest.ts";
import { BROWSER_HOST } from "../../plugin/shared/records/writer-shape.ts";

type ViewerDecision = Parameters<typeof answerComment>[0];
const AT = "2026-11-06T10:00:00.000Z";
const DIGEST = "16b74bb8ddf6";
const option = (id: string, name: string) => ({
  id,
  name,
  summary: "What it changes",
  pay: [],
});

function decision(destination: ViewerDecision["destination"]): ViewerDecision {
  return {
    occurrenceId: "park8",
    questionDigest: `sha256:${"1".repeat(64)}`,
    receiver: "drive@example/app#8",
    destination,
    key: "scope",
    framingDigest: DIGEST,
    framing: {
      schema: "parked-decision/v1",
      class: "scope",
      call: {
        id: "a",
        question: "Which one?",
        options: [option("a", "Keep"), option("b", "Remove <b>x</b>")],
        recommended: "a",
        why: "It is smaller",
      },
      steps: [],
      alreadyDone: "",
    },
  };
}

const destinations: [number | null, ViewerDecision["destination"]][] = [
  [
    8,
    {
      kind: "pull",
      forgeId: "forge",
      repoId: "example/app",
      pullId: "PR_8",
      prNumber: 8,
    },
  ],
  [
    null,
    {
      kind: "issue",
      issueRef: {
        trackerInstanceId: "tracker",
        namespace: "example/app",
        issueId: "I_5",
        issueKey: "5",
      },
    },
  ],
];

test("Relay's answer comment is the one the plugin writes, byte for byte", () => {
  for (const [pr, destination] of destinations) {
    for (const [optionId, form, name] of [
      ["a", "approve", "Keep"],
      ["b", "choose", "Remove <b>x</b>"],
    ] as const) {
      for (const note of ["", "after the migration"]) {
        const choice = { option: name, form };
        expect(
          answerComment(decision(destination), { optionId, note }, "owner", AT),
        ).toBe(
          pluginComment(
            "scope",
            structuredAnswerText(choice, DIGEST),
            pr,
            { login: "owner", host: BROWSER_HOST },
            AT,
            { decision: DIGEST, choice, ...(note ? { note } : {}) },
          ),
        );
      }
    }
  }
});

test("Relay's answer in words is the plugin's free answer, byte for byte", () => {
  for (const [pr, destination] of destinations) {
    const text = "Keep it until <b>Friday</b>";
    expect(
      answerComment(
        decision(destination),
        { optionId: IN_WORDS, note: ` ${text} ` },
        "owner",
        AT,
      ),
    ).toBe(
      pluginComment(
        "scope",
        cardAnswerText({ kind: "free", text }, DIGEST),
        pr,
        { login: "owner", host: BROWSER_HOST },
        AT,
      ),
    );
  }
});

test("Relay refuses words in which a station would read a choice or a framing", () => {
  const [[, destination] = [null, undefined]] = destinations;
  if (!destination) throw new Error("Missing test destination");
  const asked = decision(destination);
  const { options, recommended } = asked.framing.call;
  for (const text of [
    "approve",
    "Approve!",
    "choose keep",
    "Choose **Remove <b>x</b>**.",
    "choose remove",
    "choose Keep..",
    "choose keep!!",
    "approve, but later",
    "keep [16b74bb8ddf6]",
    "keep [aaaaaaaaaaaa], later",
    "x[aaaaaaaaaaaa]",
  ]) {
    const station =
      choiceInText(text, options, ({ id }) => id === recommended) !== null ||
      digestClaims(normalizeAnswerText(text)).length > 0;
    const relay =
      answerFault(asked, {
        optionId: IN_WORDS,
        note: text,
      }) !== undefined;
    expect([text, relay]).toEqual([text, station]);
  }
});

test("Relay reads and refuses answer text as stations do", () => {
  for (const text of [
    "Choose **Remove**.",
    "  approve\u00a0 \u201cnow\u201d! ",
    "`a`__b__\u2014c",
    "ＡＰＰＲＯＶＥ",
    "it\u2019s done.",
  ])
    expect(normalizeAnswer(text)).toBe(normalizeAnswerText(text));
  for (const text of [
    "keep it",
    "a\nb",
    "a\u0085b",
    "a\u2029b",
    "a\u2066b",
    "<!-- x",
    "y".repeat(500),
    "y".repeat(501),
  ])
    expect([text, lineFault(text) === undefined]).toEqual([
      text,
      answerTextFault(text) === null,
    ]);
});
