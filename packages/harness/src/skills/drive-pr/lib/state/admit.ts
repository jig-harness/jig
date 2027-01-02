import {
  acquireIdentifiedTreeGuardNow,
  acquireSessionlessTreeGuardNow,
  assertLeaseUnchanged,
  assertNoForeignDriveNow,
  claimLease,
  type Lease,
} from "./lease.ts";
import type { StateStore } from "./store.ts";

/**
 * Exhaustive set of mutating `drive-state` commands gated by the per-PR and
 * per-working-tree lease admission fence. `handoff`, `lease`, `clear-lease`,
 * and pure read commands are intentionally excluded.
 */
const LEASED_COMMANDS: ReadonlySet<string> = new Set([
  "bump-round",
  "bump-attempt",
  "refund-attempt",
  "stamp-held",
  "set-verified",
  "set-ci-hold",
  "set-reflected",
  "record-paths",
  "set-escalated",
  "park",
  "park-churn",
  "clear-churn-evidence-lost",
  "park-budget",
  "park-verified-finding",
  "admit-answer",
  "unpark",
  "record-decision",
  "claim-advisory-repair",
  "reverse-decision",
  "record-event",
  "rule",
  "record-ladder",
  "record-grounds",
  "record-summary-answer",
  "hold",
  "claim-held",
  "unclaim-held",
  "restore-held",
  "release-held",
  "phase",
  "progress",
  "quota-park",
  "takeover",
  "seed-ledger",
  "deadline-retries",
  "transport-retries",
  "grant-rounds",
  "set-targeted-checks",
  "reset",
  "claim-ready-mark",
  "renew-ready-mark",
  "commit-ready-mark",
  "release-ready-mark",
]);

/** Claim the session/tree leases for a mutating command and arm `store`'s fence. */
export async function admitAndFenceStore(
  store: StateStore,
  pr: string,
  cmd: string,
): Promise<Lease | null> {
  if (!LEASED_COMMANDS.has(cmd)) return null;
  const admission = await claimLease(store.stateDir, pr, cmd);
  if (admission.lease !== null && admission.treeLease !== null) {
    const { lease: admitted, treeLease: admittedTree } = admission;
    store.setFence(async () => {
      assertLeaseUnchanged(store.stateDir, pr, admitted);
      store.setExtraLock(
        await acquireIdentifiedTreeGuardNow(
          store.stateDir,
          admitted.actor,
          admittedTree,
        ),
      );
    });
  } else {
    store.setFence(async () => {
      await assertNoForeignDriveNow(store.stateDir, pr);
      store.setExtraLock(await acquireSessionlessTreeGuardNow(store.stateDir));
    });
  }
  return admission.lease;
}
