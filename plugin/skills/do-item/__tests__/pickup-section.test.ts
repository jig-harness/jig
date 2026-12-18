import { expect, test } from "bun:test";
import { dispatchSection } from "../../../dispatch/lib/section.ts";
import { startSection } from "../scripts/lib/tracker/pickup-section.ts";

const tracker = { states: {} } as Parameters<typeof startSection>[1];

test("a misspelt dispatch key is refused, as the dispatcher refuses it", () => {
  const values = { dispatch: { stutes: ["backlog"] } };
  const start = startSection(values, tracker);
  expect(start.ok).toBe(false);
  if (!start.ok)
    expect(start.failure.reason).toContain("unknown key(s): stutes");
  expect(dispatchSection(values).ok).toBe(false);
});

test("the identity and states of a valid section are read", () => {
  const start = startSection(
    { dispatch: { identity: " bot ", states: ["backlog"], person: "x" } },
    tracker,
  );
  expect(start.ok && start.value).toEqual({
    identity: "bot",
    states: ["backlog"],
  });
});
