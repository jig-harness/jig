/**
 * Admission of a launch on a pay-per-token provider account against its
 * daily spend cap (design/provider-accounts.md § The spend cap).
 *
 * Jig does not send the model requests, so it admits the launch: an account
 * takes one only while the day's spend (the known costs of the passes that
 * ended that day, the reservations of the passes running, and the full
 * reservation kept for each pass whose cost is unknown) leaves room for the
 * launch's reservation: the account's per-run ceiling, else the mean cost of
 * its last 20 passes, else one tenth of the cap. A remaining cap of zero or
 * less covers nothing. A refusal is `rate-limited` until the next midnight in
 * `spend_cap.timezone`, and its reason names both amounts and that time.
 *
 * The tick reads each account's day once into its slot table (`accounts.ts`)
 * and adds each reservation it takes, so two launches in one tick see each
 * other. A flat-rate account reads no cap: its own windows bound it, through
 * its wall. Admission checks the cap after the allow list, the admission
 * hold, the account's park or credential hold (its wall) and before its
 * slots, the design's order.
 */
import {
  daySpend,
  givePassBack,
  meanPassCost,
  reservePass,
  usedMicros,
} from "../../shared/outbound/provider-budget.ts";
import { stageOperation } from "../../shared/outbound/provider-cost.ts";
import {
  capDay,
  dollarsText,
  microsOf,
  nextDayStartMs,
} from "../../shared/outbound/provider-money.ts";
import { isoFromMs } from "../../shared/time.ts";
import type { LineSpendCap } from "./dashboard-contract.ts";
import type { LaunchRecord } from "./launches.ts";
import type { MachineAccount } from "./machine-config.ts";

/** A pay-per-token account's day, as admission reads it. */
export interface SpendReading {
  /** The account's date in the cap's zone. */
  day: string;
  zone: string;
  capMicros: number;
  perRunMicros: number | null;
  spentMicros: number;
  reservedMicros: number;
  /** Everything the day counts: known costs, running reservations, kept reservations. */
  usedMicros: number;
  /** What the next launch reserves. */
  reservationMicros: number;
  /** When the cap refills: the next midnight in its zone. */
  resetAt: string;
  /** Passes that ended on the day with no known cost, counted at their reservation. */
  unknown: number;
  /** The budget record could not be read: nothing is known of the day, so the cap refuses. */
  unavailable: boolean;
}

/** The cap of a pay-per-token provider account, in micro-dollars, with its ceiling and zone; `null` for any other account. */
function capOf(
  account: Pick<MachineAccount, "provider">,
): { daily: number; perRun: number | null; zone: string } | null {
  const provider = account.provider;
  if (provider?.billing !== "pay-per-token" || provider.spendCap === null)
    return null;
  const daily = microsOf(provider.spendCap.daily);
  if (daily === null) return null;
  const perRun =
    provider.spendCap.perRun === null
      ? null
      : microsOf(provider.spendCap.perRun);
  return { daily, perRun, zone: provider.spendCap.timezone };
}

/** What a launch on `account` reserves: its per-run ceiling, else its mean pass cost, else a tenth of its cap. */
function reservationOf(
  account: Pick<MachineAccount, "identity">,
  cap: NonNullable<ReturnType<typeof capOf>>,
): number {
  const reserved =
    cap.perRun ?? meanPassCost(account.identity) ?? Math.floor(cap.daily / 10);
  // Never zero: a zero reservation would let launches pile up without using any room.
  return Math.max(1, reserved);
}

/** The day of a pay-per-token provider account at `nowMs`; `null` for an account with no cap. */
export function spendOf(
  account: Pick<MachineAccount, "identity" | "provider">,
  nowMs: number,
): SpendReading | null {
  const cap = capOf(account);
  if (cap === null) return null;
  const day = capDay(nowMs, cap.zone);
  const spend = daySpend(account.identity, day);
  return {
    day,
    zone: cap.zone,
    capMicros: cap.daily,
    perRunMicros: cap.perRun,
    spentMicros: spend.spentMicros,
    reservedMicros: spend.runningMicros + spend.retainedMicros,
    usedMicros: usedMicros(spend),
    reservationMicros: reservationOf(account, cap),
    resetAt: isoFromMs(nextDayStartMs(nowMs, cap.zone)),
    unknown: spend.unknown,
    unavailable: spend.unavailable,
  };
}

/** The tick's budget reading for the line, preserving unknown totals. */
export function lineSpendCap(reading: SpendReading): LineSpendCap {
  const { capMicros, perRunMicros, day, zone, resetAt, unavailable } = reading;
  return {
    capMicros,
    perRunMicros,
    day,
    zone,
    resetAt,
    unavailable,
    spentMicros: unavailable ? null : reading.spentMicros,
    reservedMicros: unavailable ? null : reading.reservedMicros,
    usedMicros: unavailable ? null : reading.usedMicros,
  };
}

/** Why the cap refuses the next launch; `null` when it covers its reservation, or the account has no cap. */
export function capRefusal(
  reading: SpendReading | null | undefined,
): string | null {
  if (reading === null || reading === undefined) return null;
  if (reading.unavailable)
    return `rate-limited by its spend cap until ${reading.resetAt}: the budget record could not be read, so the ${dollarsText(reading.capMicros)} daily cap on ${reading.day} (${reading.zone}) cannot be checked`;
  const remaining = reading.capMicros - reading.usedMicros;
  if (remaining > 0 && remaining >= reading.reservationMicros) return null;
  return `rate-limited by its spend cap until ${reading.resetAt}: ${dollarsText(reading.usedMicros)} of its ${dollarsText(reading.capMicros)} daily cap is spent or reserved on ${reading.day} (${reading.zone}), and a pass reserves ${dollarsText(reading.reservationMicros)}`;
}

/** The cap's state on a slot report: what the day used, and the cap; empty for an account with none. */
export function capNote(reading: SpendReading | null | undefined): string {
  if (reading === null || reading === undefined) return "";
  const unknown =
    reading.unknown === 0
      ? ""
      : `, ${reading.unknown} pass${reading.unknown === 1 ? "" : "es"} cost unknown`;
  return ` (${dollarsText(reading.usedMicros)} of ${dollarsText(reading.capMicros)} spent or reserved${unknown})`;
}

/** What a launch record is kept under in the budget record: its item, or its pull request. */
export function launchItem(
  record: Pick<LaunchRecord, "item" | "pr">,
): string | null {
  if (record.item !== null) return record.item;
  return record.pr === null ? null : `PR #${record.pr}`;
}

/**
 * Reserve the day's room a launch on a provider account takes, as its record
 * is written, and add it to the slot's reading; nothing for any other
 * account. A flat-rate account's launch reserves nothing, and its row keeps
 * its pass's end. Returns false when a capped account's reservation could
 * not be kept: the launch must not go ahead without it.
 */
export function reserveLaunch(
  slots: {
    account: Pick<MachineAccount, "identity" | "provider">;
    spend?: SpendReading | null;
  },
  record: Pick<LaunchRecord, "id" | "action" | "item" | "pr" | "repo">,
  nowMs: number,
): boolean {
  const provider = slots.account.provider;
  if (provider === undefined) return true;
  const cap = capOf(slots.account);
  const reserved =
    cap === null
      ? 0
      : (slots.spend?.reservationMicros ?? reservationOf(slots.account, cap));
  const written = reservePass({
    launch: record.id,
    account: slots.account.identity,
    provider: provider.provider,
    stage: stageOperation(record.action),
    item: launchItem(record),
    repository: record.repo.toLowerCase(),
    reservedMicros: reserved,
    zone: cap?.zone ?? "UTC",
    at: nowMs,
    ...(cap === null ? {} : { capMicros: cap.daily }),
  });
  if (slots.spend !== null && slots.spend !== undefined) {
    slots.spend.usedMicros += reserved;
    slots.spend.reservedMicros += reserved;
    // A reservation that was not kept leaves the day unknown: the cap refuses the account's next launch this tick.
    if (!written && cap !== null) slots.spend.unavailable = true;
  }
  return written || cap === null;
}

/** Give back the reservation of a provider account's launch that is not going ahead. */
export function giveBackLaunch(
  record: Pick<LaunchRecord, "id" | "provider">,
): void {
  if (record.provider !== undefined) givePassBack(record.id);
}
