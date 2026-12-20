import { expect, test } from "bun:test";
import { keyboardTarget } from "./Commands";

test("split views advance from the open detail even before a row has focus", () => {
  expect(keyboardTarget("next", 3, -1, 0, true)).toEqual({
    index: 1,
    preview: true,
  });
  expect(keyboardTarget("previous", 3, -1, 2, true)).toEqual({
    index: 1,
    preview: true,
  });
  expect(keyboardTarget("next", 3, 1, 0, true)).toEqual({
    index: 2,
    preview: true,
  });
});
test("focus-only layouts start at the edge and leave activation to Enter", () => {
  expect(keyboardTarget("next", 3, -1, 0, false)).toEqual({
    index: 0,
    preview: false,
  });
  expect(keyboardTarget("previous", 3, -1, 1, false)).toEqual({
    index: 2,
    preview: false,
  });
  expect(keyboardTarget("next", 3, 2, 1, false)).toEqual({
    index: 2,
    preview: false,
  });
});
