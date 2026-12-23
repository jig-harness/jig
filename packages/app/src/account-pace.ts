// Scope: project an account window's measured average to its reset.
import type { AccountBudgetWindow } from "@jig/protocol/contract";

const HOUR_MS = 3_600_000;
export const WEEK_MS = 7 * 24 * HOUR_MS;
const STALE_MS = 5 * 60_000;
const MIN_ELAPSED_SHARE = 0.05;
const ON_PACE_POINTS = 5;
const MAX_DATE_MS = 8.64e15;

type WindowReading = {
  window: AccountBudgetWindow;
  left: number | null;
  reserve: number;
  reset: number | null;
};

export type AccountPace = WindowReading &
  (
    | {
        kind: "unavailable";
        reason:
          | "reading"
          | "reset-unknown"
          | "reset-passed"
          | "duration"
          | "new-window";
      }
    | { kind: "reached" }
    | {
        kind: "forecast";
        marker: number;
        reaches: number | null;
        spare: number;
        onPace: boolean;
      }
  );

export function currentReading(readAt: number | null, now: number): boolean {
  return readAt !== null && readAt <= now && now - readAt < STALE_MS;
}

function duration(window: AccountBudgetWindow): number | undefined {
  if (window.name === "weekly") return WEEK_MS;
  // The host's grouped short readings come from the provider's 5h buckets.
  return window.group ? 5 * HOUR_MS : undefined;
}

export function accountPace(
  window: AccountBudgetWindow,
  readAt: number | null,
  now: number,
  interrupted = false,
): AccountPace {
  const { usedPercent, resetsAtMs } = window;
  const left = usedPercent === null ? null : 100 - usedPercent;
  const reserve = window.applies === false ? 0 : (window.reservePercent ?? 0);
  const reset =
    resetsAtMs !== null && resetsAtMs <= MAX_DATE_MS ? resetsAtMs : null;
  const reading = { window, left, reserve, reset };
  if (
    usedPercent === null ||
    readAt === null ||
    interrupted ||
    !currentReading(readAt, now)
  )
    return { ...reading, kind: "unavailable", reason: "reading" };
  if (reset === null)
    return { ...reading, kind: "unavailable", reason: "reset-unknown" };
  if (reset <= now)
    return { ...reading, kind: "unavailable", reason: "reset-passed" };

  const allowance = 100 - reserve;
  if (usedPercent >= allowance) return { ...reading, kind: "reached" };
  const length = duration(window);
  if (length === undefined)
    return { ...reading, kind: "unavailable", reason: "duration" };

  const start = reset - length;
  const elapsedAtReading = readAt - start;
  if (elapsedAtReading < length * MIN_ELAPSED_SHARE)
    return { ...reading, kind: "unavailable", reason: "new-window" };

  // Keep the rate tied to the observation. Waiting for the next sample
  // moves the clock marker without changing the estimated time of exhaustion.
  const rate = usedPercent / elapsedAtReading;
  const atReset = rate * length;
  const targetAtReading = allowance * (elapsedAtReading / length);
  return {
    ...reading,
    kind: "forecast",
    marker: reserve + allowance * ((reset - now) / length),
    reaches: atReset > allowance ? start + allowance / rate : null,
    spare: Math.max(0, allowance - atReset),
    onPace: Math.abs(usedPercent - targetAtReading) <= ON_PACE_POINTS,
  };
}

function bindingAt(pace: AccountPace): number {
  if (pace.kind === "reached") return -Infinity;
  return pace.kind === "forecast" ? (pace.reaches ?? Infinity) : Infinity;
}

function headroom(pace: AccountPace): number {
  if (pace.kind === "forecast") return pace.spare;
  return Infinity;
}

export function leadingWindow(
  windows: readonly AccountPace[],
): AccountPace | undefined {
  return windows.toSorted(
    (a, b) =>
      bindingAt(a) - bindingAt(b) ||
      headroom(a) - headroom(b) ||
      (b.kind === "reached" ? (b.reset ?? 0) - (a.reset ?? 0) : 0) ||
      (a.left ?? Infinity) - (b.left ?? Infinity),
  )[0];
}
