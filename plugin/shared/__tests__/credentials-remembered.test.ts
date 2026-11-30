/** The exact secrets a process remembers: scoped to a launch, and bounded. */
import { describe, expect, it } from "bun:test";
import {
  MOST_REMEMBERED,
  openSecretScope,
  redactExact,
  rememberSecret,
} from "../credentials.ts";

const masked = (value: string) => redactExact(`[${value}]`, "<r>") === "[<r>]";

describe("a remembered secret", () => {
  it("is forgotten when the launch scope it was remembered in closes, unless it was remembered outside it first", () => {
    rememberSecret("outside-the-scope-0001");
    const release = openSecretScope("launch:one");
    rememberSecret("inside-the-scope-0001");
    rememberSecret("outside-the-scope-0001");
    expect(masked("inside-the-scope-0001")).toBe(true);
    release();
    expect(masked("inside-the-scope-0001")).toBe(false);
    expect(masked("outside-the-scope-0001")).toBe(true);
    // A value remembered after the release belongs to no closed scope.
    rememberSecret("after-the-scope-00001");
    expect(masked("after-the-scope-00001")).toBe(true);
  });

  it("is one of at most MOST_REMEMBERED: past the bound the oldest is forgotten first", () => {
    const release = openSecretScope("launch:bound");
    try {
      const values = Array.from(
        { length: MOST_REMEMBERED + 1 },
        (_, i) => `bounded-secret-${String(i).padStart(4, "0")}`,
      );
      for (const value of values) rememberSecret(value);
      expect(masked(values[0] as string)).toBe(false);
      expect(masked(values[1] as string)).toBe(true);
      expect(masked(values.at(-1) as string)).toBe(true);
      // A value passed to the mask itself is replaced whatever was forgotten.
      expect(redactExact(`[${values[0]}]`, "<r>", [values[0] as string])).toBe(
        "[<r>]",
      );
    } finally {
      release();
    }
  });
});
