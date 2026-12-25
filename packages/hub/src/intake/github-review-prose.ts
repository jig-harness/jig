// Scope: whether the words of a submitted review say something that its record
// does not hold: a severe finding, or that the review is incomplete. Only a line
// that opens with such a label counts. The same words inside a sentence, or in
// code, are a mention.
import { unfencedLines } from "../../../../plugin/shared/review-summary/markdown-examples.ts";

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

/** Whether a line opens by naming a severe finding, or by saying that the
 * review is incomplete. */
export function saysMoreThanRecord(body: string): boolean {
  const lines = [...unfencedLines(body)].map(withoutLead).filter(Boolean);
  return lines.some(
    (line, index) => INCOMPLETE.test(line) || isSevere(line, lines[index + 1]),
  );
}
