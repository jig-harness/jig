/**
 * The Capacity view's top strip: one chip an account, each a link to that
 * account's card. The chips wrap, so a phone reads every account without a
 * sideways scroll, and each is a full touch target. No chip is a dial: its
 * words carry the slots and the state, so colour is never the only cue.
 */
import type { LineAccount } from "../../plugin/dispatch/lib/dashboard-contract.ts";
import { slotSpoken } from "./capacity-account.tsx";
import { accountId, glanceOf } from "./capacity-glance.ts";
import type { Clock } from "./view.ts";

export function CapacityGlance({
  accounts,
  clock,
}: {
  accounts: readonly LineAccount[];
  clock: Clock;
}) {
  return (
    <section
      className="capacityGlanceSection"
      aria-labelledby="h-capacity-glance"
    >
      <div className="capacitySectionHead">
        <h2 id="h-capacity-glance">Accounts at a glance</h2>
        <span className="capacityNote">
          Slots held and the lowest quota left; open one to read its card.
        </span>
      </div>
      <div className="capacityGlance">
        {accounts.map((account, index) => {
          const chip = glanceOf(account, clock.nowMs);
          const dispatch = account.dispatchHeld ?? account.held;
          // A bare `2 + 1 / 6` says nothing aloud, so the chip is named the
          // way its card speaks the same slots.
          const spoken = `${chip.name}: ${slotSpoken(dispatch, account.workerHeld, account.cap, null)}, ${chip.quota}`;
          return (
            <a
              className="capacityChip"
              key={account.name}
              href={`#${accountId(index)}`}
              aria-label={spoken}
            >
              <span className="capacityChipName">{chip.name}</span>
              <span className="capacityChipSlots">{chip.slots}</span>
              <span className="capacityChipQuota">{chip.quota}</span>
            </a>
          );
        })}
      </div>
    </section>
  );
}
