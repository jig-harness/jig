import { useId } from "react";
import type { LineAccount } from "../../plugin/dispatch/lib/dashboard-contract.ts";
import { percentText } from "./capacity-overview.ts";
import { QuotaWindows, SpendCap } from "./capacity-quota.tsx";
import { CapacityRouting } from "./capacity-routing.tsx";
import type { Clock } from "./view.ts";

const BILLING: Record<NonNullable<LineAccount["billing"]>, string> = {
  subscription: "Subscription",
  "flat-rate": "Flat rate",
  "pay-per-token": "Pay per token",
};

/** The one place the slots legend stands, in the Accounts header, so no account repeats it. */
export function SlotLegend() {
  return (
    <span className="capacityLegend">
      <span className="capacitySlotKey dispatch">Dispatcher</span>
      <span className="capacitySlotKey worker">Worker</span>
    </span>
  );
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

/** The slot figure a card reads: `2 + 1 / 6 · 50%`, and `?` for a worker whose lease was not read. */
function slotFigure(
  dispatch: number,
  worker: number | undefined,
  cap: number,
  occupancy: string | null,
): string {
  return `${dispatch} + ${worker ?? "?"} / ${cap}${occupancy === null ? "" : ` · ${occupancy}`}`;
}

/** The same figure a screen reader hears, for the card and the account's glance chip: an unread worker is unknown, never zero. */
export function slotSpoken(
  dispatch: number,
  worker: number | undefined,
  cap: number,
  occupancy: string | null,
): string {
  return `${dispatch} dispatcher slots, ${worker ?? "unknown"} worker slots, capacity ${cap}${occupancy === null ? "" : `, ${occupancy} held`}`;
}

function SlotOccupancy({ account }: { account: LineAccount }) {
  const dispatch = account.dispatchHeld ?? account.held;
  const worker =
    account.workerLeasesUnread === undefined ? account.workerHeld : undefined;
  const known = worker !== undefined;
  const total = dispatch + (worker ?? 0);
  const basis = Math.max(account.cap, total, 1);
  const idle = known && total === 0;
  // Occupancy needs both a known worker count and a cap to count against:
  // with either unknown, no percent is known, and none stands for zero.
  const occupancy =
    known && account.cap > 0
      ? percentText(Math.min(100, (100 * total) / account.cap))
      : null;
  const state = idle ? "idle" : known ? "known" : "unknown";
  return (
    <div className={`capacitySlots ${state}`}>
      <div className="capacityGaugeHead">
        <h4>Slots held</h4>
        <span className="capacityValue" aria-hidden="true">
          {slotFigure(dispatch, worker, account.cap, occupancy)}
        </span>
        <span className="vh">
          {slotSpoken(dispatch, worker, account.cap, occupancy)}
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

/**
 * One account's card, in the comparison matrix's cells: identity, slots,
 * quota, spend and routing. A cell that is not rendered leaves its column
 * empty, so every other cell stays under its own column's label.
 */
export function CapacityAccount({
  account,
  clock,
  id,
}: {
  account: LineAccount;
  clock: Clock;
  /** The element id the glance chip links to. */
  id: string;
}) {
  const title = useId();
  return (
    <article className="capacityAccount" id={id} aria-labelledby={title}>
      <div className="capacityCell capacityIdentity">
        <h3 id={title}>{account.name}</h3>
        <span className="capacityBilling">
          {account.billing === undefined
            ? "Billing unknown"
            : BILLING[account.billing]}
        </span>
        <p className="capacityModel">{account.model ?? "Model unknown"}</p>
      </div>
      <div className="capacityCell capacitySlotsCell">
        <SlotOccupancy account={account} />
      </div>
      <div className="capacityCell capacityQuotaCell">
        <QuotaWindows account={account} clock={clock} />
      </div>
      {account.spendCap === undefined ? null : (
        <div className="capacityCell capacitySpendCell">
          <SpendCap reading={account.spendCap} clock={clock} />
        </div>
      )}
      <div className="capacityCell capacityRoutingCell">
        <CapacityRouting account={account} clock={clock} />
      </div>
    </article>
  );
}
