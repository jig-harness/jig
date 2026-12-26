// Scope: what a start checks before its recovery, and the proof that the next
// start of a paused Hub would pass these checks and its recovery.
import type { HubClock } from "../core/clock.ts";
import type { RecoveryFence } from "../recovery-log/port.ts";
import { databaseOf } from "../storage/database.ts";
import { requireRoomFor } from "../storage/room.ts";
import { loadRelay, measurePackage } from "./artifacts.ts";
import type { Config } from "./config.ts";
import { checked, checkedAsync, diagnostic, Refusal } from "./failure.ts";
import { holdFullStart, reportPause } from "./pause-watch.ts";
import { logFiles, proveRecovery, type RecoveryChecks } from "./recovery.ts";
import type { Logger } from "./recovery-connection.ts";

// Starting never creates a database, and it never adopts one that provisioning
// did not finish: the operator provisions again, which completes it.
export async function requireProvisioned(storage: Config["storage"]) {
  const database = checked("storage-unavailable", () => databaseOf(storage));
  if (await checkedAsync("storage-unavailable", database.isCopy))
    throw Refusal.restore();
  if (!(await checkedAsync("storage-unavailable", database.isProvisioned)))
    throw new Refusal("unprovisioned-database");
  // Refuse a foreign or damaged database before the anchor's fence moves.
  await checkedAsync("storage-unavailable", database.verify);
}

/** The digest of the installed package, which must be the configured one. */
export function requirePackage(expected: string): string {
  const digest = checked("package-incompatible", measurePackage);
  if (digest !== expected) throw new Refusal("package-incompatible");
  return digest;
}

export const requireRelay = (config: Config) =>
  checked("relay-incompatible", () =>
    loadRelay(config.relayPath, config.expectedRelayDigest),
  );

/** Wait before a start that failed with `error` ends, when a disk is full. */
export const holdStart = (
  error: unknown,
  { storage, recovery }: Config,
  clock: HubClock,
  startedAtMs: number,
  logger: Logger,
): Promise<void> =>
  holdFullStart(error, {
    clock,
    startedAtMs,
    requireRoom: () =>
      requireRoomFor([storage.databasePath, ...logFiles(recovery)]),
    onReport(report, problem) {
      reportPause(logger)(report, problem);
      console.error(
        `${diagnostic(error)}\nThe disk is full. This start waits until it has run for 20 minutes, so that its service manager does not give up on it, and then ends. Free space and restart it to go on earlier.`,
      );
    },
  });

/** Prove that a start with this configuration would come through everything it
 * checks before it first changes something. The addresses are still ours. */
export async function proveStart(
  config: Config,
  storage: Config["storage"],
  clock: HubClock,
  logger: Logger,
  fence: RecoveryFence,
  checks: RecoveryChecks,
): Promise<void> {
  await requireProvisioned(storage);
  requirePackage(config.expectedPackageDigest);
  requireRelay(config);
  await proveRecovery(config.recovery, storage, clock, logger, fence, checks);
}
