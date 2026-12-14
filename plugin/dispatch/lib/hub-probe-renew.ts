/**
 * The change probe's renewal of the hub leases this host holds, for
 * `records.shared: hub`: one batched `renew` per probe cycle, beside the
 * tick's, so a lease outlives several missed probes and lapses only when the
 * host has stopped calling
 * ([design/control-plane.md § The host protocol](../../../design/control-plane.md#the-host-protocol)).
 *
 * The probe reads no launch records, so it renews every lease kept; the
 * tick ends those whose launch has ended. Its calls are ordinary calls,
 * within the same 10-second budget a tick has, with the host credential, in
 * the probe's own process.
 */
import { hubCaller, hubClaims } from "../../hub/host/claim-session.ts";
import { readHubCredentials } from "../../hub/host/credentials.ts";
import { heldLeases } from "../../hub/host/leases.ts";
import { type RenewSummary, renewHeld } from "../../hub/host/renew.ts";
import { stateRoot } from "../receipts.ts";
import type { MachineConfig } from "./machine-config.ts";

/** The probe's budget for ordinary hub calls, as a tick's. */
const PROBE_BUDGET_MS = 10_000;

/**
 * Renew the kept hub leases; `null` when the machine renews none here (no
 * hub medium, no lease). A credential that does not read, or names another
 * hub, renews nothing and says why.
 */
export async function renewFromProbe(
  machine: Pick<MachineConfig, "hub" | "sharedRecords">,
  root: string = stateRoot(),
): Promise<RenewSummary | null> {
  if (machine.sharedRecords !== "hub" || machine.hub === undefined) return null;
  const fingerprint = machine.hub.fingerprint;
  if (heldLeases(root, fingerprint).length === 0) return null;
  const credentials = readHubCredentials();
  const unusable = !credentials.ok
    ? `the hub credential does not read: ${credentials.failure.reason}`
    : credentials.value === null ||
        credentials.value.url !== machine.hub.url ||
        credentials.value.fingerprint !== machine.hub.fingerprint
      ? "no hub credential names this machine's hub"
      : null;
  if (unusable !== null || !credentials.ok || credentials.value === null)
    return {
      renewed: 0,
      lost: 0,
      ended: 0,
      unsettled: 0,
      unreachable: unusable ?? "no hub credential",
    };
  let spent = 0;
  const session = hubClaims(
    hubCaller(machine.hub, credentials.value.credential),
    {
      left: () => PROBE_BUDGET_MS - spent,
      spend: (ms) => {
        spent += ms;
      },
    },
  );
  return renewHeld(session, root, undefined, fingerprint);
}
