/** Persist the concrete condition that made the driver stop at exit 4. */
import { DRIVE_EXIT } from "../status/terminal-states.ts";
import { recordProbeStop } from "../status/probe-stop.ts";
import { driverRuntime } from "./runtime.ts";
import type { RecoveryReadFailure } from "../cancelled-recovery-reads.ts";

export function recordNotSettledStop(state: string, reason: string): void {
  driverRuntime.stopProbe = recordProbeStop(DRIVE_EXIT.NOT_SETTLED, {
    state,
    reason,
  });
}

/** A cancelled-CI recovery retried its forge read but still could not establish the head. */
export function recordCancelledCiRecoveryStop(
  recovery: RecoveryReadFailure,
): void {
  recordNotSettledStop(
    "CANCELLED_CI_RECOVERY_READ_FAILED",
    `cancelled-CI recovery ${recovery.read} read failed (${recovery.class}) after its retry: ${recovery.reason}`,
  );
}
