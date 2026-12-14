/**
 * The host's side of its hub leases between launches
 * ([design/control-plane.md § Claims and leases](../../../design/control-plane.md#claims-and-leases)):
 * one batched `renew` of every lease it still holds, at each dispatcher
 * tick and each change-probe cycle, so a 5-minute lease survives four missed
 * renewals; the end of each grant whose launch record has ended or gone;
 * and the claims the first `hello` after an outage replays.
 *
 * A host that holds no lease makes no call.
 */
import type { HubClaims, HubLease } from "./claim-session.ts";
import { dropLease, type HeldLease, heldLeases } from "./leases.ts";

/** The most claims one `hello` replays (`plugin/hub/core/claim-wire.ts`). */
export const REPLAY_LIMIT = 100;

/** Whether a launch record still runs, or waits to: its grant is kept. */
export type ActiveRecord = (record: string) => boolean;

/** What one renewal cycle did, for the tick's receipt. */
export interface RenewSummary {
  renewed: number;
  /** Leases the hub no longer held for this host, forgotten. */
  lost: number;
  /** Grants ended because their launch record has ended or gone. */
  ended: number;
  /** Why the hub did not answer the cycle, which then renewed nothing more. */
  unreachable?: string;
}

function finished(lease: HeldLease, active: ActiveRecord | undefined): boolean {
  return active !== undefined && lease.record !== null && !active(lease.record);
}

/**
 * Renew every lease `root`'s book holds through `hub`, ending first the
 * grants of the launches `active` says have ended (the change probe, which
 * reads no launch records, renews them all). A lease the hub answers lost is
 * forgotten; one whose renewal did not settle is kept for the next cycle.
 */
export async function renewHeld(
  hub: HubClaims,
  root: string,
  active?: ActiveRecord,
): Promise<RenewSummary> {
  const summary: RenewSummary = { renewed: 0, lost: 0, ended: 0 };
  const leases = heldLeases(root);
  if (leases.length === 0) return summary;
  const live: HeldLease[] = [];
  for (const lease of leases) {
    if (!finished(lease, active)) {
      live.push(lease);
      continue;
    }
    const ended = await hub.end(lease, { state: "ended" });
    if (ended.kind === "unreachable") {
      summary.unreachable = ended.reason;
      return summary;
    }
    dropLease(root, lease);
    summary.ended++;
  }
  if (live.length === 0) return summary;
  const results = await hub.renew(live);
  if (results === null) {
    summary.unreachable =
      hub.unreachableReason() ?? "the hub did not answer the renewal";
    return summary;
  }
  for (const [index, lease] of live.entries()) {
    const result = results[index];
    if (result === "renewed") summary.renewed++;
    else if (result === "lost") {
      dropLease(root, lease);
      summary.lost++;
    }
  }
  return summary;
}

/**
 * The claims a `hello` replays after the hub was unreachable: every kept
 * lease whose launch still runs, at most `REPLAY_LIMIT`, as the wire names
 * them. The hub restores only those the forge's or the tracker's own claim
 * backs; the rest are answered lost at the next renewal and forgotten.
 */
export function replayed(
  root: string,
  active?: ActiveRecord,
): Record<string, unknown>[] {
  return heldLeases(root)
    .filter((lease) => !finished(lease, active))
    .slice(0, REPLAY_LIMIT)
    .map(wire);
}

function wire(lease: HubLease): Record<string, unknown> {
  return {
    repository: lease.repository,
    stage: lease.stage,
    ...(lease.stage === "pickup" ? { item: lease.item } : { pr: lease.pr }),
    attempt: lease.attempt,
  };
}
