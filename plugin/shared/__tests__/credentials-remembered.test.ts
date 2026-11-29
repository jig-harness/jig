/** The exact secrets a process remembers: scoped to a launch. */
import { describe, expect, it } from "bun:test";
import {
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

  it("keeps every active launch secret masked until its scope closes", () => {
    const release = openSecretScope("launch:bound");
    try {
      const values = Array.from(
        { length: 257 },
        (_, i) => `bounded-secret-${String(i).padStart(4, "0")}`,
      );
      for (const value of values) rememberSecret(value);
      expect(masked(values[0] as string)).toBe(true);
      expect(masked(values[1] as string)).toBe(true);
      expect(masked(values.at(-1) as string)).toBe(true);
    } finally {
      release();
    }
    expect(masked("bounded-secret-0000")).toBe(false);
  });
});
