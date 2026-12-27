// Recorded series, replayed pass by pass as the Hub reads them: when each one
// starts a warning, when it ends one, and what the forecast says meanwhile.
import { describe, expect, test } from "bun:test";
import {
  type RunOutKind,
  runOutOutlook,
  type RunOutReading,
  warnsOfRunOut,
} from "../run-out.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const START = 1_000 * DAY;
const PASS = 10 * MINUTE;
const FULL = { disk: 1_000, account: 100 };
const LEAD = { disk: DAY, account: 6 * HOUR };

/** Readings every ten minutes of what `left` gives for the hours since the start. */
const series = (
  hours: number,
  left: (hour: number) => number,
  resetHour?: number,
): RunOutReading[] =>
  Array.from({ length: (hours * HOUR) / PASS + 1 }, (_, index) => ({
    atMs: START + index * PASS,
    left: left((index * PASS) / HOUR),
    ...(resetHour === undefined
      ? {}
      : { resetsAtMs: START + resetHour * HOUR }),
  }));

const outlookAt = (
  kind: RunOutKind,
  readings: readonly RunOutReading[],
  nowMs = readings.at(-1)?.atMs ?? 0,
) => runOutOutlook(kind, readings, FULL[kind], nowMs);

function forecastAt(kind: RunOutKind, readings: readonly RunOutReading[]) {
  const outlook = outlookAt(kind, readings);
  if (outlook?.state !== "forecast")
    throw new Error(`no forecast, but ${outlook?.state}`);
  return outlook.forecast;
}

const hourOf = (ms: number | null) =>
  ms === null ? null : Math.round((ms - START) / HOUR);

/** The hours at which a warning starts and ends. */
function replay(kind: RunOutKind, readings: readonly RunOutReading[]) {
  const turns: { warned: boolean; hour: number }[] = [];
  let warned = false;
  for (const [index, { atMs }] of readings.entries()) {
    const outlook = outlookAt(kind, readings.slice(0, index + 1));
    if (outlook?.state !== "forecast") continue;
    const warns = warnsOfRunOut(outlook, LEAD[kind], atMs, warned);
    if (warns !== warned)
      turns.push({ warned: warns, hour: hourOf(atMs) ?? 0 });
    warned = warns;
  }
  return turns;
}

describe("a disk", () => {
  test("that loses steadily gives one warning a day ahead", () => {
    const steady = series(95, (hour) => 960 - 10 * hour);
    expect(replay("disk", steady)).toEqual([{ warned: true, hour: 72 }]);
    const { earliestMs, latestMs, readings, sinceMs } = forecastAt(
      "disk",
      steady.slice(0, 48 * 6 + 1),
    );
    expect([hourOf(earliestMs), hourOf(latestMs)]).toEqual([96, 96]);
    // The basis: every reading of the last three days, and here of two.
    expect(readings).toBe(48 * 6 + 1);
    expect(hourOf(sinceMs)).toBe(0);
  });

  test("whose nightly clean-up frees most of the loss is judged by the loss between clean-ups", () => {
    // It loses 10 an hour and gets 200 of the 240 back each night.
    const nightly = series(
      100,
      (hour) => 900 - 10 * hour + 200 * Math.floor(hour / 24),
    );
    const before = nightly.slice(0, 72 * 6);
    const after = nightly.slice(0, 73 * 6 + 1);
    // The clean-up moved the end by the hour that has passed, not by its 200.
    const moved =
      (forecastAt("disk", after).earliestMs ?? 0) -
      (forecastAt("disk", before).earliestMs ?? 0);
    expect(moved).toBeLessThanOrEqual(2 * HOUR);
    const last = after.at(-1) as RunOutReading;
    expect(forecastAt("disk", after).latestMs ?? Infinity).toBeLessThanOrEqual(
      last.atMs + (last.left / 10) * HOUR + 1,
    );
    // The clean-ups at hours 24, 48 and 72 neither end the warning nor give
    // another one.
    const filling = series(
      80,
      (hour) => 400 - 10 * hour + 200 * Math.floor(hour / 24),
    );
    expect(replay("disk", filling)).toEqual([{ warned: true, hour: 16 }]);
  });

  test("that is cleaned up once gains that space and keeps its pace", () => {
    const once = series(
      140,
      (hour) => 700 - 10 * hour + (hour >= 40 ? 800 : 0),
    );
    const before = forecastAt("disk", once.slice(0, 40 * 6));
    const after = forecastAt("disk", once.slice(0, 41 * 6 + 1));
    expect(hourOf(before.earliestMs)).toBe(70);
    // 800 more at 10 an hour are 80 hours, and not one more.
    expect(hourOf(after.earliestMs)).toBe(150);
    expect(hourOf(after.latestMs)).toBe(150);
    expect(replay("disk", once)).toEqual([{ warned: true, hour: 126 }]);
  });

  test("whose clean-up takes several readings was cleaned up once", () => {
    // 300, a small fall in between, and 300 again within the hour.
    const steps = series(50, (hour) => {
      const freed = hour < 40 ? 0 : hour < 40.5 ? 300 : 600;
      return 700 - 10 * hour + freed;
    });
    expect(hourOf(forecastAt("disk", steps).earliestMs)).toBe(130);
  });

  test("that only comes and goes a little needs no warning", () => {
    const noise = series(
      72,
      (hour) => 100 + (Math.round(hour * 6) % 2 ? 20 : 0),
    );
    expect(replay("disk", noise)).toEqual([]);
  });
});

describe("an account", () => {
  /** Whole points are read, as providers give them. */
  const using = (pointsPerHour: (hour: number) => number) => {
    const used = [0];
    for (let index = 0; index < 400; index += 1)
      used.push((used[index] ?? 0) + pointsPerHour(index / 6) / 6);
    return (hour: number) =>
      Math.max(0, 100 - Math.floor(used[Math.round(hour * 6)] ?? 0));
  };

  test("that begins anew before it runs out needs no warning", () => {
    expect(
      replay(
        "account",
        series(
          47,
          using(() => 2),
          48,
        ),
      ),
    ).toEqual([]);
  });

  test("that runs out before it begins anew gives one warning hours ahead", () => {
    const turns = replay(
      "account",
      series(
        33,
        using(() => 3),
        48,
      ),
    );
    expect(turns).toHaveLength(1);
    // It is empty after 33 hours.
    expect(turns[0]?.warned).toBe(true);
    expect(turns[0]?.hour).toBeGreaterThanOrEqual(24);
    expect(turns[0]?.hour).toBeLessThanOrEqual(28);
  });

  test("whose pace falls after a warning loses the warning and gets no other", () => {
    // 7 points an hour would end it at hour 14; at 1.5 it lasts to its reset.
    const slowed = using((hour) => (hour < 9 ? 7 : 1.5));
    const turns = replay("account", series(23, slowed, 24));
    expect(turns.map(({ warned }) => warned)).toEqual([true, false]);
    expect(turns[1]?.hour).toBeLessThanOrEqual(12);
  });

  test("whose pace rises is warned of with most of the lead left", () => {
    // 40 points are left at hour 40. At 7 an hour they last to hour 46.
    const faster = using((hour) => (hour < 40 ? 1.5 : 7));
    const turns = replay("account", series(45, faster, 60));
    expect(turns).toEqual([{ warned: true, hour: 41 }]);
  });

  test("has no forecast in the first hour after its reset", () => {
    const before = series(
      10,
      using(() => 7),
      10,
    );
    const fresh = [0, 10, 20, 30, 40].map((minute) => ({
      atMs: START + 10 * HOUR + (minute + 5) * MINUTE,
      left: 100 - minute / 10,
      resetsAtMs: START + 178 * HOUR,
    }));
    expect(outlookAt("account", [...before, ...fresh])).toEqual({
      state: "too-few",
      last: fresh.at(-1) as RunOutReading,
    });
  });

  test("at its limit is out now, though its use rises no more", () => {
    const spent = series(12, (hour) => Math.max(0, 40 - 10 * hour), 48);
    expect(hourOf(forecastAt("account", spent).earliestMs)).toBe(12);
    expect(replay("account", spent)).toHaveLength(1);
  });
});

test("a reading that is old, or whose window is over, is no forecast", () => {
  const steady = series(5, (hour) => 50 - hour);
  const last = steady.at(-1) as RunOutReading;
  expect(outlookAt("disk", steady, last.atMs + HOUR + 1)).toEqual({
    state: "old",
    last,
  });
  const ending = series(5, (hour) => 50 - hour, 5);
  expect(outlookAt("account", ending)?.state).toBe("old");
  expect(outlookAt("disk", [])).toBeUndefined();
});
