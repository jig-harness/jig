// The release notes of a Hub release that moves the schema say whether the
// release before it can go on after this one has served.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { HUB_SCHEMA_VERSION } from "../../packages/hub/src/storage/version.ts";

const root = join(import.meta.dirname, "../..");
/** The first schema whose release notes carry the statement. */
const FIRST_STATED = 13;

/** Whether the item that moves the database to the schema states its way back.
 * An item that only mentions the schema is another release's. */
const states = (notes: readonly string[], schema: number) =>
  notes
    .flatMap((note) => note.split(/^(?=- |#)/m))
    .map((item) => item.replaceAll(/\s+/g, " "))
    .some(
      (item) =>
        new RegExp(`\\bto schema ${schema}\\b`).test(item) &&
        /\bway back after serving: (?:yes|no)\b/i.test(item),
    );

test("the notes of every migrating release state the way back", () => {
  const changes = join(root, "changes");
  const notes = [
    join(root, "CHANGELOG.md"),
    ...readdirSync(changes)
      .filter((name) => name.endsWith(".md") && name !== "README.md")
      .map((name) => join(changes, name)),
  ].map((file) => readFileSync(file, "utf8"));
  const silent = Array.from(
    { length: HUB_SCHEMA_VERSION - FIRST_STATED + 1 },
    (_, at) => FIRST_STATED + at,
  ).filter((schema) => !states(notes, schema));
  // Add the statement to the change note: changes/README.md, "Writing one".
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
