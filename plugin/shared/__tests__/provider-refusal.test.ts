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

test("a known harness accepts only its own refusal format", () => {
  const cases = [
    { harness: "claude", file: "claude-code-402.txt" },
    { harness: "codex", file: "codex-429-insufficient-quota.txt" },
    { harness: "opencode", file: "opencode-200-spent-credit.txt" },
  ];
  for (const { harness } of cases) {
    for (const testCase of cases) {
      const refusal = classifyProviderRefusal(
        answer(testCase.file),
        AT,
        null,
        harness,
      );
      expect(refusal?.class ?? null).toBe(
        testCase.harness === harness ? "too-costly" : null,
      );
    }
  }
});

describe("OpenCode 2.x error events", () => {
  test.each([429, 200, undefined])(
    "reads a Go allowance refusal with status %s",
    (status) => {
      const event = (detail: Record<string, unknown> = {}) =>
        JSON.stringify({
          type: "error",
          error: {
            type: "provider.go-limit",
            status,
            message: "Request refused.",
            ...detail,
          },
        });
      for (const [detail, resetAtMs] of [
        [{}, null],
        [{ retryAfterMs: 45_000 }, AT + 45_000],
        [{ response: { headers: { "retry-after": "120" } } }, AT + 120_000],
        [
          { message: "Resets at 2026-11-29T10:00:00Z" },
          parseMs("2026-11-29T10:00:00Z"),
        ],
      ] as const) {
        expect(classifyProviderRefusal(event(detail), AT)).toMatchObject({
          class: "rate-limited",
          status: 429,
          resetAtMs,
        });
      }
    },
  );

  test("classify v2.4.4 flat provider.auth, provider.quota and provider.rate-limit JSONL events", () => {
    expect(
      classifyProviderRefusal(
        '{"type":"error","timestamp":1796306749772,"sessionID":"ses_dc3c6382affePD0n8RQSPNZgwA","error":{"type":"provider.auth","message":"Invalid API key","status":401,"response":{"body":"{\\"error\\":{\\"message\\":\\"Invalid API key\\"}}"}}}',
        AT,
      ),
    ).toEqual({
      class: "unauthorized",
      status: 401,
      resetAtMs: null,
      evidence: "the provider answered 401 (unauthorized)",
    });

    expect(
      classifyProviderRefusal(
        '{"type":"error","timestamp":1796306750514,"sessionID":"ses_dc3c63541ffe7ZSRbIWylWAbfA","error":{"type":"provider.quota","message":"Insufficient credits","status":402,"response":{"body":"{\\"error\\":{\\"message\\":\\"Insufficient credits\\"}}"}}}',
        AT,
      ),
    ).toEqual({
      class: "too-costly",
      status: 402,
      resetAtMs: null,
      evidence: "the provider answered 402 (too-costly)",
    });

    expect(
      classifyProviderRefusal(
        '{"type":"error","timestamp":1796306807601,"sessionID":"ses_dc3c55771ffeScm12Op7cvbGQC","error":{"type":"provider.quota","message":"You exceeded your current quota","status":429,"response":{"body":"{\\"error\\":{\\"code\\":\\"insufficient_quota\\",\\"message\\":\\"You exceeded your current quota\\"}}"}}}',
        AT,
      ),
    ).toEqual({
      class: "too-costly",
      status: 429,
      resetAtMs: null,
      evidence: "the provider answered 429 (too-costly)",
    });

    expect(
      classifyProviderRefusal(
        '{"type":"error","timestamp":1796306804700,"sessionID":"ses_dc3c576e9ffeedcx0UYQP22u1n","error":{"type":"provider.rate-limit","message":"Rate limit exceeded, try again in 20s","status":429,"response":{"body":"{\\"error\\":{\\"message\\":\\"Rate limit exceeded, try again in 20s\\"}}"},"retryAfterMs":0}}',
        AT,
      ),
    ).toEqual({
      class: "rate-limited",
      status: 429,
      resetAtMs: AT + 20_000,
      evidence: "the provider answered 429 (rate-limited), try again in 20s",
    });

    expect(
      classifyProviderRefusal(
        '{"type":"error","timestamp":1796306804700,"sessionID":"ses_dc3c576e9ffeedcx0UYQP22u1n","error":{"type":"provider.rate-limit","message":"Rate limit exceeded","status":429,"retryAfterMs":45000}}',
        AT,
      ),
    ).toEqual({
      class: "rate-limited",
      status: 429,
      resetAtMs: AT + 45_000,
      evidence: "the provider answered 429 (rate-limited), retry after 45s",
    });
  });

  test("reads spent credit when a provider event carries HTTP 200", () => {
    const event = (
      type: string,
      body?: string,
      message = "Insufficient energy for request.",
    ) =>
      JSON.stringify({
        type: "error",
        error: {
          type,
          status: 200,
          message,
          response: { body },
        },
      });
    const quota = JSON.stringify({ error: { code: "insufficient_quota" } });
    const billing = JSON.stringify({ error: { type: "billing_error" } });

    for (const line of [
      event("provider.quota", quota),
      event("provider.quota"),
      event("provider.unknown", quota),
      event("provider.unknown", billing),
    ]) {
      expect(classifyProviderRefusal(line, AT)).toMatchObject({
        class: "too-costly",
        resetAtMs: null,
      });
    }
    expect(classifyProviderRefusal(event("provider.unknown"), AT)).toBeNull();
    expect(classifyProviderRefusal(event("unknown", billing), AT)).toBeNull();
    for (const error of [
      { code: "other" },
      { code: "other", type: "billing_error" },
      { code: "insufficient_quota", type: "other" },
    ]) {
      expect(
        classifyProviderRefusal(
          event(
            "provider.unknown",
            JSON.stringify({ error }),
            "Insufficient credits",
          ),
          AT,
        ),
      ).toBeNull();
    }
    expect(
      classifyProviderRefusal(
        JSON.stringify({
          type: "error",
          error: {
            type: "provider.quota",
            status: 500,
            message: "Insufficient credits",
          },
        }),
        AT,
      ),
    ).toBeNull();
  });

  test("requires consistent billing fields before inferring 402 from provider.quota", () => {
    const line = JSON.stringify({
      type: "error",
      error: {
        type: "provider.quota",
        status: 200,
        response: {
          body: JSON.stringify({
            error: { code: "other", type: "billing_error" },
          }),
        },
      },
    });
    expect(classifyProviderRefusal(line, AT)).toBeNull();
  });

  test("keeps the explicit rate limit when its billing fields conflict", () => {
    const line = JSON.stringify({
      type: "error",
      error: {
        type: "provider.rate-limit",
        status: 429,
        message: "Insufficient credits",
        response: {
          body: JSON.stringify({
            error: { code: "other", type: "billing_error" },
          }),
        },
        retryAfterMs: 20_000,
      },
    });
    expect(classifyProviderRefusal(line, AT)).toMatchObject({
      class: "rate-limited",
      resetAtMs: AT + 20_000,
    });
  });

  test("treat provider.no-route and provider.internal 500 as non-refusal failures", () => {
    expect(
      classifyProviderRefusal(
        '{"type":"error","timestamp":1796306815983,"sessionID":"ses_dc3c536ceffej896VeDDeELtF8","error":{"type":"provider.no-route","message":"Model unavailable: anthropic/claude-sonnet-4-5"}}',
        AT,
      ),
    ).toBeNull();
    expect(
      classifyProviderRefusal(
        '{"type":"error","timestamp":1796306808654,"sessionID":"ses_dc3c5521affe5qAW9k529KdQ9T","error":{"type":"provider.internal","message":"Internal error","status":500,"response":{"body":"{\\"error\\":{\\"message\\":\\"Internal error\\"}}"}}}',
        AT,
      ),
    ).toBeNull();
  });
});

test("standard compatible gateway responses use the closed refusal classes", () => {
  expect(
    classifyProviderRefusal(
      'API Error: 401 {"error":{"message":"Invalid API key"}}',
      AT,
    ),
  ).toMatchObject({
    class: "unauthorized",
    status: 401,
  });
  expect(
    classifyProviderRefusal(
      'API Error: 402 {"error":{"message":"Insufficient credits"}}',
      AT,
    ),
  ).toMatchObject({
    class: "too-costly",
    status: 402,
  });
  expect(
    classifyProviderRefusal(
      'API Error: 429 {"error":{"message":"All slots busy"}}\nRetry-After: 15',
      AT,
    ),
  ).toMatchObject({
    class: "rate-limited",
    status: 429,
    resetAtMs: AT + 15_000,
  });
});
