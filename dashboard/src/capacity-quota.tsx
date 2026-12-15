import type {
  LineAccount,
  LineSpendCap,
  LineUsageWindow,
} from "../../plugin/dispatch/lib/dashboard-contract.ts";
import { isZone } from "../../plugin/shared/time-guards.ts";
import { dollars, hostDay, instantOf, stamp } from "./format.ts";
import type { Clock } from "./view.ts";

const PERCENT = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });

function boundedPercent(value: number): number {
  return Math.min(100, Math.max(0, value));
}

function pct(value: number): string {
  return `${PERCENT.format(value)}%`;
}

export function capacityTime(at: string, { nowMs, timeZone }: Clock): string {
  const ms = Date.parse(at);
  return Number.isFinite(ms)
    ? stamp(ms, hostDay(nowMs, timeZone), timeZone)
    : "unknown";
}

/** Severity follows the headroom the account can actually use. */
function severity(headroom: number): string {
  if (headroom <= 15) return "critical";
  if (headroom <= 35) return "low";
  return "healthy";
}

const WINDOW_LABEL: Record<string, string> = {
  rolling: "Rolling",
  short: "Short",
  weekly: "Weekly",
  monthly: "Monthly",
};

function paceRemaining(
  durationSec: number | undefined,
  resetMs: number,
  nowMs: number,
): number | null {
  return durationSec !== undefined &&
    durationSec > 0 &&
    Number.isFinite(resetMs)
    ? boundedPercent((100 * (resetMs - nowMs)) / (durationSec * 1000))
    : null;
}

function paceLabel(remaining: number, clockRemaining: number): string {
  if (Math.abs(remaining - clockRemaining) < 1) return "On pace";
  return remaining < clockRemaining
    ? "Burning ahead of pace"
    : "Burning behind pace";
}

function PaceMark({ percent }: { percent: number | null }) {
  return percent === null ? null : (
    <span className="capacityPaceMark" style={{ left: `${percent}%` }} />
  );
}

const QUOTA_BADGES = {
  stale: { text: "Stale", className: "quiet" },
  limited: { text: "Rate limited", className: "blocked" },
  reserved: { text: "At reserve", className: "reserved" },
};

interface QuotaDisplay {
  remaining: number | null;
  current: number | null;
  reset: number;
  clockRemaining: number | null;
  tone: string;
  status: keyof typeof QUOTA_BADGES | null;
}

function currentQuotaStatus(
  status: string,
  remaining: number,
  reserve: number | undefined,
) {
  if (status === "rate-limited" || remaining === 0) return "limited";
  if (status === "reserved" || (reserve !== undefined && remaining <= reserve))
    return "reserved";
  return null;
}

function quotaDisplay(
  window: LineUsageWindow,
  reserve: number | undefined,
  expired: boolean,
  nowMs: number,
): QuotaDisplay {
  const reset = Date.parse(window.resetsAt);
  const remaining =
    window.percent === null ? null : 100 - boundedPercent(window.percent);
  if (
    expired ||
    reset <= nowMs ||
    window.status === "reset" ||
    remaining === null
  )
    return {
      remaining,
      current: null,
      reset,
      clockRemaining: null,
      tone: "stale",
      status: "stale",
    };
  const status = currentQuotaStatus(window.status, remaining, reserve);
  return {
    remaining,
    current: remaining,
    reset,
    clockRemaining: paceRemaining(window.durationSec, reset, nowMs),
    tone:
      status === "limited" ? "critical" : severity(remaining - (reserve ?? 0)),
    status,
  };
}

function QuotaNotes({
  reading,
  reserve,
  resetsAt,
  clock,
}: {
  reading: QuotaDisplay;
  reserve: number | undefined;
  resetsAt: string;
  clock: Clock;
}) {
  const { status, reset, current, clockRemaining } = reading;
  const badge = status === null ? null : QUOTA_BADGES[status];
  return (
    <div className="capacityGaugeNotes">
      {badge === null ? null : (
        <span className={`capacityState ${badge.className}`}>{badge.text}</span>
      )}
      {Number.isFinite(reset) ? (
        <span>
          {reset <= clock.nowMs ? "Reset" : "Resets"}{" "}
          {capacityTime(resetsAt, clock)}
        </span>
      ) : null}
      {clockRemaining === null || current === null ? null : (
        <span className="capacityPaceNote">
          Clock {pct(clockRemaining)} left ·{" "}
          {paceLabel(current, clockRemaining)}
        </span>
      )}
      {reserve === undefined ? null : (
        <span className="capacityReserveNote">
          Reserve {pct(reserve)}
          {current === null
            ? ""
            : ` · ${PERCENT.format(Math.max(0, current - reserve))} pts above floor`}
        </span>
      )}
    </div>
  );
}

function QuotaGauge({
  window,
  reserve,
  expired,
  clock,
}: {
  window: LineUsageWindow;
  reserve: number | undefined;
  expired: boolean;
  clock: Clock;
}) {
  const label = WINDOW_LABEL[window.name] ?? window.name;
  const reading = quotaDisplay(window, reserve, expired, clock.nowMs);
  const { remaining, current, tone, clockRemaining } = reading;
  return (
    <div className={`capacityGauge ${tone}`}>
      <div className="capacityGaugeHead">
        <h4>{label} quota</h4>
        <span className="capacityValue">
          {remaining === null
            ? "Awaiting reading"
            : `${pct(remaining)} ${current === null ? "last read" : "left"}`}
        </span>
      </div>
      {current === null ? null : (
        <meter
          className="vh"
          aria-label={`${label} quota remaining`}
          aria-valuetext={`${pct(current)} remaining`}
          min={0}
          max={100}
          value={current}
        />
      )}
      <div className="capacityTrack" aria-hidden="true">
        <div className="capacityBar">
          {remaining === null ? null : (
            <span className="capacityFill" style={{ width: `${remaining}%` }} />
          )}
        </div>
        <PaceMark percent={clockRemaining} />
        {reserve === undefined ? null : (
          <span
            className="capacityReserveMark"
            style={{ left: `${reserve}%` }}
          />
        )}
      </div>
      <QuotaNotes
        reading={reading}
        reserve={reserve}
        resetsAt={window.resetsAt}
        clock={clock}
      />
    </div>
  );
}

/**
 * What an account without current quota windows says in place of the gauges;
 * `null` when its spend cap is the only ceiling it has, which the spend cell
 * shows alone. A flat-rate plan has no quota to spend, which is not the same
 * as a plan whose quota was never read, nor as one whose read failed, so each
 * says so in its own words.
 */
function unmeteredOf(
  account: LineAccount,
  usage: LineAccount["usage"],
): { text: string; detail: string | null; flat: boolean } | null {
  if (usage === undefined && account.spendCap !== undefined) return null;
  // A read that failed or could not be made says nothing about the plan's
  // windows, so it is not the known absence a flat rate is.
  if (
    usage !== undefined &&
    (usage.unread !== undefined || usage.failure !== null)
  )
    return { text: "Quota windows unreadable", detail: null, flat: false };
  if (account.billing === "flat-rate")
    return { text: "∞ Flat rate", detail: "no quota windows", flat: true };
  return {
    text: usage === undefined ? "Quota unmetered" : "Quota windows unavailable",
    detail: null,
    flat: false,
  };
}

export function QuotaWindows({
  account,
  clock,
}: {
  account: LineAccount;
  clock: Clock;
}) {
  const usage = account.usage;
  const note = usage?.unread ?? usage?.failure?.reason;
  if (usage?.windows.length === 0 || usage === undefined) {
    const unmetered = unmeteredOf(account, usage);
    if (unmetered === null) return null;
    return (
      <div className="capacityUnmetered">
        {unmetered.flat ? (
          <span className="capacityFlat">{unmetered.text}</span>
        ) : (
          unmetered.text
        )}
        {unmetered.detail === null ? null : <> · {unmetered.detail}</>}
        {note === undefined ? null : <p>{note}</p>}
      </div>
    );
  }
  const expired = Date.parse(usage.expiresAt ?? "") <= clock.nowMs;
  return (
    <div className="capacityGauges">
      {usage.windows.map((window) => (
        <QuotaGauge
          key={window.name}
          window={window}
          reserve={window.reserve ?? account.reserve?.[window.name]}
          expired={expired}
          clock={clock}
        />
      ))}
      {note === undefined ? null : <p className="capacityNote">{note}</p>}
    </div>
  );
}

function dayElapsed(
  { day, zone }: LineSpendCap,
  resetMs: number,
  nowMs: number,
): number | null {
  if (!isZone(zone)) return null;
  const start = Date.parse(instantOf(`${day}T00:00`, zone) ?? "");
  const duration = resetMs - start;
  return duration > 0
    ? boundedPercent((100 * (nowMs - start)) / duration)
    : null;
}

interface MeteredSpend {
  percent: number;
  spentMicros: number;
  reservedMicros: number;
  usedMicros: number;
}

function meteredSpend(
  reading: LineSpendCap,
  stale: boolean,
): MeteredSpend | null {
  const { capMicros, spentMicros, reservedMicros, usedMicros } = reading;
  if (
    stale ||
    reading.unavailable ||
    spentMicros === null ||
    reservedMicros === null ||
    usedMicros === null
  )
    return null;
  return {
    percent:
      capMicros > 0 ? boundedPercent((100 * usedMicros) / capMicros) : 100,
    spentMicros,
    reservedMicros,
    usedMicros,
  };
}

function SpendNotes({
  reading,
  spend,
  stale,
  elapsed,
  clock,
}: {
  reading: LineSpendCap;
  spend: MeteredSpend | null;
  stale: boolean;
  elapsed: number | null;
  clock: Clock;
}) {
  const { resetAt, perRunMicros } = reading;
  return (
    <div className="capacityGaugeNotes">
      {spend === null ? (
        <span className="capacityState quiet">
          {stale ? "Stale reading" : "Spend unavailable"}
        </span>
      ) : (
        <>
          <span>{dollars(spend.spentMicros)} spent</span>
          <span>{dollars(spend.reservedMicros)} reserved</span>
        </>
      )}
      <span>
        {stale ? "Reset" : "Resets"} {capacityTime(resetAt, clock)}
      </span>
      {perRunMicros === null ? null : (
        <span>{dollars(perRunMicros)} per run</span>
      )}
      {spend?.percent === 100 ? (
        <span className="capacityState blocked">Cap reached</span>
      ) : null}
      {elapsed === null || spend === null ? null : (
        <span className="capacityPaceNote">
          Clock {pct(elapsed)} elapsed ·{" "}
          {paceLabel(100 - spend.percent, 100 - elapsed)}
        </span>
      )}
    </div>
  );
}

export function SpendCap({
  reading,
  clock,
}: {
  reading: LineSpendCap;
  clock: Clock;
}) {
  const { capMicros, resetAt } = reading;
  const reset = Date.parse(resetAt);
  const stale = reset <= clock.nowMs;
  const spend = meteredSpend(reading, stale);
  const tone = spend === null ? "stale" : severity(100 - spend.percent);
  const basis = Math.max(capMicros, 1);
  const elapsed =
    spend === null ? null : dayElapsed(reading, reset, clock.nowMs);
  const value =
    spend === null
      ? dollars(capMicros)
      : `${dollars(spend.usedMicros)} / ${dollars(capMicros)}`;
  return (
    <div className={`capacityGauge capacitySpend ${tone}`}>
      <div className="capacityGaugeHead">
        <h4>Daily spend cap</h4>
        <span className="capacityValue">{value}</span>
      </div>
      {spend === null ? null : (
        <progress
          className="vh"
          aria-label="Daily spend cap used"
          aria-valuetext={value}
          max={100}
          value={spend.percent}
        />
      )}
      <div className="capacityTrack" aria-hidden="true">
        <div className="capacityBar">
          {spend === null ? null : (
            <>
              <span
                className="capacityFill"
                style={{ width: `${(100 * spend.spentMicros) / basis}%` }}
              />
              <span
                className="capacityFill striped"
                style={{ width: `${(100 * spend.reservedMicros) / basis}%` }}
              />
            </>
          )}
        </div>
        <PaceMark percent={elapsed} />
      </div>
      <SpendNotes
        reading={reading}
        spend={spend}
        stale={stale}
        elapsed={elapsed}
        clock={clock}
      />
    </div>
  );
}
