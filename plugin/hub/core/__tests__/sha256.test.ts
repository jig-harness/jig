import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { sha256 } from "../sha256.ts";

const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");

describe("the portable sha256", () => {
  test("matches the platform's digest for the empty string", () => {
    expect(sha256("")).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
  });

  test("matches the platform's digest at and around a block boundary", () => {
    for (const length of [55, 56, 63, 64, 65, 128]) {
      const value = "a".repeat(length);
      expect(sha256(value)).toBe(digest(value));
    }
  });

  test("matches the platform's digest for text above one byte per character", () => {
    expect(sha256("larger hub line — ünïcode ✅")).toBe(
      digest("larger hub line — ünïcode ✅"),
    );
  });
});
