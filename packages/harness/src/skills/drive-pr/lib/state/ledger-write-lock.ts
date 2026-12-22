/** Serialize local ledger payload construction through verified forge publication. */
import { duringShutdown } from "../../../../../../../plugin/shared/cleanup.ts";
import { createLock, lockHeartbeatMs } from "./lock.ts";

/**
 * Run `write` holding PR `pr`'s ledger lock. One that shutdown overtakes
 * still runs its commands to the end: cut off between two of them it would
 * hold the lock the driver's own last write needs.
 */
export async function withLedgerWriteLock<T>(
  stateDir: string,
  pr: string,
  write: () => Promise<T>,
): Promise<T> {
  using lock = createLock(
    stateDir,
    `ledger-mirror-${BigInt(pr).toString()}`,
    "ledger",
    pr,
  );
  await lock.acquire();
  const heartbeat = setInterval(() => lock.touch(), lockHeartbeatMs());
  try {
    return await duringShutdown(write);
  } finally {
    clearInterval(heartbeat);
  }
}
