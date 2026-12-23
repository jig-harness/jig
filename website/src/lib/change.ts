/**
 * The example change the home page follows: one issue, from the request to
 * the merge. The picture (components/RouteArt.astro) draws a machine per
 * step and links to it; the page tells each step in the same order. The
 * example is invented, and the page says so.
 */
export type Tone = "accent" | "amber" | "blue";

export interface ChangeStep {
  /** The step's anchor on the home page. */
  id: string;
  /** The step's one-word name, as the picture labels its machine. */
  name: string;
  tone: Tone;
  title: string;
  text: string;
  /** The line over the evidence: which record, at which revision. */
  record: string;
  /** What the step leaves behind: a line of the file, its cells, or a sentence. */
  evidence: { code?: string; cells?: string[]; says?: string };
}

export const EXAMPLE = { ref: "#42", title: "Export as CSV" };

export const CHANGE: readonly ChangeStep[] = [
  {
    id: "issue",
    name: "Issue",
    tone: "accent",
    title: "One request, in writing",
    text: "A team wants to export contacts to a spreadsheet. A person writes it in an issue. An agent takes it and reads the rules in the repository.",
    record: "Issue #42",
    evidence: {
      says: "Each contact gets one row. The name stays in one cell, even with a comma in it.",
    },
  },
  {
    id: "build",
    name: "Build",
    tone: "accent",
    title: "The agent opens a pull request",
    text: "The agent adds an export button. It joins each name and number with a comma, then opens a pull request for the team to read.",
    record: "First revision · 4a9bd8f",
    evidence: { code: "Rivera, Ana,12" },
  },
  {
    id: "check",
    name: "Check",
    tone: "amber",
    title: "A comma breaks the test",
    text: "The test reads the exported file back in. Both commas count as separators, so one name lands in two cells. The change stops here.",
    record: "Failed · expected 2 cells, got 3",
    evidence: { cells: ["Rivera", "Ana", "12"] },
  },
  {
    id: "repair",
    name: "Repair",
    tone: "amber",
    title: "The name stays together",
    text: "The agent follows the failure back to the code and puts quotes around the name. The checks run again on the new revision.",
    record: "Passed · 2 cells · 8bc219e",
    evidence: { cells: ["Rivera, Ana", "12"] },
  },
  {
    id: "review",
    name: "Review",
    tone: "blue",
    title: "A separate look at the fix",
    text: "A reviewer that did not write the change compares it with the issue. A finding would send it back for another repair.",
    record: "Review · 8bc219e",
    evidence: {
      says: "The name stays in one cell. The test covers the comma. No findings remain.",
    },
  },
  {
    id: "merge",
    name: "Merge",
    tone: "blue",
    title: "You decide when to merge",
    text: "By default, a person makes the final call. The checks and the review cover this exact revision. A new commit needs them again.",
    record: "Ready for a decision · 8bc219e",
    evidence: { says: "Checks passed. Review complete. No conflicts." },
  },
];
