/**
 * Starts read back from the log at their launch times: the first launch of
 * an item is a new pickup and a later one a relaunch; a re-drive for a
 * conflict is a conflict repair and any other drive a drive; follow-ups,
 * the steward and a delegated merge's intent are each their own kind.
 */
import { describe, expect, it } from "bun:test";
import { decisions, isNewPickup } from "./decisions.ts";
import { ended, event, HOUR, rowsOf, T0 } from "./test-rows.ts";

describe("decisions", () => {
  it("sorts every start into the one kind a start limit may judge and the kinds it must not", () => {
    const rows = rowsOf(
      ended({
        launch: T0 + 2 * HOUR,
        minutes: 60,
        stage: "pickup",
        target: "#1",
      }),
      ended({
        launch: T0,
        minutes: 30,
        stage: "pickup",
        target: "#1",
        class: "died",
      }),
      ended({ launch: T0 + HOUR, minutes: 30, stage: "pickup", target: "#2" }),
      ended({
        launch: T0 + 3 * HOUR,
        minutes: 30,
        stage: "rearm",
        target: "PR #5",
      }),
      ended({
        launch: T0 + 4 * HOUR,
        minutes: 30,
        stage: "takeover",
        target: "PR #6",
        reason:
          "exit 0 (converged); re-drive of a drive that stopped on a conflict: stopped on a conflict with its base, and still conflicting",
      }),
      ended({
        launch: T0 + 5 * HOUR,
        minutes: 10,
        stage: "followup",
        target: "PR #5",
      }),
      ended({
        launch: T0 + 6 * HOUR,
        minutes: 10,
        stage: "steward",
        target: "the steward",
      }),
      event({
        at: T0 + 7 * HOUR,
        event: "delegated merge intent",
        stage: "merge",
        target: "PR #5",
      }),
      event({
        at: T0 + 8 * HOUR,
        event: "need-opened",
        stage: "line",
        target: "#9",
      }),
    );
    const found = decisions(rows);
    expect(found.map((d) => [(d.ms - T0) / HOUR, d.kind, d.target])).toEqual([
      [0, "new pickup", "#1"],
      [1, "new pickup", "#2"],
      [2, "relaunch", "#1"],
      [3, "drive", "PR #5"],
      [4, "conflict repair", "PR #6"],
      [5, "follow-up", "PR #5"],
      [6, "steward", "the steward"],
      [7, "merge", "PR #5"],
    ]);
    expect(found.filter(isNewPickup).map((d) => d.target)).toEqual([
      "#1",
      "#2",
    ]);
  });
});
