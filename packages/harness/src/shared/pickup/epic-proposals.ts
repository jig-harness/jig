/**
 * The issues an accepting verdict's report proposes: the numbered, bold
 * titles under any heading a released report template lists work under, or a
 * "Nothing proposed" heading in their place, so a gap named anywhere else
 * never passes for an empty list. The poster refuses a proposal it cannot
 * name, and the settlement refuses to close an epic over one that is neither
 * filed nor declined.
 */
import {
  HEADING,
  headingKey,
  type MarkdownLine,
  markdownLines,
} from "../../../../../plugin/shared/spec/markdown.ts";
import type { EpicVerdict } from "../epic-closure.ts";
import type { ScopeAssessment } from "./epic-sweep-plan.ts";

/** The headings, of this and every released report template, that list work. */
const PROPOSAL_HEADINGS = [
  "proposed bugs",
  "proposed follow-ups",
  "proposed gap sub-issues",
  "follow-ups",
];
const SECTION = new RegExp(`^(?:${PROPOSAL_HEADINGS.join("|")})(?:\\s|$)`);
const NOTHING = "nothing proposed";
const TITLE = /^ {0,3}\d+[.)] +\*\*([^*]+)\*\*/;

export interface ReportProposals {
  titles: string[];
  /** What the report proposes without a title the closure can check. */
  unnamed: string[];
  /** Whether the report says outright that it proposes nothing. */
  nothing: boolean;
}

const isHeading = (line: MarkdownLine) =>
  line.kind === "heading" && !line.quoted && !line.inItem;

/** One proposal section's items, up to the next heading. */
function sectionTitles(
  heading: string,
  lines: readonly MarkdownLine[],
): Pick<ReportProposals, "titles" | "unnamed"> {
  const titles: string[] = [];
  const unnamed: string[] = [];
  for (const { line, depth, quoted } of lines) {
    if (depth !== 0 || quoted) continue;
    const title = TITLE.exec(line)?.[1]?.trim().replace(/:$/, "").trim();
    if (title) titles.push(title);
    else unnamed.push(line.trim());
  }
  if (titles.length + unnamed.length === 0) unnamed.push(heading);
  return { titles, unnamed };
}

/** Every proposal in a report or in the verdict comment that carries it. */
export function reportProposals(report: string): ReportProposals {
  const lines = [...markdownLines(report)];
  const titles: string[] = [];
  const unnamed: string[] = [];
  let nothing = false;
  for (const [index, line] of lines.entries()) {
    if (!isHeading(line)) continue;
    const heading = HEADING.exec(line.line)?.[2] ?? "";
    if (headingKey(heading) === NOTHING) nothing = true;
    if (!SECTION.test(headingKey(heading))) continue;
    const rest = lines.slice(index + 1);
    const end = rest.findIndex(isHeading);
    const section = sectionTitles(
      heading.trim(),
      end === -1 ? rest : rest.slice(0, end),
    );
    titles.push(...section.titles);
    unnamed.push(...section.unnamed);
  }
  return { titles, unnamed, nothing };
}

/**
 * Why the proposals of an `ACCEPT-WITH-FOLLOWUPS` report cannot be answered
 * one by one, or `null` when each has its own title or none is proposed.
 */
export function proposalsDefect({
  titles,
  unnamed,
  nothing,
}: ReportProposals): string | null {
  if (unnamed.length > 0)
    return `it proposes work without a title (${quoted(unnamed)})`;
  if (new Set(titles).size !== titles.length)
    return "its proposals need distinct titles";
  if (nothing && titles.length > 0)
    return 'it proposes work under a "Nothing proposed" heading too';
  if (!nothing && titles.length === 0)
    return 'it neither lists proposals nor says "Nothing proposed" under its own heading';
  return null;
}

const quoted = (titles: readonly string[]) =>
  titles.map((title) => `"${title}"`).join(", ");

/**
 * Why the scope input leaves a proposal of the verdict without an answer. A
 * clean `ACCEPT` that proposes nothing need not say so; one recorded before
 * the poster refused proposals under it answers for each like any other.
 */
export function unsettledProposals(
  verdict: EpicVerdict,
  report: string,
  scope: Pick<ScopeAssessment, "remainder" | "declined">,
): string[] {
  const proposals = reportProposals(report);
  const { titles, unnamed } = proposals;
  const silent = titles.length + unnamed.length === 0;
  const defect =
    verdict === "ACCEPT" && silent ? null : proposalsDefect(proposals);
  const declined = scope.declined ?? [];
  const answered = new Set([
    ...scope.remainder.map(({ title }) => title),
    ...declined,
  ]);
  const open = titles.filter((title) => !answered.has(title));
  const unknown = declined.filter((title) => !titles.includes(title));
  return [
    ...(defect === null
      ? []
      : [
          `the verdict's report does not account for what is left: ${defect}. Run /jig:accept-epic again`,
        ]),
    ...(open.length === 0
      ? []
      : [
          `the verdict proposes ${quoted(open)}: name each in the scope input's remainder with its issue, or in declined`,
        ]),
    ...(unknown.length === 0
      ? []
      : [
          `declined names ${quoted(unknown)}, which the verdict never proposed`,
        ]),
  ];
}
