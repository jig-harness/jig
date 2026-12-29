import { formatWallBlock } from "../account-reserve.ts";
import { type Slots, workerSlotsHeld } from "../accounts.ts";

/**
 * Check whether an account's wall or worker-lease state closed admission while
 * a workspace was opening. Returns the wait reason, or `null` when the account
 * still has room.
 */
export function accountWaitWhileOpening(
  takeover: boolean,
  slots: Slots,
): string | null {
  const name = slots.account.name;
  if (slots.wallUnrecorded)
    return `${name} ended on a wall that was not recorded while the workspace opened`;
  if (slots.wall !== null)
    return `${name} was ${formatWallBlock(slots.wall)} while the workspace opened`;
  if (slots.workerLeasesUnread !== undefined)
    return `${name}: worker leases could not be read while the workspace opened (${slots.workerLeasesUnread})`;
  // A takeover shares the slot of the driver it replaces, which `held` already counts.
  const used = slots.held + workerSlotsHeld(slots);
  const over = takeover
    ? used > slots.account.maxPerAccount
    : used >= slots.account.maxPerAccount;
  return over
    ? `${name} was filled by worker leases while the workspace opened`
    : null;
}

/**
 * Publish-then-verify against `jig worker`: a worker admits itself from the
 * dispatch records it read before taking its lease, and a dispatch launch
 * from the leases it read before writing its record, so with one slot left
 * both can start. After the record is written the leases are read again; a
 * worker that took the slot in between shows now, and the record is given
 * back (the worker runs the same check against the record). Returns why the
 * launch must wait, or `null` when the account still has room.
 */
export function workerOverfillAfterHold(
  refresh: () => void,
  slots: Slots,
): string | null {
  refresh();
  const name = slots.account.name;
  if (slots.workerLeasesUnread !== undefined)
    return `${name}: worker leases could not be read after the slot was held (${slots.workerLeasesUnread})`;
  return slots.held + workerSlotsHeld(slots) > slots.account.maxPerAccount
    ? `${name} was filled by a worker lease while the slot was held`
    : null;
}
