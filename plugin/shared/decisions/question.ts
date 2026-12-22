/** Whether a question that an agent returned as its result can be put to a
 * person. The harness asks before it hands the question over, and the Hub
 * asks again. */
import { checkParkedDecision, DECISION_BYTE_LIMIT } from "./park.ts";

/** Control characters, except a tab or a line break, and every character that
 * changes the order or hides a part of the text around it. */
const MISLEADING =
  /[^\P{Cc}\t\n]|[\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\ufeff]/u;

function misleads(value: unknown): boolean {
  if (typeof value === "string") return MISLEADING.test(value);
  return (
    typeof value === "object" &&
    value !== null &&
    Object.values(value).some(misleads)
  );
}

/** What is wrong with the question, or nothing. The strict check of the record,
 * its size, and that what a person reads is what the text says. */
export function questionProblems(question: unknown): string[] {
  const size = Buffer.byteLength(JSON.stringify(question) ?? "", "utf8");
  if (size > DECISION_BYTE_LIMIT)
    return [`$ is ${size} bytes, over the limit of ${DECISION_BYTE_LIMIT}`];
  const named =
    typeof question === "object" && question !== null && "class" in question
      ? question.class
      : undefined;
  if (typeof named !== "string" || named.trim() === "")
    return ["$.class must be a non-empty string"];
  return [
    ...checkParkedDecision(question, named),
    ...(misleads(question)
      ? ["$ holds a control character, or one that hides or reorders text"]
      : []),
  ];
}
