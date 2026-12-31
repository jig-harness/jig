/** Whether a question that an agent returned as its result can be put to a
 * person. The harness asks before it hands the question over, and the Hub
 * asks again. */
import { checkParkedDecision, DECISION_BYTE_LIMIT } from "./park.ts";

/** Control characters, except a tab or a line break, and every character that
 * changes the order or hides a part of the text around it. */
const MISLEADING =
  /[^\P{Cc}\t\n]|[\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\ufeff]/u;

/** Whether any text in this value shows a person something else than it says. */
export function hidesText(value: unknown): boolean {
  if (typeof value === "string") return MISLEADING.test(value);
  return (
    typeof value === "object" &&
    value !== null &&
    Object.values(value).some(hidesText)
  );
}

const JOINS =
  "\\p{Script=Arabic}\\p{Script=Syriac}\\p{Script=Devanagari}\\p{Script=Bengali}\\p{Script=Gurmukhi}\\p{Script=Gujarati}\\p{Script=Oriya}\\p{Script=Tamil}\\p{Script=Telugu}\\p{Script=Kannada}\\p{Script=Malayalam}\\p{Script=Sinhala}\\p{Script=Khmer}";
/** Where a character without a picture of its own belongs: it picks or joins an
 * emoji, or shapes two letters of a script that joins them. */
const SHAPING = new RegExp(
  [
    "(?<=[\\p{Extended_Pictographic}\\p{Emoji_Modifier}])\\ufe0f?(?:\\u200d(?=\\p{Extended_Pictographic}))?",
    "(?<=[0-9#*])\\ufe0f(?=\\u20e3)",
    `(?<=[${JOINS}])[\\u200c\\u200d](?=[${JOINS}])`,
  ].join("|"),
  "gu",
);
/** Characters that show nothing, or a space that no eye tells from none. */
const UNSEEN = /[\p{Default_Ignorable_Code_Point}\u2800]/u;

/** Whether a name holds a character that shows nothing. Two names on two buttons
 * could then look the same, and one could be empty. */
export const showsLess = (name: string): boolean =>
  UNSEEN.test(name.replace(SHAPING, ""));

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
    ...(hidesText(question)
      ? ["$ holds a control character, or one that hides or reorders text"]
      : []),
  ];
}
