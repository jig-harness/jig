/**
 * The OpenCode Go usage transport (`outbound/opencode-go-usage.ts`): one
 * governed read of an account's usage windows, its answer parsed defensively,
 * each failure one of the closed classes, one ledger row for each request
 * that left, and the account's key never in a reason, a row or a hold.
 */
import { describe, expect, it } from "bun:test";
import { budgetGovernor, memoryBudgetStore } from "../outbound/budget.ts";
import { type CallRecord, withLedgerWriter } from "../outbound/ledger.ts";
import {
  cappedUntil,
  farReset,
  LONGEST_RESET_MS,
  parseUsage,
  readUsage,
  usageUrl,
  type UsageWindows,
} from "../../../packages/harness/src/shared/outbound/opencode-go-usage.ts";
import { isoFromMs, parseMs } from "../time.ts";

const KEY = "sk-go-0123456789abcdef-secret";
const IDENTITY = "provider:opencode-go:0123456789ab";
const BASE = "https://opencode.ai/zen/go/v1";
const NOW = parseMs("2026-12-03T12:00:00Z");
const HOUR = 3_600_000;

function windowsBody(
  over: Partial<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    usage: {
      rolling: {
        status: "ok",
        percent: 12,
        resetsAt: "2026-12-03T15:00:00Z",
      },
      weekly: { status: "ok", percent: 30, resetsAt: "2026-12-07T00:00:00Z" },
      monthly: {
        status: "ok",
        percent: 40,
        resetsAt: "2027-01-01T00:00:00Z",
      },
      ...over,
    },
  };
}

interface Seen {
  url: string;
  method: string;
  authorization: string | null;
}

function answering(
  answer: () => Response | Promise<Response>,
  seen: Seen[] = [],
): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    seen.push({
      url: String(input),
      method: init?.method ?? "GET",
      authorization: headers.get("authorization"),
    });
    return answer();
  }) as typeof fetch;
}

async function read(
  fetchImpl: typeof fetch,
  governor = budgetGovernor(memoryBudgetStore()),
) {
  const rows: CallRecord[] = [];
  const outcome = await withLedgerWriter(
    (row) => rows.push(row),
    () =>
      readUsage({
        baseUrl: BASE,
        identity: IDENTITY,
        credential: KEY,
        timeoutMs: 2000,
        fetchImpl,
        governor,
      }),
  );
  expect(JSON.stringify(outcome)).not.toContain(KEY);
  expect(JSON.stringify(rows)).not.toContain(KEY);
  return { outcome, rows };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("the usage address", () => {
  it("is the base URL's origin and the path OpenCode's own client reads", () => {
    expect(usageUrl(BASE)).toBe("https://opencode.ai/zen/go/v1/usage");
    expect(usageUrl("https://opencode.ai/")).toBe(
      "https://opencode.ai/zen/go/v1/usage",
    );
  });
});

describe("a usage read", () => {
  it("of an answer with every window ok sends one GET with the key as a bearer token and records one request", async () => {
    const seen: Seen[] = [];
    const { outcome, rows } = await read(
      answering(() => json(windowsBody()), seen),
    );
    expect(outcome).toEqual({
      ok: true,
      value: {
        rolling: {
          status: "ok",
          percent: 12,
          resetsAt: "2026-12-03T15:00:00.000Z",
        },
        weekly: {
          status: "ok",
          percent: 30,
          resetsAt: "2026-12-07T00:00:00.000Z",
        },
        monthly: {
          status: "ok",
          percent: 40,
          resetsAt: "2027-01-01T00:00:00.000Z",
        },
      },
    });
    expect(seen).toEqual([
      {
        url: "https://opencode.ai/zen/go/v1/usage",
        method: "GET",
        authorization: `Bearer ${KEY}`,
      },
    ]);
    expect(rows).toEqual([
      expect.objectContaining({
        system: "model-provider:opencode-go",
        operation: "UsageRead",
        credential: expect.stringMatching(
          /^model-provider:opencode-go:[0-9a-f]{16}$/,
        ),
        requests: 1,
        cost: 1,
        unit: "requests",
        failure: null,
      }),
    ]);
  });

  for (const [status, type] of [
    [401, "AuthError"],
    [403, "AuthError"],
    [403, null],
    [402, "EntitlementError"],
    [400, "EntitlementError"],
  ] as const)
    it(`answered HTTP ${status}${type === null ? "" : ` with ${type}`} is unauthorized, naming no key`, async () => {
      const { outcome, rows } = await read(
        answering(() =>
          json(
            type === null
              ? { message: `no Go usage for ${KEY}` }
              : {
                  type: "error",
                  error: { type, message: `refused ${KEY}` },
                },
            status,
          ),
        ),
      );
      if (outcome.ok) throw new Error("expected a refusal");
      expect(outcome.failure.code).toBe("unauthorized");
      expect(outcome.failure.reason).toContain(`HTTP ${status}`);
      if (type !== null) expect(outcome.failure.reason).toContain(type);
      expect(rows.map((r) => r.failure)).toEqual(["unauthorized"]);
    });

  it("that cannot connect is unreachable, and the platform's message (which may hold the key) is not kept", async () => {
    const { outcome, rows } = await read((async () => {
      throw new TypeError(`fetch failed for Bearer ${KEY}`);
    }) as unknown as typeof fetch);
    expect(outcome).toMatchObject({
      ok: false,
      failure: { code: "unreachable" },
    });
    expect(rows.map((r) => r.failure)).toEqual(["unreachable"]);
  });

  it("answered HTTP 500 is a server fault", async () => {
    const { outcome } = await read(answering(() => json({}, 500)));
    expect(outcome).toMatchObject({
      ok: false,
      failure: { code: "server-fault" },
    });
  });

  it("answered HTTP 429 by the usage address itself is rate-limited and holds the address, not the account's windows", async () => {
    let hits = 0;
    const governor = budgetGovernor(memoryBudgetStore());
    const fetchImpl = answering(() => {
      hits++;
      return new Response("", {
        status: 429,
        headers: { "retry-after": "60" },
      });
    });
    const first = await read(fetchImpl, governor);
    expect(first.outcome).toMatchObject({
      ok: false,
      failure: { code: "rate-limited" },
    });
    const second = await read(fetchImpl, governor);
    expect(hits).toBe(1);
    expect(second.outcome).toMatchObject({
      ok: false,
      failure: { code: "rate-limited" },
    });
    expect(second.rows).toEqual([
      expect.objectContaining({ requests: 0, failure: "rate-limited" }),
    ]);
  });

  for (const [name, answer] of [
    ["a body that is not JSON", () => new Response("<html>", { status: 200 })],
    ["a body with no usage", () => json({ windows: [] })],
    [
      "a window missing",
      () =>
        json({
          usage: {
            rolling: { status: "ok", percent: 1, resetsAt: "2026-12-03" },
          },
        }),
    ],
    [
      "a percent that is not a number",
      () =>
        json(
          windowsBody({
            weekly: { status: "ok", percent: "30", resetsAt: "2026-12-07" },
          }),
        ),
    ],
    [
      "a reset that is not a time",
      () =>
        json(
          windowsBody({
            monthly: { status: "ok", percent: 3, resetsAt: "next month" },
          }),
        ),
    ],
  ] as const)
    it(`of ${name} is invalid`, async () => {
      const { outcome } = await read(answering(answer));
      expect(outcome).toMatchObject({
        ok: false,
        failure: { code: "invalid" },
      });
    });
});

describe("a usage answer's body", () => {
  it("that is not JSON is invalid, and says so", async () => {
    const { outcome } = await read(
      answering(() => new Response("<html>", { status: 200 })),
    );
    if (outcome.ok) throw new Error("expected a failure");
    expect(outcome.failure.code).toBe("invalid");
    expect(outcome.failure.reason).toContain("not JSON");
  });

  it("over 64 KiB is invalid, read no further", async () => {
    const { outcome } = await read(
      answering(() => new Response("x".repeat(65 * 1024), { status: 200 })),
    );
    if (outcome.ok) throw new Error("expected a failure");
    expect(outcome.failure.code).toBe("invalid");
    expect(outcome.failure.reason).toContain("over 64 KiB");
  });

  for (const [name, error, says] of [
    ["the connection breaks", new TypeError("socket closed"), "cut off"],
    [
      "the deadline fires",
      new DOMException("timed out", "TimeoutError"),
      "within the deadline",
    ],
  ] as const)
    it(`cut off while it arrives (${name}) is unreachable, not a form that does not read`, async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"usage": {'));
          controller.error(error);
        },
      });
      const { outcome } = await read(
        answering(() => new Response(body, { status: 200 })),
      );
      if (outcome.ok) throw new Error("expected a failure");
      expect(outcome.failure.code).toBe("unreachable");
      expect(outcome.failure.reason).toContain(says);
    });
});

describe("a reset too far ahead to believe", () => {
  it("is any window's reset more than LONGEST_RESET_MS after the read", () => {
    const at = (ms: number) => ({
      status: "ok",
      percent: 1,
      resetsAt: isoFromMs(NOW + ms),
    });
    expect(
      farReset(
        { rolling: at(HOUR), weekly: at(HOUR), monthly: at(LONGEST_RESET_MS) },
        NOW,
      ),
    ).toBeNull();
    expect(
      farReset(
        {
          rolling: at(HOUR),
          weekly: at(HOUR),
          monthly: at(LONGEST_RESET_MS + 1),
        },
        NOW,
      ),
    ).toBe("monthly");
  });
});

describe("parsing usage", () => {
  it("refuses a status outside the endpoint's vocabulary and a percent that is not finite", () => {
    expect(
      parseUsage(
        windowsBody({ rolling: { status: 1, percent: 1, resetsAt: "2026" } }),
      ).ok,
    ).toBe(false);
    expect(
      parseUsage(
        windowsBody({
          rolling: {
            status: "credential-leak",
            percent: 1,
            resetsAt: "2026-12-03",
          },
        }),
      ).ok,
    ).toBe(false);
    expect(
      parseUsage({
        usage: {
          ...(windowsBody().usage as object),
          rolling: { status: "ok", percent: null, resetsAt: "2026-12-03" },
        },
      }).ok,
    ).toBe(false);
  });
});

describe("the reset a capped window holds the account until", () => {
  function windows(
    over: Partial<
      Record<keyof UsageWindows, { status?: string; percent?: number }>
    >,
  ): UsageWindows {
    const base = (hours: number, name: keyof UsageWindows) => ({
      status: over[name]?.status ?? "ok",
      percent: over[name]?.percent ?? 10,
      resetsAt: isoFromMs(NOW + hours * 3_600_000),
    });
    return {
      rolling: base(3, "rolling"),
      weekly: base(50, "weekly"),
      monthly: base(400, "monthly"),
    };
  }

  it("is none when every window is ok and under 100%", () => {
    expect(cappedUntil(windows({}), NOW)).toBeNull();
    expect(
      cappedUntil(windows({ rolling: { percent: 99.9 } }), NOW),
    ).toBeNull();
  });

  it("is the rolling window's reset when it is rate-limited, or at 100%", () => {
    for (const over of [
      { status: "rate-limited" },
      { percent: 100 },
      { percent: 130 },
    ])
      expect(cappedUntil(windows({ rolling: over }), NOW)).toEqual({
        resetAtMs: NOW + 3 * 3_600_000,
        windows: ["rolling"],
      });
  });

  it("is the weekly or the monthly window's reset when that one is capped", () => {
    expect(
      cappedUntil(windows({ weekly: { status: "rate-limited" } }), NOW),
    ).toEqual({ resetAtMs: NOW + 50 * 3_600_000, windows: ["weekly"] });
    expect(
      cappedUntil(windows({ monthly: { status: "rate-limited" } }), NOW),
    ).toEqual({ resetAtMs: NOW + 400 * 3_600_000, windows: ["monthly"] });
  });

  it("is the latest reset when several are capped, since each must reset", () => {
    expect(
      cappedUntil(
        windows({ rolling: { percent: 100 }, weekly: { percent: 100 } }),
        NOW,
      ),
    ).toEqual({
      resetAtMs: NOW + 50 * 3_600_000,
      windows: ["rolling", "weekly"],
    });
  });

  it("leaves out a capped window whose reset has passed", () => {
    expect(
      cappedUntil(
        windows({ rolling: { status: "rate-limited" } }),
        NOW + 4 * 3_600_000,
      ),
    ).toBeNull();
  });
});
