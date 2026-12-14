import { useId } from "react";
import type { LineAccount } from "../../plugin/dispatch/lib/dashboard-contract.ts";
import { capacityTime, QuotaWindows, SpendCap } from "./capacity-quota.tsx";
import { type Clock, wallIsUp } from "./view.ts";

const BILLING: Record<NonNullable<LineAccount["billing"]>, string> = {
  subscription: "Subscription",
  "flat-rate": "Flat rate",
  "pay-per-token": "Pay per token",
};

function list(values: string[] | undefined, fallback: string): string {
  return values === undefined
    ? fallback
    : values.length === 0
      ? "None"
      : values.join(", ");
}

function Routing({ account }: { account: LineAccount }) {
  const { provider, vendor, weight } = account;
  return (
    <dl className="capacityRouting">
      <div>
        <dt>{provider === undefined ? "Vendor" : "Provider"}</dt>
        <dd>{provider ?? vendor}</dd>
      </div>
      <div>
        <dt>Harness</dt>
        <dd>{account.harness ?? "Unknown"}</dd>
      </div>
      <div>
        <dt>Stages</dt>
        <dd>{list(account.stages, "All")}</dd>
      </div>
      <div>
        <dt>Pickup tiers</dt>
        <dd>{list(account.tiers, "All")}</dd>
      </div>
      <div>
        <dt>Routing weight</dt>
        <dd>
          {weight === undefined
            ? "Unknown"
            : `${weight.configured ?? "Unknown"} → ${weight.effective} effective`}
        </dd>
      </div>
      <div>
        <dt>Worker roles</dt>
        <dd>{list(account.workerRoles, "Unknown")}</dd>
      </div>
      <div className="capacityOutside">
        <dt>Outside consumers</dt>
        <dd>{list(account.outsideConsumers, "None declared")}</dd>
      </div>
    </dl>
  );
}

function AccountStatus({
  account,
  clock,
}: {
  account: LineAccount;
  clock: Clock;
}) {
  const { wall, wallUnrecorded, notAdmitted, weight } = account;
  if (wall !== null && wallIsUp(account, clock.nowMs))
    return (
      <p className="capacityNotice">
        <span className="capacityState blocked">Behind a wall</span>
        <span>Lifts {capacityTime(wall.resetAt, clock)}</span>
      </p>
    );
  if (wallUnrecorded)
    return (
      <p className="capacityNotice">
        <span className="capacityState blocked">Wall not recorded</span>
      </p>
    );
  // A weight with no recorded configuration is unknown, not zero: only a
  // configured weight of zero keeps the account out of admission.
  if (notAdmitted != null || weight?.configured === 0)
    return (
      <p className="capacityNotice">
        <span className="capacityState blocked">Not admitted</span>
        <span>{notAdmitted ?? weight?.reason}</span>
      </p>
    );
  return null;
}

function SlotBadge({
  known,
  total,
  cap,
}: {
  known: boolean;
  total: number;
  cap: number;
}) {
  if (!known) return null;
  if (total === 0) return <span className="capacityState quiet">Idle</span>;
  if (total > cap)
    return <span className="capacityState blocked">Over capacity</span>;
  if (total === cap)
    return <span className="capacityState reserved">At cap</span>;
  return null;
}

function SlotOccupancy({ account }: { account: LineAccount }) {
  const dispatch = account.dispatchHeld ?? account.held;
  const worker =
    account.workerLeasesUnread === undefined ? account.workerHeld : undefined;
  const known = worker !== undefined;
  const total = dispatch + (worker ?? 0);
  const basis = Math.max(account.cap, total, 1);
  const idle = known && total === 0;
  const state = idle ? "idle" : known ? "known" : "unknown";
  return (
    <div className={`capacitySlots ${state}`}>
      <div className="capacityGaugeHead">
        <h4>Slots held</h4>
        <span className="capacityValue" aria-hidden="true">
          {dispatch} + {worker ?? "?"} / {account.cap}
        </span>
        <span className="vh">
          {dispatch} dispatcher slots, {worker ?? "unknown"} worker slots,
          capacity {account.cap}
        </span>
      </div>
      <div className="capacityTrack" aria-hidden="true">
        <div className="capacityBar">
          <span
            className="capacitySegment dispatch"
            style={{ width: `${(100 * dispatch) / basis}%` }}
          />
          {worker === undefined ? null : (
            <span
              className="capacitySegment worker striped"
              style={{ width: `${(100 * worker) / basis}%` }}
            />
          )}
        </div>
      </div>
      <div className="capacityGaugeNotes">
        <span className="capacitySlotKey dispatch">Dispatcher</span>
        <span className="capacitySlotKey worker">Worker</span>
        <SlotBadge known={known} total={total} cap={account.cap} />
      </div>
      {known ? null : (
        <p className="capacityNote">
          {account.workerLeasesUnread === undefined
            ? "Worker slots unknown"
            : `Worker leases unreadable. ${account.workerLeasesUnread}`}
        </p>
      )}
    </div>
  );
}

export function CapacityAccount({
  account,
  clock,
}: {
  account: LineAccount;
  clock: Clock;
}) {
  const id = useId();
  return (
    <article className="capacityAccount" aria-labelledby={id}>
      <header className="capacityAccountHead">
        <h3 id={id}>{account.name}</h3>
        <span className="capacityBilling">
          {account.billing === undefined
            ? "Billing unknown"
            : BILLING[account.billing]}
        </span>
        <p className="capacityModel">{account.model ?? "Model unknown"}</p>
      </header>
      <AccountStatus account={account} clock={clock} />
      <SlotOccupancy account={account} />
      <QuotaWindows account={account} clock={clock} />
      {account.spendCap === undefined ? null : (
        <SpendCap reading={account.spendCap} clock={clock} />
      )}
      <Routing account={account} />
    </article>
  );
}
