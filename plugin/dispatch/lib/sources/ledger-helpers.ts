import {
  type BlockedStop,
  rearmableStop,
  type RearmStop,
} from "../rearm-binding.ts";
import type { Ledger } from "../../../skills/drive-pr/scripts/lib/state/ledger.ts";
import type { ResolutionReceipt } from "../../../skills/drive-pr/scripts/lib/state/resolution-receipt.ts";
import type { ParkReading } from "./park-reading.ts";

export type { RearmStop } from "../rearm-binding.ts";

/**
 * The re-arm target that a ledger's terminal state permits, if any: a
 * running ledger no person stopped is one too where this host shows its
 * driver gone (`presence`), and one a request waits on where this host read
 * its driver and could not show it gone (`BlockedStop`).
 */
export function rearmStopOf(
  ledger: Ledger,
  comment: number,
  presence: { gone: boolean; why: string } | null = null,
  staleConverged = false,
): RearmStop | BlockedStop | null {
  const stop = { comment, generation: ledger.generation };
  if (rearmableStop(ledger, staleConverged)) return stop;
  const running =
    presence !== null &&
    ledger.driver.state === "running" &&
    ledger.driver.personStop === undefined;
  if (!running) return null;
  return presence.gone ? stop : { ...stop, blocked: presence.why };
}

/** Receipts observed while reading a park, excluding an unreadable park. */
export function observedParkReceipts(
  park: ParkReading | undefined,
): readonly ResolutionReceipt[] {
  return park !== undefined && "unreadable" in park === false
    ? (park.observedReceipts ?? [])
    : [];
}
