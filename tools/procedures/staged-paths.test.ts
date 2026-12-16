/** The paths a check's files may and may not be staged at. */
import { describe, expect, test } from "bun:test";
import type { StagedFile } from "./contract.ts";
import { pathProblem } from "./staged-paths.ts";

const file = (path: string): StagedFile => ({
  path,
  bytes: new Uint8Array(0),
  sha256: "",
});

describe("staged paths", () => {
  test.each([
    "check.ts",
    "lib/deep/er/check.ts",
    "evidence/changed paths.json",
    ".hidden",
    "..dots",
    "данные.json",
  ])("%p stays inside its directory", (path) => {
    expect(pathProblem([file(path)])).toBeNull();
  });

  test.each([
    "",
    "/etc/passwd",
    "..",
    "../outside",
    "lib/../../outside",
    "lib/../check.ts",
    "./check.ts",
    "lib/./check.ts",
    "lib//check.ts",
    "lib/",
    ".",
    "back\\slash",
    "new\nline",
    "nul\0byte",
    "x".repeat(256),
  ])("%p is refused", (path) => {
    expect(pathProblem([file(path)])).not.toBeNull();
  });

  test("a name given twice, or both a file and a directory, is refused", () => {
    expect(pathProblem([file("a"), file("a")])).toContain("twice");
    expect(pathProblem([file("a"), file("a/b")])).not.toBeNull();
    expect(pathProblem([file("a/b"), file("a")])).not.toBeNull();
    expect(pathProblem([file("a/b"), file("a/c"), file("ab")])).toBeNull();
  });
});
