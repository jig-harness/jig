// A kill cuts a fold of the recovery log off, and the power fails while the next
// run folds again. The disk then holds any part of what the first one wrote.
import { expect, test } from "bun:test";
import { outcomeOf } from "./json-process.ts";
import type { Beside, Outcome } from "./killed-fold-process.ts";

test.concurrent.each([
  ["a log", "alone"],
  ["a log and its copy", "copy"],
  ["a log that still has its draft's name", "draft"],
] as const)(
  "%s: a power cut after a fold that was killed takes no acknowledged change and leaves no log that is refused",
  async (_, beside: Beside) => {
    const { kills, cuts, lost, problems }: Outcome = await outcomeOf(
      "killed-fold-process.ts",
      beside,
    );
    expect(problems).toEqual([]);
    expect(kills).toBeGreaterThan(10);
    expect(lost).toBeGreaterThan(100);
    expect(cuts).toBeGreaterThan(lost);
  },
  110_000,
);
