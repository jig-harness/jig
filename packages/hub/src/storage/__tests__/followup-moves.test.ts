// Scope: the states that the follow-up of a merge may move its issue to.
import { expect, test } from "bun:test";
import { mayMoveTo, mayPark } from "../followup.ts";

test("a generic GitHub state transition can only close the issue", () => {
  expect(mayMoveTo("github.com", "closed")).toBe(true);
  for (const state of ["", "open", "reopened", "state:ops-pending", "hold"])
    expect(mayMoveTo("github.com", state)).toBe(false);
});

test("a Linear issue moves to any state its team names", () => {
  expect(mayMoveTo("org", "Ops Pending")).toBe(true);
  expect(mayMoveTo("org", "Open")).toBe(true);
  expect(mayMoveTo("org", "")).toBe(false);
});

test("parking on GitHub can change only the workflow labels the Hub read", () => {
  const policy = {
    targetState: "state:ops-pending",
    removeLabels: ["state:review", "state:started"],
  };
  expect(mayPark("github.com", policy, policy)).toBe(true);
  for (const candidate of [
    { ...policy, targetState: "blocked" },
    { ...policy, removeLabels: ["state:review"] },
    { ...policy, removeLabels: ["state:review", "hold"] },
    { ...policy, removeLabels: ["state:review", "state:review"] },
  ])
    expect(mayPark("github.com", candidate, policy)).toBe(false);
  expect(mayPark("github.com", policy, undefined)).toBe(false);
  expect(mayPark("organization", policy, undefined)).toBe(false);
  expect(
    mayPark("organization", { ...policy, removeLabels: [] }, undefined),
  ).toBe(true);
});
