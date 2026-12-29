import { expect, test } from "bun:test";
import { memoryScratchRoot } from "./memory-scratch.ts";

test("memory too small for the tests' files is not offered as scratch", () => {
  const root = memoryScratchRoot(0);
  expect(root === undefined || root === "/dev/shm").toBe(true);
  expect(memoryScratchRoot(Number.MAX_SAFE_INTEGER)).toBeUndefined();
});
