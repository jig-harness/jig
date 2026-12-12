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
import { isMapping } from "../../shared/config-layers.ts";
import { ok } from "../../shared/outcome.ts";
import { isoFromMs, parseMs } from "../../shared/time.ts";
import type { MachineAccount } from "./machine-config.ts";
import { type Checked, invalid, only } from "./machine-values.ts";
import type { Wall } from "./walls.ts";

const RESERVE_WINDOWS = ["short", "weekly", "rolling", "monthly"] as const;

export type ReserveWindowName = (typeof RESERVE_WINDOWS)[number];

/** Reserved free percentage (`0 < n <= 100`) by window name. */
export type AccountReserve = Partial<Record<ReserveWindowName, number>>;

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

/** Parse `accounts[].outside_consumers`: optional list of distinct non-empty names (`null` or empty clears). */
export function outsideConsumers(
  value: unknown,
  where: string,
): Checked<string[] | undefined> {
  if (value === undefined || value === null) return ok(undefined);
  if (!Array.isArray(value))
    return invalid(`${where} must be a list of outside consumer names`);
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const entry = value[i];
    if (typeof entry !== "string")
      return invalid(`${where}[${i}] must be a non-empty string`);
    const trimmed = entry.trim();
    if (trimmed === "" || /\p{Cc}/u.test(trimmed))
      return invalid(
        `${where}[${i}] must be a single-line non-empty consumer name`,
      );
    const key = trimmed.toLowerCase();
    if (seen.has(key))
      return invalid(
        `${where} lists outside consumer ${trimmed} more than once`,
      );
    seen.add(key);
    out.push(trimmed);
  }
  return ok(out.length === 0 ? undefined : out);
}

/** Parse `accounts[].reserve`: mapping of window name to reserved free percentage `(0, 100]`, or `null` to clear. */
export function accountReserve(
  value: unknown,
  where: string,
): Checked<AccountReserve | undefined> {
  if (value === undefined || value === null) return ok(undefined);
  if (!isMapping(value))
    return invalid(
      `${where} must be a mapping of window name (${RESERVE_WINDOWS.join(", ")}) to reserved free percent`,
    );
  const known = only(value, [...RESERVE_WINDOWS], where);
  if (!known.ok) return known;
  const out: AccountReserve = {};
  let count = 0;
  for (const name of RESERVE_WINDOWS) {
    const raw = value[name];
    if (raw === undefined || raw === null) continue;
    if (
      typeof raw !== "number" ||
      !Number.isFinite(raw) ||
      raw <= 0 ||
      raw > 100
    )
      return invalid(
        `${where}.${name} must be a number above 0 and at most 100 (percent kept free)`,
      );
    out[name] = raw;
    count++;
  }
  if (count === 0)
    return invalid(
      `${where} must reserve at least one window (${RESERVE_WINDOWS.join(", ")}), or be omitted/null`,
    );
  return ok(out);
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
