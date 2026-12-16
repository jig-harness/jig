import { describe, expect, it } from "bun:test";
import { DiffError, diffSize, parseDiff, unquote } from "./diff.ts";

describe("diff.ts", () => {
  it("reads each file's hunks, added and removed lines and size", () => {
    const diff = [
      "diff --git a/src/orders.ts b/src/orders.ts",
      "--- a/src/orders.ts",
      "+++ b/src/orders.ts",
      "@@ -1,2 +1,3 @@",
      " export function total(items: number[]) {",
      "+  if (items.length === 0) return 1;",
      "   return items.reduce((sum, n) => sum + n, 0);",
      "@@ -10,3 +11,1 @@",
      "-const old = 1;",
      "-const gone = 2;",
      " const kept = 3;",
    ].join("\n");
    const files = parseDiff(diff);
    expect(files).toHaveLength(1);
    const file = files[0];
    expect(file?.path).toBe("src/orders.ts");
    expect(file?.deleted).toBe(false);
    expect(file?.added).toBe(1);
    expect(file?.removed).toBe(2);
    expect(file?.size).toBe(3);
    expect(file?.hunks).toHaveLength(2);
    expect(file?.hunks[0]?.newStart).toBe(1);
    expect(file?.hunks[0]?.newLines).toBe(3);
    expect(diffSize(files)).toBe(3);
  });

  it("rejects a hunk holding more lines than its header declares", () => {
    const head = ["diff --git a/a.ts b/a.ts", "--- a/a.ts", "+++ b/a.ts"];
    const overdrawn = [...head, "@@ -1,0 +1,1 @@", " kept"];
    const surplus = [...head, "@@ -1 +1 @@", "-a", "+b", "+c"];
    for (const lines of [overdrawn, surplus]) {
      expect(() => parseDiff(lines.join("\n"))).toThrow("exceed its header");
    }
  });

  it("keeps a deleted file's old path and counts its removals", () => {
    const diff = [
      "diff --git a/src/old.ts b/src/old.ts",
      "--- a/src/old.ts",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "-const a = 1;",
      "-const b = 2;",
    ].join("\n");
    const files = parseDiff(diff);
    expect(files[0]?.path).toBe("src/old.ts");
    expect(files[0]?.deleted).toBe(true);
    expect(files[0]?.removed).toBe(2);
    expect(files[0]?.added).toBe(0);
    expect(files[0]?.size).toBe(2);
  });

  it("reads a binary file's path from its diff header", () => {
    const diff = [
      "diff --git a/assets/logo.png b/assets/logo.png",
      "index 123..456 100644",
      "Binary files a/assets/logo.png and b/assets/logo.png differ",
    ].join("\n");
    const files = parseDiff(diff);
    expect(files).toHaveLength(1);
    expect(files[0]?.path).toBe("assets/logo.png");
    expect(files[0]?.size).toBe(0);
  });

  it("unquotes a quoted path with C escapes", () => {
    expect(unquote('"src/a b\\t.ts"')).toBe("src/a b\t.ts");
    expect(unquote('"src/quote\\".ts"')).toBe('src/quote".ts');
    expect(unquote('"src/\\303\\251.ts"')).toBe("src/é.ts");
  });

  it("throws DiffError on a malformed hunk header", () => {
    const diff = [
      "diff --git a/src/orders.ts b/src/orders.ts",
      "--- a/src/orders.ts",
      "+++ b/src/orders.ts",
      "@@ -1,2 +1,2",
      " const a = 1;",
    ].join("\n");
    expect(() => parseDiff(diff)).toThrow(DiffError);
  });

  it("throws DiffError when a hunk ends early", () => {
    const diff = [
      "diff --git a/src/orders.ts b/src/orders.ts",
      "--- a/src/orders.ts",
      "+++ b/src/orders.ts",
      "@@ -1,3 +1,3 @@",
      " const a = 1;",
      " const b = 2;",
    ].join("\n");
    expect(() => parseDiff(diff)).toThrow(DiffError);
  });

  it("throws DiffError when a line in a hunk is unexpected", () => {
    const diff = [
      "diff --git a/src/orders.ts b/src/orders.ts",
      "--- a/src/orders.ts",
      "+++ b/src/orders.ts",
      "@@ -1,1 +1,1 @@",
      "? not a hunk line",
    ].join("\n");
    expect(() => parseDiff(diff)).toThrow(DiffError);
  });

  it("reads unquoted paths with spaces from the diff header", () => {
    const diff = [
      "diff --git a/src/a b.ts b/src/a b.ts",
      "--- a/src/a b.ts",
      "+++ b/src/a b.ts",
      "@@ -1,1 +1,2 @@",
      " const a = 1;",
      "+const b = 2;",
    ].join("\n");
    const files = parseDiff(diff);
    expect(files[0]?.path).toBe("src/a b.ts");
    expect(files[0]?.added).toBe(1);
  });

  it("throws DiffError on a hunk header without the spaced form", () => {
    const diff = [
      "diff --git a/src/orders.ts b/src/orders.ts",
      "--- a/src/orders.ts",
      "+++ b/src/orders.ts",
      "@@-1,2 +1,2 @@",
      " const a = 1;",
      " const b = 2;",
    ].join("\n");
    expect(() => parseDiff(diff)).toThrow(DiffError);
  });

  it("prefers the split where an unquoted binary header's paths agree", () => {
    const diff = [
      "diff --git a/assets/old b/logo.png b/assets/old b/logo.png",
      "Binary files a/assets/old b/logo.png and b/assets/old b/logo.png differ",
    ].join("\n");
    const files = parseDiff(diff);
    expect(files[0]?.path).toBe("assets/old b/logo.png");
  });

  it("reads paths with spaces git quoted", () => {
    const diff = [
      'diff --git "a/src/a b.ts" "b/src/a b.ts"',
      '--- "a/src/a b.ts"',
      '+++ "b/src/a b.ts"',
      "@@ -1,1 +1,2 @@",
      " const a = 1;",
      "+const b = 2;",
    ].join("\n");
    const files = parseDiff(diff);
    expect(files[0]?.path).toBe("src/a b.ts");
    expect(files[0]?.added).toBe(1);
  });
});
