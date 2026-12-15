/**
 * The refusal wording every worker procedure shares: an admission paragraph
 * and the `partial` and `native` outcome rows all say a capacity-exhausted
 * refusal is never retried and falls back the native way immediately.
 */
import { expect } from "bun:test";

/** The admission paragraph and the `partial` and `native` outcome rows. */
function refusalSections(procedure: string): {
  admission: string;
  partial: string;
  native: string;
} {
  const start = procedure.indexOf("- **`use: false`**:");
  const admission =
    start < 0 ? "" : (procedure.slice(start).split(/\n\n|\n## /)[0] ?? "");
  const row = (name: string): string =>
    procedure.split("\n").find((line) => line.startsWith(`| \`${name}\` |`)) ??
    "";
  return { admission, partial: row("partial"), native: row("native") };
}

export function expectCapacityExhaustedRefusal(procedure: string): void {
  const { admission, partial, native } = refusalSections(procedure);

  expect(admission).toContain("capacity-exhausted");
  expect(admission.toLowerCase()).toContain("never retry");
  expect(admission).toContain("`retry` is always `false`");
  expect(admission).toContain("native way");

  expect(partial).toContain("never retry");
  expect(partial).toContain("refused brief is not retried");
  expect(partial).toContain("native way");

  expect(native).toContain("capacity-exhausted");
  expect(native.toLowerCase()).toContain("never retry");
  expect(native).toContain("`retry` is always `false`");
  expect(native).toContain("native way");
}
