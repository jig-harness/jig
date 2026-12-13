import { describe, expect, test } from "bun:test";
import { conflictHead, redroveAtHead } from "../lib/conflict-head.ts";

describe("conflict re-drives counted at a head", () => {
  test("a stop keyed on a pair or on a park names its head while it conflicts", () => {
    const pair = {
      cause: "c",
      change: "head h1, base b1",
      conflictStop: true as const,
    };
    const park = {
      cause: "c",
      change: "head h1, parked on a conflict",
      conflictStop: true as const,
    };
    expect(conflictHead(pair, "CONFLICTING")).toBe("h1");
    expect(conflictHead(park, "CONFLICTING")).toBe("h1");
    expect(conflictHead(pair, "MERGEABLE")).toBeNull();
  });

  test("a pair-keyed and a park-keyed re-drive both count at their head, in both directions", () => {
    expect(redroveAtHead(["head h1, base b1"], true, "h1")).toBe(true);
    expect(redroveAtHead(["head h1, parked on a conflict"], true, "h1")).toBe(
      true,
    );
    expect(redroveAtHead(["head h1, base b1"], true, "h2")).toBe(false);
    expect(redroveAtHead(["head h1, base b1"], false, "h1")).toBe(false);
  });
});
