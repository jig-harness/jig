import { expect, test } from "bun:test";
import { admissionTokenCheck } from "../../shared/fixture-health.ts";
import { stateStorageNeeds } from "../lib/state-storage-need.ts";

test("a token gc cannot judge raises one state-storage need while it stands", () => {
  const check = admissionTokenCheck(() => [
    { path: "/locks/scratch/reader-x", why: "/locks/scratch/reader-x: unread" },
  ]);
  const first = stateStorageNeeds([check], [], "2026-01-01T00:00:00.000Z");
  expect(first).toHaveLength(1);
  expect(first[0]).toMatchObject({
    cause: "state-storage",
    repo: "host",
    target: "gc:admission-tokens",
  });
  expect(first[0]?.reason).toContain("/locks/scratch/reader-x");
  const later = stateStorageNeeds([check], first, "2026-01-02T00:00:00.000Z");
  expect(later[0]?.since).toBe("2026-01-01T00:00:00.000Z");
  expect(
    stateStorageNeeds([admissionTokenCheck(() => [])], first, "now"),
  ).toEqual([]);
});
