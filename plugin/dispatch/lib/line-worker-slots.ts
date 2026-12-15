import { readActiveLeases } from "../../worker/leases.ts";
import type { LineAccount } from "./dashboard-contract.ts";

/** The account rows with the current worker leases, read without reaping them. */
export function withWorkerSlots(
  accounts: LineAccount[],
  workerRoot?: string,
): LineAccount[] {
  if (accounts.length === 0) return accounts;
  const leases = readActiveLeases(workerRoot, false);
  return accounts.map(
    ({ workerHeld: _held, workerLeasesUnread: _unread, ...account }) => ({
      ...account,
      dispatchHeld: account.held,
      ...(leases.unreadable === undefined
        ? { workerHeld: leases.byAccount.get(account.name) ?? 0 }
        : { workerLeasesUnread: "worker leases could not be read" }),
    }),
  );
}
