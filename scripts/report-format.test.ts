import { describe, expect, test } from "bun:test";
import { capItems, capLines, LIST_LIMIT } from "./report-format.ts";

describe("list caps", () => {
  test("capItems formats only the items it keeps and names the rest", () => {
    const items = Array.from({ length: LIST_LIMIT + 5 }, (_, i) => i);
    const formatted: number[] = [];
    const lines = capItems(items, (item) => {
      formatted.push(item);
      return `- ${item}`;
    });
    expect(formatted).toHaveLength(LIST_LIMIT);
    expect(lines).toHaveLength(LIST_LIMIT + 1);
    expect(lines.at(-1)).toBe("- and 5 more");
  });

  test("capLines keeps a short list whole and caps a long one the same way", () => {
    expect(capLines(["- a", "- b"])).toEqual(["- a", "- b"]);
    const long = Array.from({ length: LIST_LIMIT + 1 }, (_, i) => `- ${i}`);
    expect(capLines(long).at(-1)).toBe("- and 1 more");
  });
});
