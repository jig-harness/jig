import { describe, expect, test } from "bun:test";
import { chooseBackoff } from "../backoff.ts";

const policy = { baseMs: 1_000, capMs: 8_000 };

function choose(overrides: Partial<Parameters<typeof chooseBackoff>[0]> = {}) {
  return chooseBackoff({
    policy,
    failures: 1,
    sample: 0,
    nowMs: 10_000,
    floors: [],
    ...overrides,
  });
}

describe("backoff", () => {
  test("picks a whole millisecond in the upper half of the interval", () => {
    const low = choose({ sample: 0 });
    const high = choose({ sample: 0.999999 });
    expect(low.ok && low.value.delayMs).toBe(500);
    expect(high.ok && high.value.delayMs).toBe(1_000);
    expect(low.ok && low.value.dueAtMs).toBe(10_500);
  });

  test("doubles the base per consecutive failure and saturates at the cap", () => {
    const delays = [1, 2, 3, 4, 5, 50, Number.MAX_SAFE_INTEGER].map(
      (failures) => {
        const result = choose({ failures, sample: 0.999999 });
        return result.ok ? result.value.delayMs : -1;
      },
    );
    expect(delays).toEqual([1_000, 2_000, 4_000, 8_000, 8_000, 8_000, 8_000]);
  });

  test("takes the later of the delay and every trusted floor", () => {
    const result = choose({
      floors: [
        { atMs: 12_000, trusted: true },
        { atMs: 11_000, trusted: true },
      ],
    });
    expect(result.ok && result.value.dueAtMs).toBe(12_000);
    const early = choose({ floors: [{ atMs: 1, trusted: true }] });
    expect(early.ok && early.value.dueAtMs).toBe(10_500);
  });

  test("an unverified floor asks for an operator", () => {
    const result = choose({ floors: [{ atMs: 12_000, trusted: false }] });
    expect(result.ok ? "" : result.failure.code).toBe(
      "backoff-floor-unverified",
    );
  });

  test("a due time that cannot be a safe integer asks for an operator", () => {
    const result = choose({
      floors: [{ atMs: Number.MAX_SAFE_INTEGER + 2, trusted: true }],
    });
    expect(result.ok ? "" : result.failure.code).toBe(
      "backoff-floor-unverified",
    );
    const overflow = choose({
      nowMs: Number.MAX_SAFE_INTEGER,
      policy: { baseMs: 10, capMs: 10 },
    });
    expect(overflow.ok ? "" : overflow.failure.code).toBe("backoff-overflow");
  });

  test("refuses a policy or a draw that cannot be used", () => {
    const codes = [
      choose({ policy: { baseMs: 0, capMs: 5 } }),
      choose({ policy: { baseMs: 10, capMs: 5 } }),
      choose({ sample: 1 }),
      choose({ sample: Number.NaN }),
    ].map((result) => (result.ok ? "" : result.failure.code));
    expect(codes).toEqual([
      "backoff-policy-invalid",
      "backoff-policy-invalid",
      "backoff-sample-invalid",
      "backoff-sample-invalid",
    ]);
  });

  test("a one-millisecond base still waits a whole millisecond, never zero", () => {
    const result = choose({ policy: { baseMs: 1, capMs: 1 }, sample: 0 });
    expect(result.ok && result.value.delayMs).toBe(1);
    expect(result.ok && result.value.dueAtMs).toBe(10_001);
  });
});
