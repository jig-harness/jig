// Scope: whether the words of a submitted review name a severe finding, or say
// that the review is incomplete. Only a line that opens that way counts. The
// same words inside a sentence, or in code, are a mention.
import { withoutFencedExamples } from "../../../../plugin/shared/review-summary/markdown-examples.ts";

/** What may stand before the first word: list and quote marks, emphasis, icons.
 * A quotation mark or a backtick stays, since what it opens is a mention. */
const LEAD = /^(?:\d+[.)]\s|[^\p{L}\p{N}`"'<“‘])+/u;
/** `**Critical**: …`, `High severity: …`, `P1 — …`. */
const SEVERE =
  /^(critical|blocker|high|p[01])(?:[ -](?:severity|priority|findings?|issues?))*[*_\]]*[ \t]*(?::|[—–-](?=\s))[*_ \t]*/iu;
const INCOMPLETE =
  /^(?:(?:the|this) )?review(?: (?:is|was))? (?:incomplete|not complete)(?=[*_]*[ \t]*(?:$|[.:;,!(—–]|- |because\b|since\b|as\b|due\b))/iu;
/** A zero count, or an exact denial of a finding of the labelled severity. */
const NOTHING =
  /^(?:(?:none|nothing|zero|0|n\/a)(?: (?:findings?|issues?))?|no (?:findings?|issues?))(?: (?:found|reported))?(?: \(0 (?:findings?|issues?)\))?[*_]*[ \t]*/iu;
const NO_NAMED_FINDINGS =
  /^no (?:(critical|high)(?:-severity)? (?:findings?|issues?)|(blockers?))(?: (?:found|reported))?[*_]*[ \t]*/iu;
const SEPARATOR = /^(?:[,;·|/—–]|[-.](?=[ \t]|$))[ \t]*/u;
/** `Medium: `, `**Low** - `: the label of a severity that holds no merge. */
const OTHER =
  /^(?:medium|low|info(?:rmational)?|nit(?:pick)?s?|p[2-4])(?:[ -](?:severity|priority|findings?|issues?))*[*_\]]*[ \t]*(?::|[—–-](?=\s))[*_ \t]*/iu;
const COUNT = /^\d+(?: (?:findings?|issues?))?[*_]*[ \t]*/iu;
/** What may end a line of counts, such as the last bar of a table row. */
const END = /^[.,;|]?$/u;
const PASSED = /^[—–-][ \t]+all checks passed\.?$/iu;

const withoutLead = (line: string) => line.trim().replace(LEAD, "");

function denial(said: string, severity: string): string | undefined {
  const plain = NOTHING.exec(said);
  if (plain) return plain[0];
  const named = NO_NAMED_FINDINGS.exec(said);
  if (!named) return undefined;
  const level = named[2] ? "blocker" : named[1]?.toLowerCase();
  return level === severity ? named[0] : undefined;
}

/** A count of a lower severity, or a denial of it. */
function lowerCount(said: string): string | undefined {
  const label = OTHER.exec(said)?.[0];
  if (label === undefined) return undefined;
  const rest = said.slice(label.length);
  const count = COUNT.exec(rest) ?? NOTHING.exec(rest);
  return count ? label + count[0] : undefined;
}

/** A line is clean only when its severe labels all say none. After a denial,
 * read every following clause, including a count of a lower severity. */
function isSevere(line: string, next = ""): boolean {
  const heading = SEVERE.exec(line);
  if (!heading) return false;
  let severity = heading[1]?.toLowerCase();
  let said = line.slice(heading[0].length) || next;
  for (;;) {
    const count = severity ? denial(said, severity) : lowerCount(said);
    if (count === undefined) return true;
    const rest = said.slice(count.length);
    if (END.test(rest) || PASSED.test(rest)) return false;
    const separator = SEPARATOR.exec(rest);
    if (!separator) return true;
    const clause = withoutLead(rest.slice(separator[0].length));
    const severe = SEVERE.exec(clause);
    severity = severe?.[1]?.toLowerCase();
    said = severe ? clause.slice(severe[0].length) : clause;
  }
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
