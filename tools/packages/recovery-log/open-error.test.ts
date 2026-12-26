// An error ends the opening of a used recovery log. The next start has to open it.
import { expect, test } from "bun:test";
import { outcomeOf } from "./json-process.ts";
import type { Outcome } from "./open-error-process.ts";

test.concurrent.each([["equal to it"], ["behind it"]])(
  "an error at any step of opening a used log and a copy %s closes both, is the one reported and leaves them usable",
  async (how) => {
    const copy = how.startsWith("equal") ? "equal" : "behind";
    const { steps, problems }: Outcome = await outcomeOf(
      "open-error-process.ts",
      copy,
    );
    expect(problems).toEqual([]);
    // Both the files' own steps and SQLite's were met.
    expect(steps).toContain("realpathSync");
    expect(steps).toContain("new Database");
    expect(steps.length).toBeGreaterThan(50);
  },
  110_000,
);
