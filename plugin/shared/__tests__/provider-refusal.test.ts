/** A provider's refusal, read from recorded answers of the harness programs, as one of the closed classes. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { classifyProviderRefusal } from "../outbound/provider-refusal.ts";
import { isoFromMs, parseMs } from "../time.ts";

const AT = parseMs("2026-11-29T09:12:44.000Z");

function answer(name: string): string {
  return readFileSync(
    join(import.meta.dir, "fixtures", "provider-answers", name),
    "utf8",
  );
}

describe("a provider's 429", () => {
  test("is rate-limited, with the reset its answer names", () => {
    const read = classifyProviderRefusal(
      answer("claude-code-429-try-again.txt"),
      AT,
    );
    expect(read).toEqual({
      class: "rate-limited",
      status: 429,
      resetAtMs: AT + 20_000,
      evidence: "the provider answered 429 (rate-limited), try again in 20s",
    });
  });

  test("that names no reset carries none, for the caller to choose the wait", () => {
    for (const name of [
      "claude-code-429-no-reset.txt",
      "codex-429-retry-limit.txt",
    ]) {
      const read = classifyProviderRefusal(answer(name), AT);
      expect(read).toMatchObject({
        class: "rate-limited",
        status: 429,
        resetAtMs: null,
      });
    }
  });

  test("reads a reset stated as an instant", () => {
    const read = classifyProviderRefusal(
      answer("flat-rate-429-reset-at.txt"),
      AT,
    );
    expect(read).toMatchObject({
      class: "rate-limited",
      resetAtMs: parseMs("2026-11-29T14:00:00Z"),
    });
  });

  test("that says the quota is spent is too-costly", () => {
    expect(
      classifyProviderRefusal(answer("codex-429-insufficient-quota.txt"), AT),
    ).toMatchObject({ class: "too-costly", status: 429, resetAtMs: null });
  });
});

test("a 402 is too-costly, whichever program reports it", () => {
  expect(classifyProviderRefusal("API Error: 402 {}", AT)).toMatchObject({
    class: "too-costly",
    status: 402,
  });
  for (const name of ["claude-code-402.txt", "codex-402.txt"])
    expect(classifyProviderRefusal(answer(name), AT)).toMatchObject({
      class: "too-costly",
      status: 402,
      resetAtMs: null,
    });
});

test("a 401 is unauthorized, whichever program reports it", () => {
  for (const name of ["claude-code-401.txt", "codex-401.txt"])
    expect(classifyProviderRefusal(answer(name), AT)).toMatchObject({
      class: "unauthorized",
      status: 401,
    });
});

test("an ordinary pass failure is no refusal", () => {
  expect(classifyProviderRefusal(answer("no-refusal.txt"), AT)).toBeNull();
  expect(classifyProviderRefusal("", AT)).toBeNull();
});

test("a structured record's status outranks the text, and the evidence keeps no free text", () => {
  const read = classifyProviderRefusal("Insufficient credits.", AT, 402);
  expect(read).toMatchObject({ class: "too-costly", status: 402 });
  expect(read?.evidence).not.toContain("Insufficient");
});

test("a named reset days out is kept, and one past 8 days held to that bound", () => {
  const days = (n: number) => n * 24 * 3_600_000;
  const fourDays = classifyProviderRefusal(
    `API Error: 429 {"error":{"message":"Weekly limit reached; resets at ${isoFromMs(AT + days(4))}"}}`,
    AT,
  );
  expect(fourDays).toMatchObject({
    class: "rate-limited",
    resetAtMs: AT + days(4),
  });
  const far = classifyProviderRefusal(
    "API Error: 429 retry-after: 2000000",
    AT,
  );
  expect(far?.resetAtMs).toBe(AT + days(8));
});

test("only the harness's own error forms are read: another tool's 401 is no refusal", () => {
  for (const line of [
    "gh api returned HTTP 401: Bad credentials",
    "error: status code 402 from the package registry",
    "the test expected 429 Too Many Requests and got it",
    "  note: API Error: 429 is how the program reports a limit",
  ])
    expect(classifyProviderRefusal(line, AT)).toBeNull();
  expect(
    classifyProviderRefusal("some output\nAPI Error: 429 {}\nmore", AT),
  ).toMatchObject({ class: "rate-limited" });
});
