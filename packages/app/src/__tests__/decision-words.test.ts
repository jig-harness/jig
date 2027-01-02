import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { DecisionCard } from "@jig/protocol/decision-calls";
import type { QuestionWords } from "@jig/protocol/topic-calls";
import { basis, questionRow } from "../decision-parts.ts";
import {
  ABSENT,
  CAN_BE_UNDONE,
  changedWords,
  dayWords,
  effectWords,
  firstWords,
  momentWords,
  refusedWords,
  reportedWords,
  sentName,
  NOT_RECEIVED,
} from "../decision-words.ts";
import { useDocument } from "./dom.ts";

useDocument();

/** The design with its line breaks closed. It names a machine as an example,
 * which the Hub cannot name. */
const design = readFileSync(
  join(import.meta.dirname, "../../../../design/topics-and-decisions.md"),
  "utf8",
)
  .replace(/\s+/g, " ")
  .replaceAll(" on pine", "");

/** The words that the design's table of states gives one state. */
function wordsOf(state: string): string {
  const row = new RegExp(`\\| ${state} \\| "([^|]+)"`).exec(design);
  return row?.[1] ?? "";
}

test("only a busy Hub is tried again in seconds, and the hourly limit later", () => {
  expect(refusedWords("hub-busy", "words", [], 60_000)).toBe(
    "Jig is busy. Try again in 60 seconds. Your words were not recorded.",
  );
  expect(refusedWords("rate-limited", "words", [], 60_000)).toBe(
    "You sent very much in the last hour. Try again later. Your words were not recorded.",
  );
});

test("the card says each state in the words of the design", () => {
  expect(changedWords(3, 2)).toBe(wordsOf("Evidence changed while reading"));
  expect(firstWords("Sam", "today")).toBe(wordsOf("Somebody was first"));
  expect(refusedWords("offline", "answer")).toBe(wordsOf("No connection"));
  expect(refusedWords("offline", "answer", ["answer"])).toBe(
    wordsOf("No connection, after a reply that was lost"),
  );
  const at = Date.UTC(2026, 11, 31, 9);
  expect(
    reportedWords({ you: true, name: null, atMs: at }, at).replace(
      /\d\d:\d\d/,
      "16:05",
    ),
  ).toBe(wordsOf("Reported by the agent"));
  expect(reportedWords({ you: false, name: "Sam", atMs: at }, at)).toBe(
    wordsOf("Reported by the agent, for somebody else"),
  );
  expect(ABSENT).toBe(wordsOf("No access, or absent"));
  expect(design).toContain(`Recorded. ${NOT_RECEIVED.slice(0, -1)}`);
  expect(design).toContain(CAN_BE_UNDONE);
  expect(design).toContain(`*${sentName("One page").replace(/[“”]/g, '"')}*`);
});

test("a day of another year is never called today, and says its year", () => {
  const at = (year: number, month: number, day: number) =>
    new Date(year, month, day, 9).getTime();
  const now = at(2026, 11, 31) + 3_600_000;
  expect(
    [at(2026, 11, 31), at(2026, 11, 30), at(2025, 11, 31), at(2027, 0, 1)].map(
      (moment) => momentWords(moment, now),
    ),
  ).toEqual([
    "today at 09:00",
    "Dec 30 at 09:00",
    "Dec 31, 2025 at 09:00",
    "Jan 1, 2027 at 09:00",
  ]);
  // The same where the Hub tells only the day.
  const day = (year: number, month: number, date: number) =>
    dayWords(Date.UTC(year, month, date), Date.UTC(2026, 11, 31, 9));
  expect([day(2026, 11, 29), day(2025, 11, 31), day(2025, 11, 30)]).toEqual([
    "on Dec 29",
    "on Dec 31, 2025",
    "on Dec 30, 2025",
  ]);
});

test("a long name leaves the sentence its room", () => {
  const whole = "N".repeat(24);
  expect(firstWords(whole, "today", false)).toBe(
    `${whole} answered this today.`,
  );
  expect(firstWords(`${whole}N`, "today", false)).toBe(
    `${"N".repeat(23)}… answered this today.`,
  );
});

test("what hangs on an answer is said to depend on it", () => {
  const words = (cited: number) =>
    effectWords({ answer: { received: true }, cited } as DecisionCard);
  expect(words(0)).toContain(
    "No other question, issue or pull request depends on it.",
  );
  expect(words(1)).toContain(
    "1 question, issue or pull request depends on it.",
  );
  expect(words(2)).toContain(
    "2 questions, issues and pull requests depend on it.",
  );
});

test("the day of somebody else's answer is one of UTC", () => {
  const at = Date.UTC(2026, 11, 31);
  expect(dayWords(at, at + 86_399_999)).toBe("today");
  expect(dayWords(at, at + 86_400_000)).toBe("yesterday");
  expect(dayWords(at, at + 2 * 86_400_000)).toBe("on Dec 31, 2026");
});

test("a question of somebody else's agent names the day it was asked, and never a time", () => {
  const day = Date.UTC(2026, 11, 31);
  const words = {
    wording: { alreadyDone: "Nothing" },
  } as unknown as QuestionWords;
  const drawn = (askedAtMs: number, now: number) => {
    const card = { askId: "ask_1", number: 4, askedAtMs } as DecisionCard;
    const shown = { ...card, topicTitle: "The report", words: null };
    const at = { opened: false, now, tab: "all" } as const;
    return [
      questionRow(shown, at).querySelector(".inbox-line")?.textContent,
      basis(shown, words).querySelector("p:last-child")?.textContent,
    ];
  };
  const noon = day + 12 * 3_600_000;
  expect(drawn(day, noon)).toEqual(["D4Asked today", "Asked on Dec 31, 2026"]);
  expect(drawn(day, noon + 86_400_000)[0]).toBe("D4Asked yesterday");
  const [row, below] = drawn(noon - 60_000, noon);
  expect(row).toBe("D41m since it was asked");
  expect(below).toMatch(/:59/);
});
