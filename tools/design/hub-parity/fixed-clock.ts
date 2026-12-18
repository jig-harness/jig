/**
 * Preloaded into a released plugin's commands while its workflows are
 * observed (tools/design/capture-hub-release.ts): every clock read, through
 * `Date` or `Temporal.Now`, returns the instant HUB_PARITY_CLOCK names in
 * UTC, so an observation never depends on when or where it ran.
 */
const instant = Date.parse(
  process.env.HUB_PARITY_CLOCK ?? "2026-01-01T00:00:00.000Z",
);
/** The clock the observer asked for cannot be read: refuse to observe on the real one. */
class FixedClockError extends Error {
  readonly code = "fixed-clock";
}
if (Number.isNaN(instant))
  throw new FixedClockError("HUB_PARITY_CLOCK is not a time");

const RealDate = Date;

class FixedDate extends RealDate {
  constructor(...args: [] | ConstructorParameters<DateConstructor>) {
    if (args.length === 0) super(instant);
    else super(...(args as ConstructorParameters<DateConstructor>));
  }

  static override now(): number {
    return instant;
  }
}

globalThis.Date = FixedDate as DateConstructor;

const fixedInstant = () => Temporal.Instant.fromEpochMilliseconds(instant);
const zoned = (zone?: Temporal.TimeZoneLike) =>
  fixedInstant().toZonedDateTimeISO(zone ?? "UTC");

Object.defineProperty(globalThis.Temporal, "Now", {
  configurable: true,
  value: {
    instant: fixedInstant,
    timeZoneId: () => "UTC",
    zonedDateTimeISO: zoned,
    plainDateTimeISO: (zone?: Temporal.TimeZoneLike) =>
      zoned(zone).toPlainDateTime(),
    plainDateISO: (zone?: Temporal.TimeZoneLike) => zoned(zone).toPlainDate(),
    plainTimeISO: (zone?: Temporal.TimeZoneLike) => zoned(zone).toPlainTime(),
  },
});
