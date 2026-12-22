/**
 * How long a running drive ledger's heartbeat may go unrenewed before its
 * driver counts as dead and another clone may take the drive over.
 *
 * A driver that beats on its own timer declares its beat in the ledger
 * (`driver.beatSeconds`), so its silence means something within minutes: it
 * is past the lease window after `LEDGER_TAKEOVER_BEATS` beats. A ledger
 * that declares none was written by a release that renews its heartbeat only
 * between waits, or by a driver that kept its locks as it ended, and keeps
 * the long window (`stallThresholdMs`). The window a live lock's missing
 * progress reads as `WEDGED` after is that long one, whatever the ledger
 * declares.
 */
import {
  LEDGER_BEAT_SECONDS,
  LEDGER_TAKEOVER_BEATS,
} from "../../../../../../plugin/shared/liveness.ts";
import { stallThresholdMs } from "./doctor.ts";

/**
 * The lease window of a record that declares `beatSeconds`. Never shorter
 * than this release's own beat allows, so a damaged value cannot make a live
 * driver read as dead; never longer than the long window; and the long
 * window for a value that is no whole number of seconds above zero.
 */
export function beatWindowMs(
  beatSeconds: unknown,
  long = stallThresholdMs(),
): number {
  if (
    typeof beatSeconds !== "number" ||
    !Number.isSafeInteger(beatSeconds) ||
    beatSeconds <= 0
  )
    return long;
  const beat = Math.max(beatSeconds, LEDGER_BEAT_SECONDS);
  return Math.min(beat * LEDGER_TAKEOVER_BEATS * 1000, long);
}
