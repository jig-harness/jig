/**
 * The parts of the README the site lays out: the headline and what
 * Jig is, which it opens with; and how a team runs it.
 */
import { leadOf, listItems, paragraphs, section, sections } from "../source.ts";

export interface ReadmeOpening {
  /** The bold line under the title: "Many changes at once, from issue to merge." */
  headline: string;
  /** What Jig is, then what it does to a change, Markdown. */
  statement: string;
  /** What a reader can install, and what has no public release, Markdown. */
  available: string;
}

/** A way to run Jig: in your session, or with a hub. */
export interface ReadmeRun {
  lead: string;
  /** The way's text without its lead, Markdown. */
  body: string;
}

/** The README lost a part the site lays out. */
class ReadmeShapeError extends Error {}

const oneLine = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .join(" ")
    .trim();

/** A list item's text after its bold lead, whose colon or period goes with it. */
const afterLead = (body: string) =>
  oneLine(body.replace(/^\*\*[^*]+\*\*[:.]?\s*/, ""));

/**
 * The opening: under the title, the logo and any comment aside, the bold
 * headline, then what Jig is. A README that
 * opens in another shape fails the build here rather than giving the home
 * page a hero that says nothing.
 */
export function readmeOpening(readme: string): ReadmeOpening {
  const [headline = "", statement = "", available = ""] = paragraphs(
    sections(readme)[0]?.body ?? "",
  )
    .map(oneLine)
    .filter((p) => !/^(#|<!--|!\[[^\]]*\]\([^)]*\)$)/.test(p));
  if (!/^\*\*[^*]+\*\*$/.test(headline))
    throw new ReadmeShapeError(
      "README.md: the first paragraph under the title must be the bold headline",
    );
  if (!statement.startsWith("Jig is "))
    throw new ReadmeShapeError(
      'README.md: the paragraph after the headline must say what Jig is, starting "Jig is"',
    );
  if (!available.startsWith("You can install "))
    throw new ReadmeShapeError(
      'README.md: the paragraph after what Jig is must say what a reader can install, starting "You can install"',
    );
  return { headline: headline.slice(2, -2), statement, available };
}

const RUNS = "How a team runs it";
/** Its items, in the order the site shows them. */
const RUN_LEADS = ["In your session", "With a hub"];
/** The ways to run Jig, from the list in "How a team runs it". */
function readmeRuns(body: string): ReadmeRun[] {
  const runs = listItems(body).map((i) => ({
    lead: leadOf(i.text),
    body: afterLead(i.body),
  }));
  if (
    runs.map((r) => r.lead).join() !== RUN_LEADS.join() ||
    runs.some((r) => !r.body)
  )
    throw new ReadmeShapeError(
      `README.md: "${RUNS}" must list ${RUN_LEADS.map((l) => `"${l}"`).join(" and ")}, in that order, each with its text`,
    );
  return runs;
}

export function parseReadme(readme: string): {
  opening: ReadmeOpening;
  runs: ReadmeRun[];
} {
  const parts = sections(readme);
  return {
    opening: readmeOpening(readme),
    runs: readmeRuns(section(parts, RUNS)),
  };
}
