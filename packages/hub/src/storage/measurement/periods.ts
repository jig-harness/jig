// Scope: the periods that measurements are counted in and how long each kind of
// record is kept. Every day and month is a UTC one.

export const DAY_MS = 86_400_000;
const EVIDENCE_DAYS = 28;
const DAILY_DAYS = 400;
const MONTHLY_MONTHS = 24;

export type Resolution = "day" | "month";

const utc = (ms: number) =>
  Temporal.Instant.fromEpochMilliseconds(ms).toZonedDateTimeISO("UTC");

export const dayOf = (ms: number) => Math.floor(ms / DAY_MS) * DAY_MS;

export const monthOf = (ms: number) =>
  utc(ms).with({ day: 1 }).startOfDay().epochMilliseconds;

export const addMonths = (startMs: number, months: number) =>
  utc(startMs).add({ months }).epochMilliseconds;

/** The first period that each kind of record is still kept for. A record stays
 * its full time after the end of the period it belongs to. */
export interface Horizons {
  readonly evidenceMs: number;
  readonly dailyMs: number;
  readonly monthlyMs: number;
}

export function horizons(nowMs: number): Horizons {
  const today = dayOf(nowMs);
  return {
    evidenceMs: today - EVIDENCE_DAYS * DAY_MS,
    dailyMs: today - DAILY_DAYS * DAY_MS,
    monthlyMs: addMonths(monthOf(nowMs), -MONTHLY_MONTHS),
  };
}
