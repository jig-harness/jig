// Scope: the browser's wall clock and the UTC text of a moment.

/** Now in epoch milliseconds, from the page's own clock. */
export function wallNow(): number {
  return performance.timeOrigin + performance.now();
}

/** Now in epoch milliseconds, by the device. Unlike the page's own clock, it
 * goes on while the device sleeps. */
export function deviceNow(): number {
  return Date.now();
}

const utc = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  calendar: "gregory",
  numberingSystem: "latn",
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  fractionalSecondDigits: 3,
});

/** `epochMs` as records and GitHub write a time: `2026-11-06T10:00:00.000Z`. */
export function utcText(epochMs: number): string {
  const parts = Object.fromEntries(
    utc.formatToParts(epochMs).map(({ type, value }) => [type, value]),
  );
  const { year, month, day, hour, minute, second, fractionalSecond } = parts;
  return `${year}-${month}-${day}T${hour}:${minute}:${second}.${fractionalSecond}Z`;
}
