import { expect, test } from "bun:test";
import { normalizeAnswerText } from "../decisions/answer-normalize.ts";

test.each([
  ["ＡＰＰＲＯＶＥ！", "approve"],
  ["Don’t release", "don't release"],
  ["“Keep” — current", '"keep" - current'],
  ["**Choose** `Keep`", "choose keep"],
  ["__Choose__ Keep", "choose keep"],
  ["Use *strict* mode", "use _strict_ mode"],
  ["Use _strict_ mode", "use _strict_ mode"],
  ["Use ***strict*** mode", "use _strict_ mode"],
  ["Use _*x*_ mode", "use x mode"],
  ["a*_b", "ab"],
  ["_`_", ""],
  ["  Choose\t\n Keep. ", "choose keep"],
  ["Keep!!", "keep!"],
  ["Keep !", "keep"],
  ["Keep?", "keep?"],
])("normalizes answer spelling %j to %j", (text, expected) => {
  expect(normalizeAnswerText(text)).toBe(expected);
});

test.each(["Use _*x*_ mode", "snake_*glob", "_`_", "Use *strict* mode"])(
  "normalizes %j to text a second normalization keeps",
  (text) => {
    const once = normalizeAnswerText(text);
    expect(normalizeAnswerText(once)).toBe(once);
  },
);
