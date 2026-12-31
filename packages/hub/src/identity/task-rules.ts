// Scope: what the Hub asks of the words of a task before it writes them, and
// what an agent hears when a step with one is refused. No sentence here repeats
// what the caller sent.
import { MAX_TASK_TEXT_BYTES, type TaskWrite } from "@jig/protocol/topic-calls";
import { scanCredentials } from "../../../../plugin/shared/credential-grammar.ts";
import {
  hidesText,
  showsLess,
} from "../../../../plugin/shared/decisions/question.ts";
import { type RefusalCode, RequestRefusal } from "../server/refusal.ts";
import type { StorageRefusal } from "../storage/connection.ts";
import { canonicalJson } from "../storage/records.ts";

/** Whether the text holds something in the form of a known kind of token. */
export const holdsToken = (text: string): boolean =>
  scanCredentials(text).spans.some(({ what }) => what.kind === "token");

/** What is wrong with the words of a step, each named by its place. */
export function taskFaults(asked: TaskWrite): string[] {
  if (asked.act === "withdraw") return [];
  const faults: string[] = [];
  const texts =
    asked.act === "reopen"
      ? [asked.reason]
      : Object.values(asked.task.wording)
          .flat()
          .filter((one) => typeof one === "string");
  if (texts.some(hidesText))
    faults.push(
      "a text holds a control character, or one that hides or reorders text",
    );
  if (texts.some(holdsToken))
    faults.push(
      "a text holds what looks like a token. Say where it goes, and never the token itself",
    );
  if (asked.act === "reopen") return faults;
  const { wording } = asked.task;
  if (showsLess(wording.title))
    faults.push("the title holds a character that shows nothing");
  const size = Buffer.byteLength(canonicalJson(wording));
  if (size > MAX_TASK_TEXT_BYTES)
    faults.push(
      `the texts of the task take ${size} bytes, over the limit of ${MAX_TASK_TEXT_BYTES}`,
    );
  return faults;
}

/** The refusals that only a task has. Any other one is a topic's. */
export function taskRefusal(
  code: StorageRefusal,
  { act }: Pick<TaskWrite, "act">,
): RequestRefusal | undefined {
  const told = (as: RefusalCode, why: string) =>
    new RequestRefusal(as, undefined, undefined, `Nothing was written. ${why}`);
  switch (code) {
    case "proposal-mismatch":
      return told(
        "invalid-request",
        act === "add"
          ? "The topic has no question or task with one of these names. Name them as in D4 or T2."
          : "The topic has no task with this number.",
      );
    case "attempt-closed":
      if (act === "add")
        return told(
          code,
          "A question or task that you named is not open any more. Read the topic, then name only what still waits.",
        );
      return told(
        code,
        act === "reopen"
          ? "Only a task that your person said is done can be opened again. Read the task."
          : "The task is not open any more. If your person said that it is done and it is not, open it again with a reason.",
      );
    case "exclusive-target-conflict":
      return told(
        "exclusivity-held",
        "The task would wait for something that waits for the task, so neither could ever be done.",
      );
    default:
      return undefined;
  }
}
