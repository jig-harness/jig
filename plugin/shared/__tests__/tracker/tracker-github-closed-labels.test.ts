/**
 * Regression tests for clearing leftover workflow state labels on GitHub issues
 * that the forge already closed on merge without reopening them.
 */
import { describe, expect, it } from "bun:test";
import {
  gitHub,
  issueNode,
  oneIssue,
  repoLabels,
  writes,
} from "./github-fixtures.ts";

describe("GitHub adapter: clearing leftover state labels on closed issues", () => {
  it("removes state:in-progress from a forge-closed issue on transition to done without reopening or re-closing", async () => {
    const { t, calls } = gitHub(
      (c) => {
        if (c.op === "TrackerIssue")
          return oneIssue(
            issueNode({
              number: 2080,
              labels: ["area:tracker", "state:in-progress"],
              state: "CLOSED",
              stateReason: "COMPLETED",
            }),
          );
        if (c.op === "TrackerLabels")
          return repoLabels("area:tracker", "state:in-progress");
        return {};
      },
      {
        issue_tracker: {
          states: { in_progress: "state:in-progress" },
        },
      },
    );

    await t.transition("#2080", "done");

    expect(writes(calls)).toEqual(["TrackerRemoveLabels"]);
    expect(
      calls.find((c) => c.op === "TrackerRemoveLabels")?.variables.labelIds,
    ).toEqual(["LA_1_state:in-progress"]);
  });

  it("writes nothing when a forge-closed issue already carries no workflow state labels", async () => {
    const { t, calls } = gitHub(
      (c) => {
        if (c.op === "TrackerIssue")
          return oneIssue(
            issueNode({
              number: 2080,
              labels: ["area:tracker"],
              state: "CLOSED",
              stateReason: "COMPLETED",
            }),
          );
        if (c.op === "TrackerLabels") return repoLabels("area:tracker");
        return {};
      },
      {
        issue_tracker: {
          states: { in_progress: "state:in-progress" },
        },
      },
    );

    await t.transition("#2080", "done");

    expect(writes(calls)).toEqual([]);
  });
});
