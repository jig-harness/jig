/**
 * The parts of the README the site lays out: the headline and what
 * Jig is, which it opens with; how a team runs it; and its list of ways to
 * use Jig.
 */
import { leadOf, listItems, paragraphs, section, sections } from "../source.ts";

export interface ReadmeOpening {
  /** The bold line under the title: "From issue to merge." */
  headline: string;
  /** What Jig is, then what it does to a change, Markdown. */
  statement: string;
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
  const [headline = "", statement = ""] = paragraphs(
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
  return { headline: headline.slice(2, -2), statement };
}

const RUNS = "How a team runs it";
/** The ways to run Jig, from the list in "How a team runs it". */
function readmeRuns(body: string): ReadmeRun[] {
  const runs = listItems(body).map((i) => ({
    lead: leadOf(i.text),
    body: afterLead(i.body),
  }));
  if (runs.length !== 2 || runs.some((r) => !r.lead || !r.body))
    throw new ReadmeShapeError(
      `README.md: "${RUNS}" must list the session and the hub, each with a bold lead and its text`,
    );
  return runs;
}

export function parseReadme(readme: string): {
  opening: ReadmeOpening;
  runs: ReadmeRun[];
  ways: { n: number; lead: string; body: string }[];
} {
  const parts = sections(readme);
  return {
    opening: readmeOpening(readme),
    runs: readmeRuns(section(parts, RUNS)),
    ways: listItems(section(parts, "Ways to use")).map((i) => ({
      n: i.n,
      lead: leadOf(i.text),
      body: i.body,
    })),
  };
}
