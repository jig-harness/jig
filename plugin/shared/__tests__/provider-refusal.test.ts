/** A provider's refusal, read from recorded answers of the harness programs, as one of the closed classes. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  classifyProviderRefusal,
  PROVIDER_RETRY_MS,
  refusalClearsAtMs,
} from "../outbound/provider-refusal.ts";
import { parseMs } from "../time.ts";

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
    expect(refusalClearsAtMs(read as NonNullable<typeof read>, AT)).toBe(
      AT + 20_000,
    );
  });

  test("that names no reset waits the library's shortest wait", () => {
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
      expect(refusalClearsAtMs(read as NonNullable<typeof read>, AT)).toBe(
        AT + PROVIDER_RETRY_MS,
      );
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
