/**
 * An answer choosing an option keeps choosing it after the tracker hands the
 * comment back from Jira's document format, whatever Markdown the option's
 * name carries: the comment is written as `jig send` writes it, sent through
 * the format and back, read as the dispatcher reads a tracker's comments,
 * and its choice read as every reader reads one.
 */
import { describe, expect, it } from "bun:test";
import { answerComment } from "../../shared/decisions/answer-record.ts";
import { decisionDigest } from "../../shared/decisions/digest.ts";
import type { ParkedDecision } from "../../shared/decisions/park.ts";
import {
  adfToMarkdown,
  markdownToAdf,
} from "../../skills/do-item/scripts/lib/tracker/jira/adf.ts";
import type {
  CommentFact,
  Tracker,
} from "../../skills/do-item/scripts/lib/tracker/port.ts";
import { parseAnswerComment } from "../../skills/drive-pr/scripts/lib/answer-forms.ts";
import type { ParkedItem } from "../../skills/drive-pr/scripts/lib/state/schema.ts";
import { readTrackerAnswers } from "../lib/tracker-answers.ts";

const KEY = "pickup";
const AT = "2026-11-12T11:00:00.000Z";
const PERSON = { id: "u-person", name: "Sam" };
const SELF = { id: "u-factory", name: "Jig Factory" };

function decisionOffering(name: string): ParkedDecision {
  return {
    schema: "parked-decision/v1",
    class: "scope",
    call: {
      id: "a",
      question: "How should the pickup go on?",
      recommended: "keep",
      why: "Keeps the current behaviour",
      options: [
        { id: "keep", name: "Keep it", summary: "Keep it", pay: ["Nothing"] },
        { id: "pick", name, summary: "Take this one", pay: ["A change"] },
      ],
    },
    steps: [],
    alreadyDone: "Framed the decision",
  };
}

function itemOf(decision: ParkedDecision): ParkedItem {
  return {
    key: KEY,
    kind: "finding",
    reason: decision.call.question,
    round: 1,
    at: "2026-11-12T10:00:00.000Z",
    decision,
  };
}

function choosing(name: string, digest: string): string {
  return answerComment(
    KEY,
    `choose ${name} [${digest}]`,
    null,
    { login: PERSON.name, host: "sha256:0123456789abcdef" },
    AT,
    { decision: digest, choice: { option: name, form: "choose" } },
  );
}

/** `body` as the dispatcher reads it from a tracker that hands it over as `body`. */
async function readBack(body: string) {
  const comment: CommentFact = {
    id: "c-1",
    body,
    createdAt: AT,
    trusted: true,
    author: PERSON,
  };
  const tracker = {
    adapter: "jira",
    commentAuthors: true,
    issueComments: async () => ({ comments: [comment] }),
  } as unknown as Tracker;
  const read = await readTrackerAnswers(tracker, "ENG-12", async () => SELF);
  if (!read.ok) throw new Error(read.failure.reason);
  const [only] = read.value.comments;
  if (only === undefined) throw new Error("expected the person's comment");
  return only;
}

describe("an answer choosing an option, after a trip through Jira's document format", () => {
  it.each([
    "Release it",
    "Use _strict_ mode",
    "Use *strict* mode",
    "Use `strict` mode",
    "Use **strict** mode",
    "Keep my_flag",
    "Use _*x*_ mode",
  ])("still chooses %j", async (name) => {
    const decision = decisionOffering(name);
    const digest = decisionDigest(decision);
    const body = choosing(name, digest);
    const item = itemOf(decision);
    const direct = parseAnswerComment(
      item,
      await readBack(body),
      "conversation",
    );
    expect(direct?.choice).toMatchObject({ option: name, digest });
    const tripped = await readBack(adfToMarkdown(markdownToAdf(body)));
    expect(parseAnswerComment(item, tripped, "conversation")?.choice).toEqual(
      direct?.choice,
    );
  });
});
