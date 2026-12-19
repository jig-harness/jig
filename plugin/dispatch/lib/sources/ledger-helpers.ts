import {
  type BlockedStop,
  rearmableStop,
  type RearmStop,
} from "../rearm-binding.ts";
import {
  heartbeatLapsed,
  takeoverAdmittedAt,
} from "../../../skills/drive-pr/scripts/lib/ledger-window.ts";
import type { Ledger } from "../../../skills/drive-pr/scripts/lib/state/ledger.ts";
import type { ResolutionReceipt } from "../../../skills/drive-pr/scripts/lib/state/resolution-receipt.ts";
import type { ParkReading } from "./park-reading.ts";

export type { RearmStop } from "../rearm-binding.ts";

/**
 * The re-arm target that a ledger's terminal state permits, if any: a
 * running ledger no person stopped is one too where this host shows its
 * driver gone (`presence`), or where its heartbeat is past its lease window
 * at `nowMs` and this host does not show that driver alive; and one a request
 * waits on where neither holds yet (`BlockedStop`), which says when it would.
 */
export function rearmStopOf(
  ledger: Ledger,
  comment: number,
  presence: { gone: boolean; alive?: true; why: string } | null = null,
  staleConverged = false,
  nowMs?: number,
): RearmStop | BlockedStop | null {
  const stop = { comment, generation: ledger.generation };
  if (rearmableStop(ledger, staleConverged)) return stop;
  const running =
    presence !== null &&
    ledger.driver.state === "running" &&
    ledger.driver.personStop === undefined;
  if (!running) return null;
  if (presence.gone) return stop;
  if (nowMs === undefined || presence.alive === true)
    return { ...stop, blocked: presence.why };
  return heartbeatLapsed(ledger.driver, nowMs)
    ? stop
    : {
        ...stop,
        blocked: `${presence.why}; it may have died, and if its heartbeat does not move it counts as dead from ${takeoverAdmittedAt(ledger.driver)}`,
      };
}

/** Receipts observed while reading a park, excluding an unreadable park. */
export function observedParkReceipts(
  park: ParkReading | undefined,
): readonly ResolutionReceipt[] {
  return park !== undefined && "unreadable" in park === false
    ? (park.observedReceipts ?? [])
    : [];
}
