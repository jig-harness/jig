/**
 * Where an earlier factory address lands now.
 *
 * Links into these pages exist outside this site (bookmarks, other
 * documents), so every page that was folded into another forwards to the page
 * that holds its subject, and so does every anchor the overview had. The
 * sets are closed: they are the pages and anchors the earlier layouts had,
 * which no longer change.
 */

/** FACTORY.md in full, under Docs: the exact rules behind the visitor pages. */
export const REFERENCE = "/docs/how-it-works/";

const DESIGN = `${REFERENCE}#deciding-what-to-build`;
const STANDS_ON = `${REFERENCE}#what-it-stands-on`;
const PROVIDES = `${REFERENCE}#what-jig-provides-to-build-it`;
const LEARNING = `${REFERENCE}#the-loop-that-sharpens-it`;
const STATIONS = "/factory/line/";

/** Where a station is explained, by its id in FACTORY.md: the line's on their
    page, the design stages in the reference. */
export const stationHref = (id: string): string =>
  id.startsWith("b") && id !== "band" ? `${STATIONS}#station-${id}` : DESIGN;

/** The design stages' anchors, `station-a1` to `station-a5`, and their band. */
const DESIGN_STAGES = ["a1", "a2", "a3", "a4", "a5", "band"];

export interface MovedPage {
  /** What the page was called. */
  title: string;
  /** Where its subject is now, and the name of that place. */
  to: string;
  name: string;
  /** The page's own anchors that land elsewhere than `to`. An anchor that is
      not named here is dropped. */
  anchors: Readonly<Record<string, string>>;
}

/** The pages that lost their address under /factory/, by their old name. */
export const MOVED_PAGES: Readonly<Record<string, MovedPage>> = {
  execution: {
    title: "The line",
    to: STATIONS,
    name: "The line",
    anchors: {
      execution: `${STATIONS}#line`,
      line: `${STATIONS}#line`,
      prloop: `${STATIONS}#before-the-merge`,
      ...Object.fromEntries(
        ["b1", "b2", "b3", "b4", "b5", "b6", "b7"].flatMap((id) => [
          [`line-${id}`, `${STATIONS}#station-${id}`],
          [`station-${id}`, `${STATIONS}#station-${id}`],
        ]),
      ),
    },
  },
  design: {
    title: "Deciding what to build",
    to: DESIGN,
    name: "Deciding what to build, in the reference",
    anchors: {},
  },
  scaffolding: {
    title: "What it stands on",
    to: STANDS_ON,
    name: "What it stands on, in the reference",
    anchors: { provides: PROVIDES, fitted: PROVIDES, "trk-cap": PROVIDES },
  },
  "learning-loop": {
    title: "The loop that sharpens it",
    to: LEARNING,
    name: "The loop that sharpens it, in the reference",
    anchors: {},
  },
};

/** Every anchor the overview had, and the address that holds it now. Built
    without a prototype, so a fragment such as `#constructor` names nothing. */
export const MOVED_ANCHORS: Readonly<Record<string, string>> = Object.assign(
  Object.create(null),
  {
    ...Object.fromEntries(Object.entries(MOVED_PAGES.execution?.anchors ?? {})),
    "execution-level": `${STATIONS}#line`,
    "line-level": `${STATIONS}#line`,
    design: DESIGN,
    "design-level": DESIGN,
    ...Object.fromEntries(DESIGN_STAGES.map((id) => [`station-${id}`, DESIGN])),
    levels: DESIGN,
    "fx-cap": DESIGN,
    "mx-cap": `${STATIONS}#line`,
    scaffolding: STANDS_ON,
    "scaffolding-many": STANDS_ON,
    "job-context": STANDS_ON,
    "job-verification": STANDS_ON,
    "job-knowledge": STANDS_ON,
    provides: PROVIDES,
    fitted: PROVIDES,
    "trk-cap": PROVIDES,
    flywheel: LEARNING,
    learning: LEARNING,
    person: `${REFERENCE}#what-stays-with-a-person`,
    platform: `${REFERENCE}#what-the-platform-supplies`,
  },
);
