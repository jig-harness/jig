import { expect, test } from "bun:test";
import { utcText, wallNow } from "../wall-time.ts";

test("a moment is written in UTC exactly as records write it", () => {
  for (const ms of [0, 1_765_900_500_007, 1_772_236_799_999, 4_102_444_800_000])
    expect(utcText(ms)).toBe(new Date(ms).toISOString());
  expect(Math.abs(wallNow() - Date.now())).toBeLessThan(5_000);
});
