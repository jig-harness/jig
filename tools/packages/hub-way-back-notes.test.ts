// The release notes of a Hub release that moves the schema say whether the
// release before it can go on after this one has served.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { HUB_SCHEMA_VERSION } from "../../packages/hub/src/storage/version.ts";

const root = join(import.meta.dirname, "../..");
/** The first schema whose release notes carry the statement. */
const FIRST_STATED = 13;

/** The declaration changes/README.md, "Writing one", asks for: a sentence of
 * its own in the list item, spelled and punctuated as written there. */
const declarations = (item: string) =>
  item
    .split(/(?<=[.!?])\s+/)
    .map((sentence) => sentence.replace(/^- /, "").trim())
    .filter((sentence) =>
      /^Way back after serving: (?:yes|no)\.$/.test(sentence),
    );

/** Whether the list item that moves the database to the schema states its way
 * back. A heading, or a sentence that only mentions the words, is not a
 * declaration. An item ends at the next item or heading, or at a blank line
 * before an unindented paragraph. */
const states = (notes: readonly string[], schema: number) =>
  notes
    .flatMap((note) => note.split(/^(?=- |#)|\n[ \t]*\r?\n(?=\S)/m))
    .filter((item) => item.startsWith("- "))
    .map((item) => item.replaceAll(/\s+/g, " ").trim())
    .some(
      (item) =>
        new RegExp(`\\bto schema ${schema}\\b`).test(item) &&
        declarations(item).length === 1,
    );

test("the notes of every migrating release state the way back", () => {
  const changes = join(root, "changes");
  const hubChangelog = join(root, "packages/hub/CHANGELOG.md");
  const notes = [
    hubChangelog,
    ...readdirSync(changes)
      .filter((name) => name.endsWith(".md") && name !== "README.md")
      .map((name) => join(changes, name)),
  ].map((file) => readFileSync(file, "utf8"));
  const silent = Array.from(
    { length: HUB_SCHEMA_VERSION - FIRST_STATED + 1 },
    (_, at) => FIRST_STATED + at,
  )
    .filter((schema) => !states(notes, schema))
    .map(
      (schema) =>
        `The list item that says "to schema ${schema}" needs the sentence "Way back after serving: yes." or "Way back after serving: no." (changes/README.md, "Writing one").`,
    );
  expect(silent).toEqual([]);
});

test("a statement counts only beside its own schema and with an answer", () => {
  const item = (text: string) => [`### Changed\n\n- ${text}\n- Another.\n`];
  const said = "Moves to schema 14. Way back after\n  serving: no.";
  expect(states(item(said), 14)).toBe(true);
  expect(states(item(said), 1)).toBe(false);
  expect(states(item("Moves to schema 14."), 14)).toBe(false);
  const mention = "Prepares for schema 14. Way back after serving: yes.";
  expect(states(item(mention), 14)).toBe(false);
  expect(
    states(item("Moves to schema 14.\n- Way back after serving: no."), 14),
  ).toBe(false);
  expect(states(item("To schema 14. Way back after serving: ?"), 14)).toBe(
    false,
  );
});

test("only a sentence of its own in the list item declares the way back", () => {
  const item = (text: string) => [`### Changed\n\n- ${text}\n- Another.\n`];
  expect(
    states(["### Changed to schema 14. Way back after serving: yes.\n"], 14),
  ).toBe(false);
  expect(
    states(
      item('Moves to schema 14. The notes say "Way back after serving: yes".'),
      14,
    ),
  ).toBe(false);
  expect(
    states(item("Moves to schema 14. No way back after serving: yes."), 14),
  ).toBe(false);
  expect(
    states(item("Moves to schema 14. Way back after serving: yes or no."), 14),
  ).toBe(false);
  expect(
    states(item("Moves to schema 14. way back after serving: yes."), 14),
  ).toBe(false);
  expect(
    states(item("Way back after serving: yes. Moves to schema 14."), 14),
  ).toBe(true);
});

test("a heading or paragraph after a list item is not part of it", () => {
  const after = (text: string) => [
    `### Changed\n\n- Moves to schema 14.\n\n${text}\n`,
  ];
  expect(states(after("### Way back after serving: yes."), 14)).toBe(false);
  expect(states(after("## Way back after serving: no."), 14)).toBe(false);
  expect(states(after("Way back after serving: yes."), 14)).toBe(false);
  const indented = after("  Way back after serving: yes.");
  expect(states(indented, 14)).toBe(true);
});
