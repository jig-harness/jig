import { expect, test } from "bun:test";
import { failed, type Failure } from "../../../shared/outcome.ts";
import { batchReadFailure, failedToReleaseRead } from "../world-sweep-retry.ts";

function failure(code: string, reason: string, cause?: unknown): Failure {
  return failed(code, reason, cause).failure;
}

test("a failed batch names every failed target and keeps the unreleased lease", () => {
  const unreleased = failure("unreachable", "the pull read failed", {
    primary: undefined,
    release: { code: "unavailable", reason: "the store refused the release" },
  });
  const combined = batchReadFailure([
    {
      target: "pull:1",
      failure: failure("invalid", "the answer lacks a head"),
    },
    { target: "pull:2", failure: unreleased },
    { target: "pull:3", failure: failure("too-costly", "over the fact cap") },
  ]);
  expect(combined).not.toBeNull();
  expect(combined?.code).toBe("unreachable");
  expect(combined === null ? false : failedToReleaseRead(combined)).toBe(true);
  expect(combined?.reason).toContain("the pull read failed");
  expect(combined?.reason).toContain(
    "pull:1 (invalid: the answer lacks a head)",
  );
  expect(combined?.reason).toContain("pull:3 (too-costly: over the fact cap)");
});

test("a batch with one failure reports it unchanged, and an empty one nothing", () => {
  const single = failure("invalid", "the repository answer is malformed");
  expect(batchReadFailure([{ target: "repo", failure: single }])).toBe(single);
  expect(batchReadFailure([])).toBeNull();
});
