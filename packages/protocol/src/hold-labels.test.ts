import { expect, test } from "bun:test";
import { matchedHoldLabel } from "./hold-labels.ts";

test.each<
  [readonly string[], readonly string[] | undefined, string | undefined]
>([
  [["ready", "jig:hold"], undefined, "jig:hold"],
  // Label names compare without case, as GitHub's do; the label is returned
  // as the item carries it.
  [["ready", "Jig:Hold"], undefined, "Jig:Hold"],
  [["CI:HOLD"], undefined, "CI:HOLD"],
  [["OPS:Hold"], ["jig:hold", "ops:hold"], "OPS:Hold"],
  [["holder", "ops:hold"], undefined, undefined],
  [[], undefined, undefined],
])("labels %p with holds %p match %p", (labels, holds, expected) => {
  expect(matchedHoldLabel(labels, holds)).toBe(expected);
});
