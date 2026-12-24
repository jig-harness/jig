/**
 * What the station map says at each station of the line, in a visitor's
 * words: what arrives, what happens, and what is handed on. The names, the
 * order and who acts are FACTORY.md's (data/factory.ts). `says` is the phrase
 * in the station's own text there that these words stand for; the test fails
 * when it is gone, so the words are checked again.
 */
import type { Sign, Tone } from "./scene.ts";

export interface StationWords {
  title: string;
  text: string;
  arrives: string;
  handsOn: string;
  says: RegExp;
  sign: Sign;
  tone: Tone;
}

export const STATION_WORDS: Readonly<Record<string, StationWords>> = {
  b1: {
    title: "An agent takes an issue",
    text: "It reads the issue and the rules of the repository. It gets a branch and a copy of the code to itself, and writes down its plan.",
    arrives: "An issue that is ready for work",
    handsOn: "A plan, on a branch of its own",
    says: /a branch, a workspace and a plan/,
    sign: "pick-up",
    tone: "accent",
  },
  b2: {
    title: "The agent makes the change",
    text: "It writes the code and lists the checks that will show it works. Before the change leaves the machine, a review reads it against the repository's rules.",
    arrives: "A plan, on a branch of its own",
    handsOn: "A change that a review has read",
    says: /review before the first push/,
    sign: "build",
    tone: "accent",
  },
  b3: {
    title: "The change becomes a pull request",
    text: "The repository's own settings decide its form: a draft or ready for review, the branch it goes to, and how large it may be. Small issues from one area can share a pull request.",
    arrives: "A change that a review has read",
    handsOn: "An open pull request",
    says: /A pull request shaped/,
    sign: "open",
    tone: "accent",
  },
  b4: {
    title: "Every review comment gets an answer",
    text: "The agent waits for the reviewers. It fixes what they are right about and answers the rest with a reason, then the new code is reviewed again. When a person has to decide, it stops and asks.",
    arrives: "An open pull request",
    handsOn: "A pull request without open comments",
    says: /every finding one recorded outcome/,
    sign: "drive",
    tone: "accent",
  },
  b5: {
    title: "A failed check or a conflict is repaired",
    text: "The agent reads the error, or brings in the newest code from the main branch, and corrects the change. The checks then run again. The number of repairs is limited, and after the last one the work stops for a person.",
    arrives: "A failed check, or a conflict with the main branch",
    handsOn: "Corrected code, back to Drive",
    says: /bounded repair round/,
    sign: "repair",
    tone: "red",
  },
  b6: {
    title: "A person decides about the merge",
    text: "The pull request shows which checks passed and how each comment was answered. A person reads it and merges it, or sends it back.",
    arrives: "A pull request that is ready",
    handsOn: "The change, in the main branch",
    says: /A person merges/,
    sign: "merge",
    tone: "amber",
  },
  b7: {
    title: "What is left over becomes new work",
    text: "After the merge an agent updates the issue. It files what the review put off as issues of their own, and those start again at Pick up.",
    arrives: "A merged change",
    handsOn: "New issues, back to Pick up",
    says: /tracked follow-up items/,
    sign: "follow-up",
    tone: "accent",
  },
};

/** A merged pull request of this repository that a reader can open to see
    the review and the repair the page describes. */
export const EXAMPLE = {
  number: 4905,
  link: "Look at a pull request that was reviewed, corrected and merged",
} as const;
