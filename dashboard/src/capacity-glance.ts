/**
 * What a glance chip says about one account, so the Capacity view's top strip
 * answers "how much room has each account left" before any card is read.
 *
 * The quota words are the states the account cards use, in one compact word:
 * a wall, an unrecorded wall and an admission refusal keep the account out
 * before any quota matters; a flat-rate plan has no quota to spend, and a
 * pay-per-token plan's ceiling is its spend cap. An unknown reading is
 * never a zero: it has words of its own.
 */
import type { LineAccount } from "../../plugin/dispatch/lib/dashboard-contract.ts";
import { wallIsUp } from "./view.ts";

/** How a chip states a remaining share, in percent, one decimal at most. */
const REMAINING = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });

/** The element id of the card at `index`, which the chip at that position links to. */
export function accountId(index: number): string {
  return `capacity-account-${index}`;
}

/** What a chip shows: the account's name, its slots and its quota. */
export interface Glance {
  name: string;
  /** `2 + 1 / 6`, with a worker whose leases were not read as `?`. */
  slots: string;
  /** `34% left`, `∞ Flat rate`, or the state that keeps the quota unknown. */
  quota: string;
}

function boundedPercent(value: number): number {
  return Math.min(100, Math.max(0, value));
}

/** The slots a chip counts: `dispatch + worker / cap`. */
export function glanceSlots(account: LineAccount): string {
  const dispatch = account.dispatchHeld ?? account.held;
  return `${dispatch} + ${account.workerHeld ?? "?"} / ${account.cap}`;
}

/**
 * The lowest remaining share of the windows that are still current: a window
 * that has reset since, or whose reading has expired, says nothing about
 * what is left now.
 */
function lowestRemaining(account: LineAccount, nowMs: number): number | null {
  const usage = account.usage;
  if (
    usage === undefined ||
    (usage.expiresAt !== undefined && Date.parse(usage.expiresAt) <= nowMs)
  )
    return null;
  let lowest: number | null = null;
  for (const window of usage.windows) {
    if (
      window.percent === null ||
      window.status === "reset" ||
      !(Date.parse(window.resetsAt) > nowMs)
    )
      continue;
    const remaining = boundedPercent(100 - window.percent);
    if (lowest === null || remaining < lowest) lowest = remaining;
  }
  return lowest;
}

/** What a chip says of the account's quota, in one word. */
export function glanceQuota(account: LineAccount, nowMs: number): string {
  if (wallIsUp(account, nowMs)) return "walled";
  if (account.wallUnrecorded) return "wall not recorded";
  // A weight no machine file recorded is unknown, not zero: only a
  // configured zero keeps the account out of admission.
  if (account.notAdmitted != null || account.weight?.configured === 0)
    return "not admitted";
  const usage = account.usage;
  if (usage?.unread !== undefined || usage?.failure != null)
    return "quota unreadable";
  if (usage === undefined || usage.windows.length === 0) {
    if (account.billing === "flat-rate") return "∞ Flat rate";
    if (account.spendCap !== undefined) return "spend cap";
    return "quota unmetered";
  }
  const remaining = lowestRemaining(account, nowMs);
  if (remaining !== null) return `${REMAINING.format(remaining)}% left`;
  // A plan without a current window has no quota left to spend, whatever
  // its kind; one that reports windows has them and they were not read.
  return account.billing === "flat-rate" ? "∞ Flat rate" : "quota stale";
}

/** What the chip for `account` shows at `nowMs`. */
export function glanceOf(account: LineAccount, nowMs: number): Glance {
  return {
    name: account.name,
    slots: glanceSlots(account),
    quota: glanceQuota(account, nowMs),
  };
}
