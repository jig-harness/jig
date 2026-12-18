/**
 * Preloaded into a released plugin's commands while its workflows are
 * observed (tools/design/capture-hub-release.ts): every clock read, through
 * `Date` or `Temporal.Now`, returns the instant HUB_PARITY_CLOCK names in
 * UTC, so an observation never depends on when or where it ran.
 */
/** The clock the observer asked for cannot be read: refuse to observe on the real one. */
class FixedClockError extends Error {
  readonly code = "fixed-clock";
}
const clock = process.env.HUB_PARITY_CLOCK ?? "2026-01-01T00:00:00.000Z";
let instant: number;
try {
  instant = Temporal.Instant.from(clock).epochMilliseconds;
} catch {
  throw new FixedClockError("HUB_PARITY_CLOCK is not a time");
}

const RealDate = Date;
type DateArgs = [] | ConstructorParameters<DateConstructor>;

/**
 * A callable Date that keeps both JavaScript forms: called without `new` it
 * returns the fixed instant as `Date()` does, and constructed it builds a
 * Date with the fixed instant when given no arguments, else the caller's.
 */
function FixedDate(this: unknown, ...args: DateArgs): string | Date {
  if (!new.target) return new RealDate(instant).toString();
  return args.length === 0
    ? new RealDate(instant)
    : new RealDate(...(args as ConstructorParameters<DateConstructor>));
}

Object.setPrototypeOf(FixedDate, RealDate);
FixedDate.prototype = RealDate.prototype;
Object.defineProperty(FixedDate, "now", {
  configurable: true,
  writable: true,
  value: () => instant,
});

globalThis.Date = FixedDate as unknown as DateConstructor;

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
