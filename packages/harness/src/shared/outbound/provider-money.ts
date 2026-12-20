/**
 * Money and days for a provider account's spend cap
 * (design/provider-accounts.md § The spend cap): amounts are whole
 * micro-dollars (millionths of a US dollar), so neither a float nor a
 * currency string sits in a row, and a cap's day runs from midnight to
 * midnight in its time zone.
 */

/** How many micro-dollars a dollar is. */
export const MICROS_PER_DOLLAR = 1_000_000;

/** A decimal dollar amount as the machine file writes it (`"20.00"`, at most six decimals), in micro-dollars; `null` when it does not read as one. */
export function microsOf(dollars: string): number | null {
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(dollars.trim());
  if (match === null) return null;
  const whole = Number(match[1]);
  const fraction = Number((match[2] ?? "").padEnd(6, "0"));
  const micros = whole * MICROS_PER_DOLLAR + fraction;
  return Number.isSafeInteger(micros) ? micros : null;
}

/** An amount in micro-dollars as a person reads it: `$1.80`. */
export function dollarsText(micros: number): string {
  return `$${(micros / MICROS_PER_DOLLAR).toFixed(2)}`;
}

/** A model's price, as `models[].price` gives it: decimal dollars per million input and output tokens. */
export interface TokenPrice {
  input: string;
  output: string;
}

/**
 * What `tokens` cost at `price`, in micro-dollars, rounded to the nearest
 * one; `null` when the price does not read. A price in dollars per million
 * tokens is the same number of micro-dollars per token: 400,000 input and
 * 40,000 output tokens at $3 and $15 are 1,200,000 and 600,000.
 */
export function pricedMicros(
  tokens: { input: number; output: number },
  price: TokenPrice,
): number | null {
  const input = microsOf(price.input);
  const output = microsOf(price.output);
  if (input === null || output === null) return null;
  return Math.round(
    (tokens.input * input + tokens.output * output) / MICROS_PER_DOLLAR,
  );
}

/** The date at `ms` in `zone`, `YYYY-MM-DD`: the day a cap's spending is kept under. */
export function capDay(ms: number, zone: string): string {
  return Temporal.Instant.fromEpochMilliseconds(Math.trunc(ms))
    .toZonedDateTimeISO(zone)
    .toPlainDate()
    .toString();
}

/** When the day after the one at `ms` starts in `zone`: where a spent cap refills, epoch milliseconds. */
export function nextDayStartMs(ms: number, zone: string): number {
  return Temporal.Instant.fromEpochMilliseconds(Math.trunc(ms))
    .toZonedDateTimeISO(zone)
    .toPlainDate()
    .add({ days: 1 })
    .toZonedDateTime({ timeZone: zone })
    .toInstant().epochMilliseconds;
}
