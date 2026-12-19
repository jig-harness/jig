/**
 * Subscription account usage telemetry read through the agent-harness
 * interface (`plugin/shared/agent-harness/`).
 *
 * A harness declaring `capabilities.quotaWindows` supplies `readQuotaWindows`
 * over the account's configured `configDir`. A shared account whose harness
 * has no local quota-window source yet is flagged unread on the line and
 * admitted up to `max_per_account`.
 */
import { harnessNamed } from "../../shared/agent-harness/index.ts";
import type { LiveQuotaReading } from "../../shared/agent-harness/port.ts";
import { isoFromMs } from "../../shared/time.ts";
import {
  isSharedAccount,
  missingReserveWindows,
  missingWindowsReason,
} from "./account-reserve.ts";
import type { LineUsage, LineUsageWindow } from "./dashboard-contract.ts";
import type { MachineAccount } from "./machine-config.ts";
import { displayUsageWindow } from "../../shared/machine-file/usage-display.ts";

/** Read live quota windows for a subscription account whose harness supplies them; `null` when unsupported. */
export function readSubscriptionUsage(
  account: Pick<MachineAccount, "vendor" | "configDir" | "provider">,
): LiveQuotaReading | null {
  if (account.provider !== undefined) return null;
  const harness = harnessNamed(account.vendor);
  if (
    harness === null ||
    harness.capabilities.quotaWindows !== true ||
    harness.readQuotaWindows === undefined
  )
    return null;
  return harness.readQuotaWindows(account.configDir);
}

/** Build `LineUsage` for a subscription account, including unread states on shared accounts. */
export function subscriptionLineUsage(
  account: Pick<
    MachineAccount,
    | "name"
    | "vendor"
    | "configDir"
    | "provider"
    | "outsideConsumers"
    | "reserve"
  >,
  nowMs: number,
): LineUsage | null {
  if (account.provider !== undefined) return null;
  const harness = harnessNamed(account.vendor);
  const shared = isSharedAccount(account);
  if (harness === null) return null;

  if (
    harness.capabilities.quotaWindows !== true ||
    harness.readQuotaWindows === undefined
  ) {
    if (!shared) return null;
    const reason = `${harness.label} usage telemetry is not available to read; admitted up to max_per_account`;
    return {
      readAt: null,
      windows: [],
      failure: { at: isoFromMs(nowMs), code: "unread", reason },
      unread: reason,
    };
  }

  const reading = harness.readQuotaWindows(account.configDir);
  if (!reading.ok) {
    // A read that failed says the account's windows are unknown; only a
    // harness with no quota-window source at all is unmetered.
    return {
      readAt: null,
      windows: [],
      failure: { at: isoFromMs(nowMs), code: "unread", reason: reading.reason },
      unread: reading.reason,
    };
  }

  const windows: LineUsageWindow[] = reading.windows.map((w) => {
    const reservePct =
      account.reserve?.[w.name as keyof NonNullable<typeof account.reserve>];
    const displayed = displayUsageWindow(w, nowMs);
    const reserved =
      displayed.percent !== null &&
      reservePct !== undefined &&
      displayed.status !== "rate-limited" &&
      displayed.percent >= 100 - reservePct;
    return {
      ...displayed,
      status: reserved ? "reserved" : displayed.status,
      ...(reservePct === undefined ? {} : { reserve: reservePct }),
    };
  });

  const missing = shared
    ? missingReserveWindows(account.reserve, reading.windows)
    : [];
  return {
    readAt: reading.readAt,
    windows,
    failure: null,
    ...(missing.length === 0 ? {} : { unread: missingWindowsReason(missing) }),
  };
}
