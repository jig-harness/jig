import { describe, expect, test } from "bun:test";
import { reviewHealth } from "../reviewer-health.ts";

const grace = 30 * 60_000;
const now = 2 * grace;
const pull = (head: string, since = 1, fresh = true) => ({
  head,
  since,
  fresh,
});
const heads = [pull("a"), pull("b"), pull("c")];

describe("repository reviewer health", () => {
  test("requires distinct, overdue pull requests with fresh evidence", () => {
    expect(reviewHealth(null, heads, null, now, 3)).toEqual({
      waitingHeads: 3,
      lastReportAtMs: null,
      silentSinceMs: now,
      recoveredAtMs: null,
    });
    expect(
      reviewHealth(null, heads.slice(0, 2), null, now, 3).silentSinceMs,
    ).toBeNull();
    expect(
      reviewHealth(
        null,
        [...heads.slice(0, 2), pull("c", 1, false)],
        null,
        now,
        3,
      ).silentSinceMs,
    ).toBeNull();
    expect(
      reviewHealth(null, [...heads.slice(0, 2), pull("c", now)], null, now, 3)
        .silentSinceMs,
    ).toBeNull();
    expect(
      reviewHealth(null, [pull("a"), pull("a"), pull("b")], null, now, 3),
    ).toMatchObject({ waitingHeads: 2, silentSinceMs: null });
  });

  test("keeps a single incident across polls and recovers on newer evidence", () => {
    const incident = reviewHealth(null, heads, 1, now, 3);
    const stale = heads.map(({ head }) => pull(head, 1, false));
    expect(reviewHealth(incident, stale, 1, now + 20, 3)).toEqual(incident);
    expect(
      reviewHealth(incident, heads, now - grace - 1, now + 20, 3).silentSinceMs,
    ).toBe(now);
    const recovered = reviewHealth(incident, heads, now + 10, now + 20, 3);
    expect(recovered).toMatchObject({
      lastReportAtMs: now + 10,
      recoveredAtMs: now + 10,
      silentSinceMs: null,
    });
    expect(reviewHealth(recovered, heads, now + 10, now + grace, 3)).toEqual(
      recovered,
    );
  });

  test("does not mistake late evidence of an old report for recovery", () => {
    const incident = reviewHealth(null, heads, null, now, 3);
    const lateEvidence = reviewHealth(
      incident,
      heads,
      now - 25 * 60_000,
      now + 20 * 60_000,
      3,
    );
    expect(lateEvidence).toMatchObject({
      silentSinceMs: now,
      recoveredAtMs: null,
    });
    const stillRecent = reviewHealth(incident, heads, now - 1, now + 10, 3);
    expect(stillRecent).toMatchObject({
      silentSinceMs: null,
      recoveredAtMs: null,
    });
  });

  test("clears an incident when there is no demand and excludes future reports", () => {
    const incident = reviewHealth(null, heads, now + 1, now, 3);
    expect(incident.lastReportAtMs).toBeNull();
    expect(reviewHealth(incident, [], null, now + 20, 3)).toMatchObject({
      waitingHeads: 0,
      silentSinceMs: null,
      recoveredAtMs: null,
    });
  });
});
