// Scope: the states that the follow-up of a merge may move its issue to.
import { expect, test } from "bun:test";
import { mayMoveTo } from "../followup.ts";

test("a GitHub issue closes or waits under a label, and is never reopened", () => {
  for (const state of ["closed", "state:ops-pending"])
    expect(mayMoveTo("github.com", state)).toBe(true);
  for (const state of ["", "open", "reopened"])
    expect(mayMoveTo("github.com", state)).toBe(false);
});

test("a Linear issue moves to any state its team names", () => {
  expect(mayMoveTo("org", "Ops Pending")).toBe(true);
  expect(mayMoveTo("org", "Open")).toBe(true);
  expect(mayMoveTo("org", "")).toBe(false);
});
