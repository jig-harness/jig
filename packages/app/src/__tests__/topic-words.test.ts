import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import type { DecisionCard } from "@jig/protocol/decision-calls";
import type { WaitingLine } from "@jig/protocol/topic-page";
import { questionRow } from "../decision-parts.ts";
import { NEWER } from "../decision-words.ts";
import { relayRoute, topicsHref } from "../routes.ts";
import { topicText } from "../topic-text.ts";
import {
  ARCHIVED,
  EMPTY,
  LEFT_OUT,
  LEFT_OUT_OPEN,
  NOBODY_LEADS,
  recordWords,
  settledWords,
  waitingStage,
  whenWords,
} from "../topic-words.ts";
import { useDocument } from "./dom.ts";

useDocument();

const NOW = Date.UTC(2026, 11, 31, 9);
const design = readFileSync(
  join(import.meta.dirname, "../../../../design/topics-and-decisions.md"),
  "utf8",
).replace(/\s+/g, " ");
const wordsOf = (state: string) =>
  new RegExp(`\\| ${state} \\| "([^|]+)"`).exec(design)?.[1];

test("the page says each state in the words of the design", () => {
  expect(EMPTY).toBe(wordsOf("Empty topic") ?? "");
  expect(NOBODY_LEADS).toBe(wordsOf("Nobody leads") ?? "");
  expect(ARCHIVED).toBe(wordsOf("Archived topic") ?? "");
  const wentBack =
    "Topic with an entry from a newer Jig, after going back a release";
  expect(LEFT_OUT).toBe(wordsOf(wentBack) ?? "");
  expect(LEFT_OUT_OPEN).toBe(
    wordsOf("The same, where the newer Jig marked it") ?? "",
  );
  expect(NEWER).toBe(wordsOf("Question or task of such a topic") ?? "");
});

test("somebody else's answer names the day, and one's own the time", () => {
  const today = Date.UTC(2026, 11, 31);
  const option = "One page";
  const by = (you: boolean, name: string | null, atMs: number) =>
    settledWords(
      {
        number: 1,
        question: "Which?",
        state: "answered",
        answer: { option, you, name, atMs },
      },
      NOW,
    );
  expect(by(false, "Sam", today)).toBe("Sam answered “One page” today.");
  expect(by(false, null, today - 86_400_000)).toBe(
    "Somebody answered “One page” yesterday.",
  );
  expect(by(true, null, NOW - 60_000)).toMatch(
    /^You answered “One page” (today|Dec \d+) at \d\d:\d\d\.$/,
  );
  expect(whenWords(today, NOW)).toBe("today");
});

test("an answer from the agent's chat is the agent's report, never a press in Jig", () => {
  const today = NOW - (NOW % 86_400_000);
  const by = (you: boolean, name: string | null, atMs: number) =>
    settledWords(
      {
        number: 1,
        question: "Which?",
        state: "answered",
        answer: { option: "One page", you, name, atMs, reported: true },
      },
      NOW,
    );
  expect(by(true, null, NOW - 60_000)).toMatch(
    /^The agent reported “One page” (today|Dec \d+) at \d\d:\d\d, as your answer\.$/,
  );
  expect(by(false, "Sam", today)).toBe(
    "The agent reported “One page” today, as the answer of Sam.",
  );
  expect(by(false, null, today)).toBe(
    "The agent reported “One page” today, as the answer of somebody.",
  );
});

/** A question of Sam in the version that was answered, and what came later. */
const RECORD: Parameters<typeof recordWords>[0] = {
  serverTimeMs: NOW,
  topicId: `topic_${"1".repeat(32)}`,
  revision: 9,
  role: "member",
  topicTitle: "The report",
  archived: false,
  askId: `ask_${"1".repeat(32)}`,
  number: 4,
  state: "replaced",
  policy: "ordinary",
  askedAtMs: NOW,
  wording: 1,
  newest: 3,
  words: null,
  answer: {
    answerNo: 1,
    option: "o1",
    you: false,
    name: "Sam",
    atMs: Date.UTC(2026, 11, 31),
    how: "chat",
  },
  replacedBy: [7],
  yours: false,
};

test("an answered question says which wording was answered", () => {
  const words = recordWords(RECORD, "One page", NOW);
  expect(words).toBe(
    "Sam answered “One page” today, in the chat. These are the words of version 1, which was answered. Version 3 came later. Another question took its place.",
  );
});

test("the page of a question says that the agent reported its answer", () => {
  const by = (you: boolean, name: string | null, atMs: number) =>
    recordWords(
      {
        ...RECORD,
        state: "answered",
        newest: 1,
        answer: {
          answerNo: 1,
          option: "o1",
          you,
          name,
          atMs,
          how: "reported",
        },
      },
      "One page",
      NOW,
    );
  const today = NOW - (NOW % 86_400_000);
  expect(by(true, null, NOW - 60_000)).toMatch(
    /^The agent reported “One page” (today|Dec \d+) at \d\d:\d\d, as your answer\.$/,
  );
  expect(by(false, "Sam", today)).toBe(
    "The agent reported “One page” today, as the answer of Sam.",
  );
});

test("a topic's list has the Inbox's word for each question that waits", () => {
  const inInbox = (
    { policy, stopped, waits }: WaitingLine,
    closedBy = policy === "protected" ? policy : waits ? "waits" : null,
  ) =>
    questionRow(
      {
        askId: "ask",
        number: 1,
        topicTitle: "The report",
        words: null,
        state: "open",
        stopped,
        closedBy,
        answer: null,
        askedAtMs: NOW,
      } as unknown as DecisionCard,
      { opened: false, now: NOW, tab: "all" },
    ).querySelector(".inbox-stage")?.textContent;
  const said = new Set<string>();
  for (const policy of ["ordinary", "protected"] as const)
    for (const stopped of [true, false])
      for (const waits of [true, false]) {
        const line = { policy, stopped, waits } as WaitingLine;
        const word = waitingStage(line);
        expect(word).toBe(inInbox(line) ?? "");
        expect(waitingStage(line, true)).toBe(
          policy === "protected" ? "Protected" : undefined,
        );
        said.add(word ?? "");
      }
  expect([...said].sort()).toEqual([
    "Open",
    "Protected",
    "Stops work",
    "Waits",
  ]);
  expect(waitingStage(undefined)).toBe("Settled");
});

test("only an issue or a pull request becomes a link, with a title one can read", () => {
  const url = "https://github.com/sample/widgets/issues/7";
  const text = `<b>See</b> ${url}, [x](javascript:alert(1)) ${url}/files https://github.com.evil.example/a/b/issues/7`;
  const draw = (rows?: ReadonlyMap<string, ViewerRowUpdate>) => {
    const node = document.createElement("p");
    node.append(...topicText(text, rows));
    return node;
  };
  const bare = draw();
  expect(bare.textContent).toBe(text);
  expect(bare.querySelectorAll("a")).toHaveLength(1);
  expect(bare.querySelector("a")?.href).toBe(url);
  const row: ViewerRowUpdate = {
    workId: "w7",
    repoId: "sample/widgets",
    issueKey: "7",
    url,
    title: "<i>Count visits</i>",
    state: "waiting",
    evidenceRevision: 1,
    updatedAtMs: NOW,
  };
  const titled = draw(new Map([[row.workId, row]]));
  expect(titled.querySelector("a")?.textContent).toBe(
    "<i>Count visits</i> (sample/widgets#7)",
  );
  expect(titled.querySelectorAll("b, i")).toHaveLength(0);
});

test("a title stands only at the address that it describes", () => {
  const url = "https://github.com/sample/widgets/issues/7";
  const pull = "https://github.com/sample/widgets/pull/9";
  const row: ViewerRowUpdate = {
    workId: "w9",
    repoId: "sample/widgets",
    prNumber: 9,
    issueKey: "7",
    linkedIssues: [
      {
        trackerInstanceId: "github",
        namespace: "sample/widgets",
        issueId: "7",
        issueKey: "7",
        url,
        linkSource: "pr-body",
      },
    ],
    url: pull,
    title: "Draw the page",
    state: "waiting",
    evidenceRevision: 1,
    updatedAtMs: NOW,
  };
  const node = document.createElement("p");
  node.append(...topicText(`${url} ${pull}`, new Map([[row.workId, row]])));
  expect([...node.querySelectorAll("a")].map((one) => one.textContent)).toEqual(
    [url, "Draw the page (sample/widgets#9)"],
  );
});

test("a topic and each of its questions has an address", () => {
  const topicId = `topic_${"1".repeat(32)}`;
  for (const at of [
    {},
    { archived: true },
    { question: 42 },
    { question: 42, archived: true },
  ] as const)
    expect(relayRoute(topicsHref(topicId, at))).toEqual({
      section: "topics",
      workId: topicId,
      ...at,
    });
  expect(topicsHref(topicId, { question: 42 })).toBe(`#topics/${topicId}/D42`);
  expect(relayRoute(topicsHref())).toEqual({ section: "topics" });
  // None of these names a question, and none opens the topic without a word.
  for (const odd of ["D0", "42", "D4x", "D"])
    expect(relayRoute(`#topics/${topicId}/${odd}`)).toEqual({
      section: "topics",
      workId: topicId,
      question: 0,
    });
});
