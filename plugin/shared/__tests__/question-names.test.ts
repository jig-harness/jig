// Scope: which names of options and questions hold a character that shows
// nothing. Two buttons could then look the same, or one could be empty.
import { expect, test } from "bun:test";
import { showsLess } from "../decisions/question.ts";

test("a character that shows nothing is found in a name", () => {
  for (const [what, character] of [
    ["soft hyphen", "\u00ad"],
    ["combining grapheme joiner", "\u034f"],
    ["Hangul filler", "\u3164"],
    ["halfwidth Hangul filler", "\uffa0"],
    ["Hangul choseong filler", "\u115f"],
    ["Mongolian vowel separator", "\u180e"],
    ["zero-width space", "\u200b"],
    ["zero-width joiner", "\u200d"],
    ["zero-width non-joiner", "\u200c"],
    ["variation selector", "\ufe0f"],
    ["further variation selector", "\u{e0100}"],
    ["tag letter", "\u{e0061}"],
    ["blank Braille pattern", "\u2800"],
  ] as const)
    for (const name of [`Le${character}ft`, `Left${character}`, character])
      expect({ what, name, found: showsLess(name) }).toEqual({
        what,
        name,
        found: true,
      });
});

test("a name that a person can read is taken", () => {
  for (const name of [
    "Left wall",
    "Größe prüfen",
    "左の壁",
    "왼쪽",
    "جدار",
    // Persian and Hindi words that need a joiner inside.
    "می\u200cخواهم",
    "क्\u200dष",
    "Done \u2714\ufe0f",
    "Team \u{1f468}\u200d\u{1f469}\u200d\u{1f467}",
    "\u{1f44d}\u{1f3fd}",
    "Key 1\ufe0f\u20e3",
  ])
    expect({ name, found: showsLess(name) }).toEqual({ name, found: false });
});

test("a joiner that joins nothing is found", () => {
  for (const name of ["می\u200c", "\u{1f468}\u200d", "a\ufe0f\u20e3"])
    expect({ name, found: showsLess(name) }).toEqual({ name, found: true });
});
