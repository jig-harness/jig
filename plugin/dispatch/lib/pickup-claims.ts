/**
 * The hub claim on a pickup's work key, made before a pickup opens its
 * workspace, for a repository more than one host dispatches
 * ([design/control-plane.md § Claims and leases](../../../design/control-plane.md#claims-and-leases)).
 *
 * Only a repository the machine file lists in `records.pickup_claims`, with
 * `records.shared: hub`, asks: a repository one host dispatches makes no
 * extra call. The claim makes two hosts less likely to open a workspace for
 * one item; the tracker's claim inside `do-item` stays the fence, and the
 * dispatcher's double-claim watch its backstop. When the hub does not
 * answer, the claim goes to the forge medium, which grants every pickup and
 * writes nothing, so a hub outage never holds a pickup.
 */
import { localWriter } from "../../shared/records/writer.ts";
import type { MachineConfig } from "./machine-config.ts";
import type { SharedContext } from "./shared-launches.ts";

/** A pickup's claim on its items' work keys, taken before its workspace opens. */
export interface PickupReservation {
  /** Why the pickup must wait, or `null` when every claim holds and the workspace may open. */
  readonly wait: string | null;
  /** Release every claim this reservation holds, when nothing was launched under it. */
  release(): Promise<void>;
}

/** Claims `items`' pickups for launch record `record`: why the pickup must wait, and the claims to release if nothing is launched. */
export type PickupClaimer = (
  items: readonly string[],
  record: string,
) => Promise<PickupReservation>;

/** The pickup claimer for `shared`'s repository; absent where the machine file does not opt it in. */
export function pickupClaimer(
  shared: SharedContext,
  machine: Pick<MachineConfig, "sharedRecords" | "pickupClaims">,
): PickupClaimer | undefined {
  if (
    machine.sharedRecords !== "hub" ||
    !machine.pickupClaims.includes(shared.slug.toLowerCase())
  )
    return undefined;
  return async (items, record) => {
    // Every member of a batch is reserved: the hub keys each grant to one
    // item, so a second host could otherwise take another member.
    const held: string[] = [];
    const release = async (): Promise<void> => {
      // A pickup's grant is ended by `release`: the forge writes nothing
      // for it, and the hub ends its grant.
      for (const item of held.splice(0))
        await shared.records.release({ repo: shared.slug, item }, 0);
    };
    for (const item of new Set(items)) {
      const answer = await shared.records.claim(
        { repo: shared.slug, item },
        {
          stage: "pickup",
          item,
          run: "tick",
          action: "pickup",
          record,
          host: shared.host,
          owner: shared.owner,
          writer: localWriter("forge", shared.login),
        },
        shared.rule,
      );
      if (!answer.ok) {
        const why = `the item's pickup could not be claimed: ${answer.failure.reason}`;
        await release();
        return { wait: `item ${item}: ${why}`, release };
      }
      const claim = answer.value;
      if (claim.kind === "holds") {
        held.push(item);
        continue;
      }
      await release();
      if (claim.kind === "held") {
        const says = claim.by.says;
        const host = says.ok ? says.value.host : null;
        return {
          wait: `${host === null ? "another host" : `host ${host}`} holds item ${item}'s pickup`,
          release,
        };
      }
      return { wait: `item ${item}'s pickup claim does not hold`, release };
    }
    return { wait: null, release };
  };
}
