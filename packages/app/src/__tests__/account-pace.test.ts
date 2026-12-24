import { expect, test } from "bun:test";
import type { AccountBudgetWindow } from "@jig/protocol/contract";
import {
  accountPace,
  budgetGaps,
  leadingWindow,
  WEEK_MS,
  windowDuration,
} from "../account-pace.ts";

const hour = 3_600_000;
const now = Date.parse("2026-03-08T07:30:00Z");
const weekly = (
  usedPercent: number | null,
  resetsAtMs: number | null = now + WEEK_MS / 2,
  reservePercent: number | null = null,
): AccountBudgetWindow => ({
  name: "weekly",
  resetsAtMs,
  reservePercent,
  usedPercent,
  durationMs: WEEK_MS,
});

const withoutDuration = ({ durationMs: _, ...window }: AccountBudgetWindow) =>
  window;

test("uses elapsed milliseconds at the reading and projects up to the reserve", () => {
  const reading = now - 60_000;
  const reset = Date.parse("2026-03-08T09:00:00-04:00");
  const window = weekly(85, reset, 20);
  expect(accountPace(window, reading, now)).toMatchObject({
    kind: "reached",
    reserve: 20,
    left: 15,
    reset,
  });

  // Spring-forward is an hour on the wall clock and a minute of elapsed time.
  const before = Date.parse("2026-03-08T01:59:30-05:00");
  const after = Date.parse("2026-03-08T03:00:30-04:00");
  const paced = weekly(70, before + WEEK_MS / 2, 20);
  const a = accountPace(paced, before, before);
  const b = accountPace(paced, before, after);
  const reaches = before - WEEK_MS / 2 + (WEEK_MS / 2) * (80 / 70);
  expect(a).toMatchObject({ kind: "forecast", reaches, marker: 60 });
  expect(b).toMatchObject({ kind: "forecast", reaches });
  expect(b.kind === "forecast" && b.marker).toBeCloseTo(
    60 - (80 * 60_000) / WEEK_MS,
  );
  expect(accountPace(paced, after, before)).toMatchObject({
    kind: "unavailable",
    reason: "reading",
  });
});

test("does not extrapolate new, reset, stale, interrupted or unmeasured windows", () => {
  for (const [window, readAt, interrupted, reason] of [
    [weekly(0, now + WEEK_MS), now, false, "new-window"],
    [weekly(10, now + WEEK_MS * 0.96), now, false, "new-window"],
    [weekly(25, now), now - 1000, false, "reset-passed"],
    [weekly(25, null), now, false, "reset-unknown"],
    [weekly(25, Number.MAX_SAFE_INTEGER), now, false, "reset-unknown"],
    [weekly(100), now - 300_000, false, "reading"],
    [weekly(25), now, true, "reading"],
    [weekly(null), now, false, "reading"],
    [{ ...withoutDuration(weekly(25)), name: "short" }, now, false, "duration"],
    [withoutDuration(weekly(25)), now, false, "duration"],
  ] as const)
    expect(accountPace(window, readAt, now, interrupted)).toMatchObject({
      kind: "unavailable",
      reason,
    });
});

test("distinguishes no spend, on pace, and a reached cap", () => {
  expect(accountPace(weekly(0), now, now)).toMatchObject({
    kind: "forecast",
    reaches: null,
    left: 100,
    spare: 100,
    marker: 50,
    onPace: false,
  });
  expect(accountPace(weekly(53, now + WEEK_MS / 2, 0), now, now)).toMatchObject(
    {
      kind: "forecast",
      spare: 0,
      onPace: true,
    },
  );
  expect(accountPace(weekly(100), now, now)).toMatchObject({
    kind: "reached",
    left: 0,
  });
  expect(
    accountPace(weekly(60, now + WEEK_MS / 2, 40), now, now),
  ).toMatchObject({
    kind: "reached",
    left: 40,
    reserve: 40,
  });
});

test("projects the known five-hour windows and selects the first window to bind", () => {
  const long = accountPace(weekly(85), now, now);
  const short = accountPace(
    {
      ...withoutDuration(weekly(80, now + 2 * hour)),
      name: "short",
      group: "gemini",
    },
    now,
    now,
  );
  expect(short).toMatchObject({
    kind: "forecast",
    reaches: now + 0.75 * hour,
  });
  expect(leadingWindow([long, short])).toBe(short);
  expect(leadingWindow([short, long])).toBe(short);

  const observed = accountPace(
    { ...weekly(100, now + hour), name: "short" },
    now,
    now,
  );
  expect(leadingWindow([short, observed, long])).toBe(observed);
});

test("an unused model group has no Jig reserve", () => {
  expect(
    accountPace(
      { ...weekly(60, now + WEEK_MS / 2, 40), applies: false },
      now,
      now,
    ),
  ).toMatchObject({ kind: "forecast", left: 40, reserve: 0 });
});

test("uses a supplied duration even for a nonweekly window classified as weekly", () => {
  const reading = {
    ...weekly(75, now + 24 * hour),
    durationMs: 48 * hour,
  };
  expect(windowDuration(reading)).toBe(48 * hour);
  expect(windowDuration(withoutDuration(reading))).toBeUndefined();
  expect(accountPace(reading, now, now)).toMatchObject({
    kind: "forecast",
    reaches: now + 8 * hour,
  });
  const unused = accountPace(
    { ...reading, applies: false, usedPercent: 100 },
    now,
    now,
  );
  const configured = accountPace(reading, now, now);
  expect(leadingWindow([unused, configured])).toBe(configured);
  expect(leadingWindow([unused])).toBeUndefined();
});

test("overlapping windows keep the account constrained until both reset", () => {
  const short = accountPace(
    { ...weekly(80, now + 2 * hour), durationMs: 5 * hour },
    now,
    now,
  );
  const longer = accountPace(
    { ...weekly(90, now + 9 * hour), durationMs: 20 * hour },
    now,
    now,
  );
  const later = accountPace(
    { ...weekly(90, now + 12 * hour), durationMs: 36 * hour },
    now,
    now,
  );
  expect(budgetGaps([longer, short], now, now + hour)).toEqual([
    { starts: now, ends: now + 9 * hour, observedUntil: now + hour },
  ]);
  expect(budgetGaps([later, short], now, null)).toEqual([
    { starts: now + 0.75 * hour, ends: now + 2 * hour, observedUntil: null },
    {
      starts: now + (8 / 3) * hour,
      ends: now + 12 * hour,
      observedUntil: null,
    },
  ]);
});

test("expires old holds and distinguishes estimates from observed gaps", () => {
  const before = now - 3 * 60_000;
  const window = {
    ...weekly(90, now + hour, 9),
    name: "short",
    durationMs: 5 * hour,
  } as const;
  const forecast = accountPace(window, before, now);
  const unused = accountPace({ ...weekly(100), applies: false }, now, now);
  expect(forecast).toMatchObject({ kind: "forecast" });
  expect(budgetGaps([unused, forecast], now, before)).toEqual([
    { starts: now, ends: now + hour, observedUntil: null },
  ]);
  expect(budgetGaps([unused], now, before, true)).toEqual([
    { starts: now, ends: now + WEEK_MS / 2, observedUntil: now + WEEK_MS / 2 },
  ]);
});
