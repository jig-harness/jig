/**
 * Shared accounts and per-window quota reserves (`accounts[].outside_consumers`
 * and `accounts[].reserve` in `dispatch.yaml` and `dispatch.local.yaml`).
 *
 * An account that declares outside consumers or a reserve holds back new
 * launches before its usage reaches `100% - reserve` in any reserved window,
 * and resumes once that window resets. When a shared account, or one with a
 * reserve, has a harness with a local quota-window source and that telemetry
 * cannot be read, admission fails closed by holding the account at its
 * reserve until readable telemetry returns.
 */
import { harnessNamed } from "../../shared/agent-harness/index.ts";
import type { LiveQuotaWindow } from "../../shared/agent-harness/port.ts";
import { isoFromMs, parseMs } from "../../shared/time.ts";
import type { MachineAccount } from "../../shared/machine-file/config.ts";
import {
  type AccountReserve,
  RESERVE_WINDOWS,
  type ReserveWindowName,
} from "../../shared/machine-file/reserve.ts";
import type { Wall } from "./walls.ts";

/** One window whose current usage crossed its declared reserve. */
export interface ReserveBreach {
  window: ReserveWindowName;
  usedPercent: number;
  reservePercent: number;
  thresholdPercent: number;
  resetsAt: string;
}

/** Outcome of evaluating an account's reserve against its current usage reading. */
export interface ReserveEvaluation {
  breaches: ReserveBreach[];
  /** Non-null when a shared account, or one with a reserve, whose harness has a usage source could not be read. */
  unreadHold: string | null;
  /** Wall that holds admission while any breach or unread hold stands; `null` when open. */
  wall: Wall | null;
}

/** Whether `account` declares at least one outside consumer. */
export function isSharedAccount(
  account: Pick<MachineAccount, "outsideConsumers">,
): boolean {
  return (account.outsideConsumers?.length ?? 0) > 0;
}

/** Whether `account` has any declared reserve window. */
export function hasReserve(account: Pick<MachineAccount, "reserve">): boolean {
  return (
    account.reserve !== undefined && Object.keys(account.reserve).length > 0
  );
}

/** Whether `account`'s harness provides a local quota-window usage source. */
function hasLocalUsageSource(
  account: Pick<MachineAccount, "vendor" | "provider">,
): boolean {
  return (
    account.provider === undefined &&
    harnessNamed(account.vendor)?.capabilities.quotaWindows === true
  );
}

function consumerPhrase(consumers: readonly string[] | undefined): string {
  if (consumers === undefined || consumers.length === 0) return "";
  return `shared with ${consumers.join(", ")}`;
}

type ReserveAccount = Pick<
  MachineAccount,
  "name" | "vendor" | "configDir" | "provider" | "outsideConsumers" | "reserve"
>;

function unreadEvaluation(
  account: ReserveAccount,
  reason: string,
  nowMs: number,
  wallBackoffMs: number,
): ReserveEvaluation {
  if (
    (!isSharedAccount(account) && !hasReserve(account)) ||
    !hasLocalUsageSource(account)
  )
    return { breaches: [], unreadHold: null, wall: null };
  const who = consumerPhrase(account.outsideConsumers);
  const source = `usage unread (held at reserve${who === "" ? "" : `, ${who}`}): ${reason}`;
  return {
    breaches: [],
    unreadHold: reason,
    wall: {
      account: account.name,
      vendor: account.vendor,
      configDir: account.configDir,
      resetAt: isoFromMs(nowMs + wallBackoffMs),
      refusal: "reserve",
      since: isoFromMs(nowMs),
      source,
    },
  };
}

/** The reserved windows `windows` says nothing about. */
export function missingReserveWindows(
  reserve: AccountReserve | undefined,
  windows: readonly LiveQuotaWindow[],
): ReserveWindowName[] {
  return RESERVE_WINDOWS.filter(
    (name) =>
      reserve?.[name] !== undefined && !windows.some((w) => w.name === name),
  );
}

/** Why a reading without these reserved windows leaves their usage unread. */
export function missingWindowsReason(
  missing: readonly ReserveWindowName[],
): string {
  return `the newest usage reading carries no ${missing.join(" or ")} window`;
}

function collectBreaches(
  reserve: AccountReserve,
  windows: readonly LiveQuotaWindow[],
  nowMs: number,
): ReserveBreach[] {
  const breaches: ReserveBreach[] = [];
  for (const w of windows) {
    if (!(RESERVE_WINDOWS as readonly string[]).includes(w.name)) continue;
    const windowName = w.name as ReserveWindowName;
    const reservePercent = reserve[windowName];
    if (reservePercent === undefined) continue;
    const resetMs = parseMs(w.resetsAt);
    if (!Number.isFinite(resetMs) || resetMs <= nowMs) continue;
    const thresholdPercent = 100 - reservePercent;
    if (w.status === "rate-limited" || w.percent >= thresholdPercent) {
      breaches.push({
        window: windowName,
        usedPercent: w.percent,
        reservePercent,
        thresholdPercent,
        resetsAt: w.resetsAt,
      });
    }
  }
  return breaches;
}

/**
 * Evaluate `account`'s declared reserve against its current usage windows (or
 * unread reason). Returns every active breach and the wall that holds
 * admission when a breach or fail-closed unread hold applies.
 */
export function evaluateReserve(
  account: ReserveAccount,
  reading:
    | { ok: true; windows: readonly LiveQuotaWindow[] }
    | { ok: false; reason: string }
    | null,
  nowMs: number,
  wallBackoffMs: number,
): ReserveEvaluation {
  if (!isSharedAccount(account) && !hasReserve(account))
    return { breaches: [], unreadHold: null, wall: null };
  if (reading !== null && !reading.ok)
    return unreadEvaluation(account, reading.reason, nowMs, wallBackoffMs);
  if (reading === null || account.reserve === undefined)
    return { breaches: [], unreadHold: null, wall: null };

  const breaches = collectBreaches(account.reserve, reading.windows, nowMs);
  if (breaches.length === 0) {
    const missing = missingReserveWindows(account.reserve, reading.windows);
    return missing.length === 0
      ? { breaches: [], unreadHold: null, wall: null }
      : unreadEvaluation(
          account,
          missingWindowsReason(missing),
          nowMs,
          wallBackoffMs,
        );
  }

  const latestResetMs = Math.max(...breaches.map((b) => parseMs(b.resetsAt)));
  const details = breaches
    .map(
      (b) =>
        `${b.window} reserve ${b.reservePercent}% reached (${b.usedPercent}% used, resets ${b.resetsAt})`,
    )
    .join("; ");
  const who = consumerPhrase(account.outsideConsumers);
  return {
    breaches,
    unreadHold: null,
    wall: {
      account: account.name,
      vendor: account.vendor,
      configDir: account.configDir,
      resetAt: isoFromMs(latestResetMs),
      refusal: "reserve",
      since: isoFromMs(nowMs),
      source: who === "" ? details : `${details}; ${who}`,
    },
  };
}

/**
 * Human-readable wall phrase for admission waits and weight reports.
 * Preserves the exact `walled until <resetAt>` wording for ordinary walls and
 * includes the reserve / outside-consumer detail for reserve and outside-consumer walls.
 */
export function formatWallBlock(wall: Wall): string {
  if (wall.refusal === "reserve" || wall.refusal === "outside-consumer")
    return `walled until ${wall.resetAt}: ${wall.source}`;
  return `walled until ${wall.resetAt}`;
}
