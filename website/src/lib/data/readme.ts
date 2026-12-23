/**
 * The parts of the README the site lays out: the headline, the sentences
 * under it and what Jig is, which it opens with; the two steps Jig comes
 * in; and its list of ways to use Jig.
 */
import { leadOf, listItems, paragraphs, section, sections } from "../source.ts";

export interface ReadmeOpening {
  /** The bold line under the title: "From issue to merge." */
  headline: string;
  /** What a reader does with Jig and gets from it, Markdown. */
  deck: string;
  /** What Jig is, Markdown. */
  statement: string;
}

export interface ReadmeStep {
  lead: string;
  /** The step's text without its lead, Markdown. */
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
 * headline, then the sentences under it, then what Jig is. A README that
 * opens in another shape fails the build here rather than giving the home
 * page a hero that says nothing.
 */
export function readmeOpening(readme: string): ReadmeOpening {
  const [headline = "", deck = "", statement = ""] = paragraphs(
    sections(readme)[0]?.body ?? "",
  )
    .map(oneLine)
    .filter((p) => !/^(#|<!--|!\[[^\]]*\]\([^)]*\)$)/.test(p));
  if (!/^\*\*[^*]+\*\*$/.test(headline))
    throw new ReadmeShapeError(
      "README.md: the first paragraph under the title must be the bold headline",
    );
  if (!deck || /^(\*\*|Jig is )/.test(deck))
    throw new ReadmeShapeError(
      "README.md: the paragraph after the headline must say what a reader does with Jig",
    );
  if (!statement.startsWith("Jig is "))
    throw new ReadmeShapeError(
      'README.md: the third paragraph must say what Jig is, starting "Jig is"',
    );
  return { headline: headline.slice(2, -2), deck, statement };
}

/** The two steps, from the list in "Two steps". */
function readmeSteps(body: string): ReadmeStep[] {
  const steps = listItems(body).map((i) => ({
    lead: leadOf(i.text),
    body: afterLead(i.body),
  }));
  if (steps.length !== 2 || steps.some((s) => !s.lead || !s.body))
    throw new ReadmeShapeError(
      'README.md: "Two steps" must list two steps, each with a bold lead and its text',
    );
  return steps;
}

export function parseReadme(readme: string): {
  opening: ReadmeOpening;
  steps: ReadmeStep[];
  ways: { n: number; lead: string; body: string }[];
} {
  const parts = sections(readme);
  return {
    opening: readmeOpening(readme),
    steps: readmeSteps(section(parts, "Two steps")),
    ways: listItems(section(parts, "Ways to use")).map((i) => ({
      n: i.n,
      lead: leadOf(i.text),
      body: i.body,
    })),
  };
}
