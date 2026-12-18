import { expect, test } from "bun:test";
import { dispatchSection } from "../lib/section.ts";
import {
  LOCAL_SECTION_KEYS,
  readLocalSection,
} from "../../skills/do-item/scripts/lib/dispatch-section.ts";

const WHERE = "repo@main:.config/jig.yaml";
const LABELS = "dispatch:\n  labels:\n    prefix: state\n";

test("the local reader returns the labels of a section the dispatcher refuses over its own key", () => {
  const file = `${LABELS}  overlap: nonsense\n`;
  const read = readLocalSection(file, WHERE);
  expect(read.ok).toBe(true);
  if (!read.ok) return;
  expect(read.value.section.labels.prefix).toBe("state");
  expect(dispatchSection(read.value.values).ok).toBe(false);
});

test("the local reader still refuses a bad local setting, and a file that does not parse", () => {
  expect(readLocalSection("dispatch:\n  states: [nope]\n", WHERE).ok).toBe(
    false,
  );
  const unreadable = readLocalSection("dispatch: [", WHERE);
  expect(unreadable.ok).toBe(false);
  if (!unreadable.ok) expect(unreadable.failure.code).toBe("unreadable");
});

test("the keys the local reader names are keys the dispatcher accepts", () => {
  for (const key of LOCAL_SECTION_KEYS) {
    const values = { dispatch: { [key]: undefined } };
    expect(dispatchSection(values).ok).toBe(true);
  }
});
