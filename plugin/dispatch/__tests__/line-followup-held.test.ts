/**
 * The line's queue for a merged pull request a person's hold label keeps its
 * follow-up off: a follow-up held, in a group of its own, never an open pull
 * request under Held.
 */
import { describe, expect, it } from "bun:test";
import { buildLine } from "../lib/line.ts";
import { input, report } from "./line-fixtures.ts";

const WHY = "follow-up held: merged with the hold label on";

describe("buildLine's queue", () => {
  it("lists a merged pull request's held follow-up apart from the pull requests a hold keeps off", () => {
    const line = buildLine(
      input({
        reports: [
          report({
            labels: {
              prefix: "jig:",
              onlyLabeled: false,
              unlabeled: 0,
              states: [],
              commands: [],
              held: [
                { target: "PR #6", stage: "rearm", reason: "hold label" },
                { target: "PR #8", stage: "followup", reason: WHY },
              ],
              writes: [],
            },
          }),
        ],
      }),
    );
    const byTarget = new Map(line.queue.map((q) => [q.target, q]));
    expect(byTarget.get("PR #6")).toMatchObject({
      source: "held",
      group: "held",
    });
    expect(byTarget.get("PR #8")).toMatchObject({
      source: "merged",
      group: "followup-held",
      why: WHY,
    });
    expect(
      line.queue.filter((q) => q.group === "held" && q.target === "PR #8"),
    ).toEqual([]);
  });
});
