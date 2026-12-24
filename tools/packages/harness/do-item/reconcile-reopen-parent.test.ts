/**
 * A parent completed while a sub-issue is still open: the decision that moves
 * it back to `in_progress`, and the parent state the input must carry for it.
 */
import { describe, expect, it } from "bun:test";
import {
  isReconcileInputShape,
  reconcileParentStatus,
} from "../../../../packages/harness/src/skills/do-item/reconcile_parent_status.ts";
import type { ReconcileChildInput } from "../../../../packages/harness/src/shared/pickup/epic-child.ts";

const child = (
  name: string,
  { type, labels = [] }: { type: string; labels?: string[] },
): ReconcileChildInput => ({ state: { name, type }, labels });

describe("a parent closed ahead of its sub-issues", () => {
  it("reverts a completed parent while a sub-issue is still open", () => {
    const r = reconcileParentStatus({
      parentLabels: [],
      parentState: { name: "Done", type: "completed" },
      children: [child("Todo", { type: "unstarted" })],
    });
    expect(r).toMatchObject({
      verdict: "reopen_parent",
      parentState: "in_progress",
    });
    expect(r.reason).toContain("comment");
    expect(r.reason).toContain("open sub-issues");
  });

  it("reverts a completed parent even when the remaining child is a tail", () => {
    const r = reconcileParentStatus({
      parentLabels: [],
      parentState: { name: "Done", type: "completed" },
      children: [child("Todo", { type: "unstarted", labels: ["pr-followup"] })],
    });
    expect(r.verdict).toBe("reopen_parent");
  });

  it("does not revert a completed parent whose sub-issues are all finished", () => {
    const r = reconcileParentStatus({
      parentLabels: [],
      parentState: { name: "Done", type: "completed" },
      acceptance: { verdict: "ACCEPT", waived: false },
      children: [child("Done", { type: "completed" })],
    });
    expect(r.verdict).toBe("set_status");
    expect(r.parentState).toBe("done");
  });

  it("keeps an in-progress parent in progress", () => {
    const r = reconcileParentStatus({
      parentLabels: [],
      parentState: { name: "In Progress", type: "started" },
      children: [child("Todo", { type: "unstarted" })],
    });
    expect(r.verdict).toBe("keep_in_progress");
  });

  it("names the canonical state to transition to, with the tracker's name beside it", () => {
    const r = reconcileParentStatus({
      parentLabels: [],
      parentState: { name: "Done", type: "completed" },
      children: [child("Todo", { type: "unstarted" })],
    });
    expect(r.reason).toContain('back to in_progress ("In Progress")');
  });

  const shape = (parentState: unknown) =>
    isReconcileInputShape({ parentLabels: [], parentState, children: [] });

  it("accepts a readable parentState, or none", () => {
    expect(shape({ name: "Done", type: "completed" })).toBe(true);
    expect(shape(undefined)).toBe(true);
  });

  it.each([
    "Done",
    null,
    {},
    { name: 7 },
    { name: "Unknown", type: "unknown" },
  ])("refuses the unreadable parentState %j", (parentState) => {
    expect(shape(parentState)).toBe(false);
  });
});
