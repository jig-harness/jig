import { rearmableStop, type RearmStop } from "../rearm-binding.ts";
import type { Ledger } from "../../../skills/drive-pr/scripts/lib/state/ledger.ts";
import type { ResolutionReceipt } from "../../../skills/drive-pr/scripts/lib/state/resolution-receipt.ts";
import type { ParkReading } from "./park-reading.ts";

export type { RearmStop } from "../rearm-binding.ts";

/**
 * The re-arm target that a ledger's terminal state permits, if any: a
 * running ledger no person stopped is one too where this host shows its
 * driver gone (`presence`).
 */
export function rearmStopOf(
  ledger: Ledger,
  comment: number,
  presence: { gone: boolean } | null = null,
): RearmStop | null {
  const died =
    presence?.gone === true &&
    ledger.driver.state === "running" &&
    ledger.driver.personStop === undefined;
  return died || rearmableStop(ledger)
    ? { comment, generation: ledger.generation }
    : null;
}

/** Receipts observed while reading a park, excluding an unreadable park. */
export function observedParkReceipts(
  park: ParkReading | undefined,
): readonly ResolutionReceipt[] {
  return park !== undefined && "unreadable" in park === false
    ? (park.observedReceipts ?? [])
    : [];
}
