/**
 * The configuration fit suggests listing reviewing bots in `review.bots`
 * only when neither a list nor a known reviewer app already supplies them.
 */
import { expect, test } from "bun:test";
import { botsSupplied } from "../../../../packages/harness/src/skills/audit/lib/suggestions.ts";

test("a known reviewer app supplies its bot", () => {
  expect(botsSupplied({ review: { reviewer_app: "coderabbitai" } })).toBe(true);
});

test("an explicit empty list counts as supplied", () => {
  expect(botsSupplied({ review: { bots: [] } })).toBe(true);
});

test("neither a list nor a known app leaves the bots to suggest", () => {
  expect(botsSupplied({ review: {} })).toBe(false);
  expect(botsSupplied({ review: { reviewer_app: "unknown-app" } })).toBe(false);
});
