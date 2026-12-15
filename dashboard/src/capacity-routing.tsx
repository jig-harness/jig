/**
 * How an account is routed to: the primary state in tight word pills, so the
 * comparison matrix lines up across accounts, and the metadata behind it in
 * the page's one account disclosure, which stays in the DOM text.
 *
 * The pills never rest on colour: each keeps its word. A narrowed list says
 * what it leaves out, so "pickup, rearm" is never mistaken for the whole
 * line's stages.
 */
import type { LineAccount } from "../../plugin/dispatch/lib/dashboard-contract.ts";
import { excludedStages, weightRecorded } from "./capacity-overview.ts";
import { capacityTime } from "./capacity-quota.tsx";
import { GutterFold } from "./gutter.tsx";
import { admitted, type Clock, wallIsUp } from "./view.ts";

/** A word no list recorded is unknown, never empty: only an empty list says none. */
function listed(values: readonly string[]): string {
  return values.length === 0 ? "none" : values.join(", ");
}

/** The state that holds the account out before any quota, and why. */
function heldOut(
  account: LineAccount,
  clock: Clock,
): { state: string; reason: string } | null {
  const { wall, wallUnrecorded, notAdmitted, weight } = account;
  if (wall !== null && wallIsUp(account, clock.nowMs))
    return {
      state: "walled",
      reason: `Lifts ${capacityTime(wall.resetAt, clock)} · ${wall.source}`,
    };
  if (wallUnrecorded)
    return {
      state: "wall not recorded",
      reason:
        "A launch ended behind it, so no launch is admitted until it is cleared.",
    };
  if (!admitted(account, clock.nowMs))
    return {
      state: "not admitted",
      reason: notAdmitted ?? weight?.reason ?? "no routing weight recorded",
    };
  return null;
}

/** The pills of the account's primary routing state. */
function Pills({ account, clock }: { account: LineAccount; clock: Clock }) {
  const excluded = excludedStages(account);
  const held = heldOut(account, clock);
  return (
    <div className="capacityPills">
      <span className="capacityPill">
        <span className="capacityPillKey">stages:</span>{" "}
        {account.stages === undefined ? "all stages" : listed(account.stages)}
      </span>
      {excluded.length === 0 ? null : (
        <span className="capacityPill capacityPillQuiet">
          <span className="capacityPillKey">excluded:</span> {listed(excluded)}
        </span>
      )}
      {account.tiers === undefined ? null : (
        <span className="capacityPill">
          <span className="capacityPillKey">tiers:</span>{" "}
          {listed(account.tiers)}
        </span>
      )}
      <span className="capacityPill">
        {account.workerRoles === undefined ? (
          "worker roles unknown"
        ) : account.workerRoles.length === 0 ? (
          "no worker roles"
        ) : (
          <>
            <span className="capacityPillKey">worker:</span>{" "}
            {listed(account.workerRoles)}
          </>
        )}
      </span>
      <span className="capacityPill">
        <span className="capacityPillKey">weight</span>{" "}
        {weightRecorded(account)
          ? String(account.weight?.effective)
          : "unknown"}
      </span>
      {held === null ? null : (
        <span className="capacityState blocked">{held.state}</span>
      )}
    </div>
  );
}

/** The metadata behind the pills: the harness, the provider, outside consumers and the weight's detail. */
function Details({ account, clock }: { account: LineAccount; clock: Clock }) {
  const { provider, vendor, weight, harness, outsideConsumers } = account;
  const held = heldOut(account, clock);
  return (
    <dl className="capacityDetails">
      <div>
        <dt>{provider === undefined ? "Vendor" : "Provider"}</dt>
        <dd>{provider ?? vendor}</dd>
      </div>
      <div>
        <dt>Harness</dt>
        <dd>{harness ?? "Unknown"}</dd>
      </div>
      <div>
        <dt>Routing weight</dt>
        <dd>
          {weight === undefined
            ? "Unknown"
            : `${weight.configured ?? "Unknown"} → ${weight.effective} effective`}
        </dd>
      </div>
      <div className="capacityOutside">
        <dt>Outside consumers</dt>
        <dd>
          {outsideConsumers === undefined
            ? "None declared"
            : listed(outsideConsumers)}
        </dd>
      </div>
      {held === null ? null : (
        <div className="capacityOutside">
          <dt>{held.state}</dt>
          <dd>{held.reason}</dd>
        </div>
      )}
    </dl>
  );
}

export function CapacityRouting({
  account,
  clock,
}: {
  account: LineAccount;
  clock: Clock;
}) {
  return (
    <div className="capacityRouting">
      <Pills account={account} clock={clock} />
      <GutterFold
        className="capacityRoutingFold"
        label={`${account.name} routing detail`}
        head={<h4>Routing detail</h4>}
        keepMounted
      >
        <Details account={account} clock={clock} />
      </GutterFold>
    </div>
  );
}
