/**
 * The probe share: the part of a limit's hourly allowance the dispatcher's
 * change probes together may spend (`probe_share` in the machine file,
 * `DEFAULT_PROBE_SHARE` when it names none). A change probe runs whether or
 * not anything changed, so it keeps to a share of its own, apart from the
 * room the woken ticks and the passes need
 * ([design/outbound-calls.md § Probes in the budget](../../../design/outbound-calls.md#probes-in-the-budget)).
 *
 * Every request a probe makes is recorded in the cost ledger under the
 * caller `PROBE_CALLER` (`inProbe`). A transport admits such a request after
 * its own admission (the service's hold, and the dispatcher's floor, `1 -
 * outbound_share` of a window), by `admitProbeRequest`: what the probe rows
 * of the current clock hour spent on the quota owner's window, with what
 * this request is likely to cost (the average request of the window this
 * hour rounded up, at least the least a request of the window costs: the
 * ledger keeps totals, not each request's cost, so one dearer than the
 * average can pass the share by that difference; the share is a soft bound,
 * and the floor is raised from the next run's observed cost), may not pass the share of the window's
 * allowance. A request that would pass it is refused as `rate-limited`
 * until the next clock hour, with nothing sent, and so is one whose hour of
 * spending cannot be read: the share is never taken as unspent. The ledger keeps hourly
 * totals, so the clock hour is the window for the count, the reset and the
 * share alike.
 */
import { currentMs, isoFromMs } from "../time.ts";
import { attempt, failed, ok, type Outcome } from "../outcome.ts";
import { openReadOnly } from "../records/db.ts";
import { callerForChild, currentLedgerPath, withCaller } from "./ledger.ts";
import { BUDGET_MIGRATIONS } from "./schema.ts";
import { type OutboundFailure, outboundFailure } from "./failure.ts";
import { fallbackDivisor } from "./fallback-share.ts";

/** The caller every change probe's request is recorded under. */
export const PROBE_CALLER = "probe";

/** The part of a limit's hourly allowance the probes together may spend when the machine file names none. */
export const DEFAULT_PROBE_SHARE = 0.1;

const HOUR = 3_600_000;

let probeShare: number | null = null;

/** Make `share` the probes' part of each allowance in this process; `null` restores the default. */
export function setProbeShare(share: number | null): void {
  probeShare = share;
}

/**
 * The probes' part of `system`'s allowance, `share` of it
 * (`DEFAULT_PROBE_SHARE` when none is named): divided, while the host reads
 * for itself, by the hub's count of the hosts that share the service's
 * budget (`fallback-share.ts`). Admission and the floor a probe waits out
 * both take it from here, so a divided share is also paced across the hour.
 */
export function effectiveProbeShare(
  system: string,
  share: number | null | undefined,
): number {
  return (share ?? DEFAULT_PROBE_SHARE) / fallbackDivisor(system);
}

/** Run `fn` as a probe: every request it makes is recorded and admitted as the probe's. */
export function inProbe<T>(fn: () => T): T {
  return withCaller(PROBE_CALLER, fn);
}

/** Whether the requests made here are a probe's. */
function probing(): boolean {
  return callerForChild() === PROBE_CALLER;
}

/** What a probe request is admitted against: the quota owner's window, its hourly allowance and what was spent of it. */
export interface ProbeAdmission {
  /** The system, as a person reads it (`GitHub`). */
  system: string;
  /** The quota owner's record key. */
  owner: string;
  /** The window of that record the request spends, as the ledger names it (`complexity`, `requests`). */
  window: string;
  /** What a person calls that window (`GraphQL points`). */
  label: string;
  /** The window's hourly allowance. */
  allowance: number;
  /** What the probes spent of it this clock hour. */
  spent: number;
  /** What this request is likely to cost. */
  cost: number;
  share: number;
  now: number;
}

/** The start of the clock hour after `now`, epoch milliseconds. */
function nextHour(now: number): number {
  return (Math.floor(now / HOUR) + 1) * HOUR;
}

/** The refusal of a probe request that would pass the probe share; `null` when it is admitted. */
export function probeShareRefusal(a: ProbeAdmission): OutboundFailure | null {
  const room = a.share * a.allowance;
  if (a.spent + a.cost <= room) return null;
  const until = nextHour(a.now);
  return outboundFailure(
    "rate-limited",
    `the change probes' share of ${a.system}'s ${a.label} is spent: ${round(a.spent)} of ${round(room)} this hour (probe_share ${a.share} of ${round(a.allowance)}), and this request would cost about ${round(a.cost)} more; nothing was sent, and it clears at ${isoFromMs(until)}`,
    {
      until,
      account: a.owner,
      quota: { system: a.system, share: true },
    },
  );
}

/** A figure as a person reads it: two decimals at most, thousands grouped. */
function round(n: number): string {
  return (Math.round(n * 100) / 100).toLocaleString("en-US");
}

/**
 * What the probe rows of the clock hour holding `now` spent on `owner`'s
 * `window`, and the most one of their requests cost (`null` with none): one
 * query over the hour's `probe` rows and the quota owner and window beside
 * each. A row that names no owner is its credential's, and one that names
 * no window spent the one its unit suggests. An unknown cost counts as the
 * least a request costs. Absent storage has spent nothing; storage that
 * does not read is a failure, so the share is never taken as unspent.
 */
function probeSpent(
  owner: string,
  window: string,
  now: number,
  path: string = currentLedgerPath(),
  measure: "cost" | "requests" = "cost",
): Outcome<{ spent: number; perRequest: number | null }, "unreadable"> {
  const opened = openReadOnly({ path, migrations: BUDGET_MIGRATIONS });
  if (!opened.ok)
    return failed("unreadable", opened.failure.reason, opened.failure);
  if (opened.value === null) return ok({ spent: 0, perRequest: null });
  const { db } = opened.value;
  try {
    const rows = attempt("unreadable", `${path} does not read`, () => {
      const has = (table: string) =>
        db
          .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
          .get(table) !== null;
      if (!has("outbound_cost")) return [];
      const quota = has("outbound_cost_quota");
      return db
        .query(
          `SELECT c.requests, c.cost + c.unknown_cost AS spent, ${
            quota
              ? "COALESCE(q.owner, c.credential) AS owner, COALESCE(q.quota_window, CASE c.unit WHEN 'points' THEN 'complexity' ELSE 'requests' END) AS window FROM outbound_cost c LEFT JOIN outbound_cost_quota q USING (hour, system, credential, operation, caller, unit)"
              : "c.credential AS owner, CASE c.unit WHEN 'points' THEN 'complexity' ELSE 'requests' END AS window FROM outbound_cost c"
          } WHERE c.hour = ? AND c.caller = ?`,
        )
        .all(Math.floor(now / HOUR) * HOUR, PROBE_CALLER) as {
        requests: number;
        spent: number;
        owner: string;
        window: string;
      }[];
    });
    if (!rows.ok) return rows;
    let spent = 0;
    let perRequest: number | null = null;
    for (const row of rows.value) {
      if (row.owner !== owner) continue;
      // A system that records its requests beside its points counts them in
      // whatever window the row names.
      if (measure === "requests") {
        spent += row.requests;
        continue;
      }
      if (row.window !== window) continue;
      spent += row.spent;
      if (row.requests > 0)
        perRequest = Math.max(perRequest ?? 0, row.spent / row.requests);
    }
    return ok({ spent, perRequest });
  } finally {
    db.close();
  }
}

/**
 * Admit one probe request against the probe share; `null` admits it, and
 * so does a request that is not a probe's or whose allowance is unknown.
 * `measure: "requests"` counts the owner's probe requests this hour against
 * an allowance of requests, for a system whose rows record its requests
 * beside its points (Linear); each request then costs one.
 */
export function admitProbeRequest(request: {
  system: string;
  owner: string;
  window: string;
  label: string;
  allowance: number | null;
  now?: number;
  measure?: "cost" | "requests";
  path?: string;
}): OutboundFailure | null {
  if (!probing() || request.allowance === null || request.allowance <= 0)
    return null;
  const now = request.now ?? currentMs();
  const measure = request.measure ?? "cost";
  const read = probeSpent(
    request.owner,
    request.window,
    now,
    request.path,
    measure,
  );
  if (!read.ok)
    return outboundFailure(
      "rate-limited",
      `the change probes' spending of ${request.system}'s ${request.label} this hour cannot be read, so the probe share cannot admit the request: ${read.failure.reason}; nothing was sent, and it is asked again from ${isoFromMs(nextHour(now))}`,
      {
        until: nextHour(now),
        account: request.owner,
        quota: { system: request.system, share: true },
      },
    );
  const { spent, perRequest } = read.value;
  return probeShareRefusal({
    system: request.system,
    owner: request.owner,
    window: request.window,
    label: request.label,
    allowance: request.allowance,
    spent,
    cost:
      measure === "requests"
        ? 1
        : Math.max(
            request.window === "complexity" ? 2 : 1,
            Math.ceil(perRequest ?? 0),
          ),
    share: effectiveProbeShare(request.system, probeShare),
    now,
  });
}
