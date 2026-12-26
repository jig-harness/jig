// Scope: whether the words of a submitted review name a severe finding, or say
// that the review is incomplete. Only a line that opens that way counts. The
// same words inside a sentence, or in code, are a mention.
import { withoutFencedExamples } from "../../../../plugin/shared/review-summary/markdown-examples.ts";

/** What may stand before the first word: list and quote marks, emphasis, icons.
 * A quotation mark or a backtick stays, since what it opens is a mention. */
const LEAD = /^(?:\d+[.)]\s|[^\p{L}\p{N}`"'<“‘])+/u;
/** `**Critical**: …`, `High severity: …`, `P1 — …`. */
const SEVERE =
  /^(?:critical|blocker|high|p[01])(?:[ -](?:severity|priority|findings?|issues?))*[*_\]]*[ \t]*(?::|[—–-](?=\s))[*_ \t]*/iu;
const INCOMPLETE =
  /^(?:(?:the|this) )?review(?: (?:is|was))? (?:incomplete|not complete)(?=[*_]*[ \t]*(?:$|[.:;,!(—–]|- |because\b|since\b|as\b|due\b))/iu;
/** A label that says there is none, and what follows it on the line. */
const NOTHING =
  /^(?:none|nothing|zero|0|n\/a|no (?:findings?|issues?))(?: (?:findings?|issues?|found|reported))*[*_)]*[ \t]*(?:$|[,;·|]|\.(?=\s|$))/iu;

const withoutLead = (line: string) => line.trim().replace(LEAD, "");

/** `next` is the text below a label that stands alone on its line. */
function isSevere(line: string, next = ""): boolean {
  const label = SEVERE.exec(line)?.[0];
  if (label === undefined) return false;
  const said = line.slice(label.length) || next;
  const nothing = NOTHING.exec(said)?.[0];
  return (
    nothing === undefined ||
    said
      .slice(nothing.length)
      .split(/[,;·|]|\.\s/)
      .some((part) => isSevere(withoutLead(part)))
  );
}

/** The lines that stand in no code block, read twice: without the comments, and
 * with their marks taken out, since one that never closes may hide a finding. A
 * mark can also open or close a code block, so each reading may show a line that
 * the other does not. */
const proseReadings = (body: string) =>
  [body, body.replaceAll("<!--", "")].map((text) =>
    withoutFencedExamples(text).split("\n").map(withoutLead).filter(Boolean),
  );

/** Whether a line opens by saying that the review is incomplete. */
export const saysIncomplete = (body: string): boolean =>
  proseReadings(body).some((lines) =>
    lines.some((line) => INCOMPLETE.test(line)),
  );

/** Whether a line opens by naming a severe finding. */
export const namesSevere = (body: string): boolean =>
  proseReadings(body).some((lines) =>
    lines.some((line, index) => isSevere(line, lines[index + 1])),
  );
