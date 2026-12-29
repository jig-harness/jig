import { describe, expect, test } from "bun:test";
import { readyCheckNote, readyCheckNoteIn } from "./ready-check-note.ts";

const c = (name: string, status = "failed") => ({ name, status });

describe("readyCheckNote", () => {
  test("returns undefined when no non-required check failed", () => {
    expect(readyCheckNote(undefined)).toBeUndefined();
    expect(readyCheckNote([])).toBeUndefined();
    expect(readyCheckNote([c("lint", "passed")], "CLEAN")).toBeUndefined();
    expect(readyCheckNote([c("e2e", "pending")], "UNSTABLE")).toBeUndefined();
  });

  test("formats one failing non-required check", () => {
    expect(readyCheckNote([c("lint")])).toBe(
      "Ready to merge. One check failed that isn't required: lint.",
    );
  });

  test("formats two, three, and more than three unique checks", () => {
    expect(readyCheckNote([c("lint"), c("lint"), c("docs")])).toBe(
      "Ready to merge. 2 checks failed that aren't required: lint, docs.",
    );
    expect(readyCheckNote([c("lint"), c("bench"), c("docs")])).toBe(
      "Ready to merge. 3 checks failed that aren't required: lint, bench, docs.",
    );
    expect(
      readyCheckNote([c("lint"), c("bench"), c("docs"), c("e2e"), c("spell")]),
    ).toBe(
      "Ready to merge. 5 checks failed that aren't required: lint, bench, docs, and 2 more.",
    );
  });

  test("falls back to unknown-name wording when unreadable or blank", () => {
    const expected =
      "Ready to merge. A check failed that isn't required, and its name is not known.";
    expect(readyCheckNote(undefined, "UNSTABLE")).toBe(expected);
    expect(readyCheckNote([], "UNSTABLE")).toBe(expected);
    expect(readyCheckNote([c("   ")], "UNSTABLE")).toBe(expected);
  });

  test("supports drive-pr state field", () => {
    expect(readyCheckNote([{ name: "lint", state: "failure" }])).toBe(
      "Ready to merge. One check failed that isn't required: lint.",
    );
    expect(
      readyCheckNote([{ name: "e2e", state: "pending" }], "UNSTABLE"),
    ).toBeUndefined();
  });

  test("clips long names cleanly and normalizes whitespace", () => {
    const long = `  ci / ${"a".repeat(60)}\njob  `;
    const note = readyCheckNote([c(long)]);
    expect(note).toBe(
      `Ready to merge. One check failed that isn't required: ci / ${"a".repeat(34)}….`,
    );
  });

  test("extracts the note from row reasons and inbox summaries without swallowing suffixes", () => {
    const dotted = readyCheckNote([c("ci/build.linux (Node 22.0)")]);
    expect(
      readyCheckNoteIn(
        `Last offer declined (busy). ${dotted} History coverage: partial.`,
      ),
    ).toBe(dotted);
    const tricky = readyCheckNote([c("build. — linux")]);
    expect(readyCheckNoteIn(`${tricky} — PR #7 · Title`)).toBe(tricky);
    expect(readyCheckNoteIn("Checks still run.")).toBeUndefined();
  });
});
