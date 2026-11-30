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
 * this request is likely to cost (the most one probe request of the window
 * cost this hour, at least 1), may not pass the share of the window's
 * allowance. A request that would pass it is refused as `rate-limited`
 * until the next clock hour, with nothing sent. The ledger keeps hourly
 * totals, so the clock hour is the window for the count, the reset and the
 * share alike.
 */
import { currentMs, isoFromMs } from "../time.ts";
import { callerForChild, ledgerReport, withCaller } from "./ledger.ts";
import { type OutboundFailure, outboundFailure } from "./failure.ts";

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

/** The probes' part of each allowance in this process. */
function currentProbeShare(): number {
  return probeShare ?? DEFAULT_PROBE_SHARE;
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

/** The window a ledger row spent: as it recorded, else the one its unit suggests. */
function rowWindow(row: { window?: string | null; unit: string }): string {
  return row.window ?? (row.unit === "points" ? "complexity" : "requests");
}

/**
 * What the probe rows of the clock hour holding `now` spent on `owner`'s
 * `window`, and the most one of their requests cost (`null` with none).
 * An unknown cost counts as the least a request costs.
 */
function probeSpent(
  owner: string,
  window: string,
  now: number = currentMs(),
  path?: string,
): { spent: number; perRequest: number | null } {
  const report = ledgerReport({
    since: Math.floor(now / HOUR) * HOUR,
    until: now,
    caller: PROBE_CALLER,
    ...(path === undefined ? {} : { path }),
  });
  let spent = 0;
  let perRequest: number | null = null;
  for (const row of report.rows) {
    if ((row.owner ?? row.credential) !== owner) continue;
    if (rowWindow(row) !== window) continue;
    const cost = row.cost + row.unknownCost;
    spent += cost;
    if (row.requests > 0)
      perRequest = Math.max(perRequest ?? 0, cost / row.requests);
  }
  return { spent, perRequest };
}

/**
 * Admit one probe request against the probe share; `null` admits it, and
 * so does a request that is not a probe's or whose allowance is unknown.
 */
export function admitProbeRequest(request: {
  system: string;
  owner: string;
  window: string;
  label: string;
  allowance: number | null;
  now?: number;
}): OutboundFailure | null {
  if (!probing() || request.allowance === null || request.allowance <= 0)
    return null;
  const now = request.now ?? currentMs();
  const { spent, perRequest } = probeSpent(request.owner, request.window, now);
  return probeShareRefusal({
    system: request.system,
    owner: request.owner,
    window: request.window,
    label: request.label,
    allowance: request.allowance,
    spent,
    cost: Math.max(1, perRequest ?? 1),
    share: currentProbeShare(),
    now,
  });
}
