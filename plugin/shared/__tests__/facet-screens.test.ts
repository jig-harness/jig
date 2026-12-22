import { expect, test } from "bun:test";
import { withScreenCoverage } from "../../../packages/harness/src/shared/facet-screens.ts";

test("screen reads share the caller's signal and never start after cancellation", async () => {
  const controller = new AbortController();
  const reads: unknown[] = [];
  const tracker = {
    unavailableFacets: async (...args: unknown[]) => {
      reads.push(args);
      return ["size" as const];
    },
  };
  const issue = {
    nativeType: "Task",
    identifier: "item",
    priority: 3,
    size: null,
    type: "bug",
    isEpic: false,
  };
  const result = await withScreenCoverage(tracker, issue, controller.signal);
  expect(result).toEqual({ ...issue, unavailableFacets: ["size"] });
  controller.abort();
  await expect(
    withScreenCoverage(tracker, issue, controller.signal),
  ).rejects.toThrow();
  expect(reads).toEqual([
    ["Task", ["size"], "item", controller.signal, { editOnly: true }],
  ]);
});
