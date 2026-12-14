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

/** Claims `item`'s pickup for launch record `record`: why it must wait, or `null` when it may open its workspace. */
export type PickupClaimer = (
  item: string,
  record: string,
) => Promise<string | null>;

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
  return async (item, record) => {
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
    if (!answer.ok)
      return `the item's pickup could not be claimed: ${answer.failure.reason}`;
    const claim = answer.value;
    if (claim.kind === "holds") return null;
    if (claim.kind === "held") {
      const says = claim.by.says;
      const host = says.ok ? says.value.host : null;
      return `${host === null ? "another host" : `host ${host}`} holds the item's pickup`;
    }
    return "the item's pickup claim does not hold";
  };
}
