import { defaultWorkerStateRoot } from "../../shared/worker-leases.ts";
import { workerSlotsOn } from "./accounts.ts";
import type { LineAccount } from "./dashboard-contract.ts";

/**
 * A stored line's account rows with the worker leases read again (without
 * reaping them), so a line read between ticks shows the leases taken since
 * it was written. The unreadable reason the read gave is carried, not
 * dropped.
 */
export function withWorkerSlots(
  accounts: LineAccount[],
  workerRoot?: string,
): LineAccount[] {
  if (accounts.length === 0) return accounts;
  const leases = workerSlotsOn(workerRoot ?? defaultWorkerStateRoot());
  return accounts.map(
    ({ workerHeld: _held, workerLeasesUnread: _unread, ...account }) => ({
      ...account,
      dispatchHeld: account.held,
      ...(leases.unreadable === undefined
        ? { workerHeld: leases.byAccount.get(account.name) ?? 0 }
        : { workerLeasesUnread: leases.unreadable }),
    }),
  );
}
