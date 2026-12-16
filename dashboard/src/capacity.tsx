import type { LineSnapshot } from "../../plugin/dispatch/lib/dashboard-contract.ts";
import { PanelBoundary } from "./boundary.tsx";
import { CapacityAccount, SlotLegend } from "./capacity-account.tsx";
import { CapacityConsumption } from "./capacity-consumption.tsx";
import { accountId } from "./capacity-glance.ts";
import { CapacityGlance } from "./capacity-glance.tsx";
import { CapacityOverview } from "./capacity-overview.tsx";
import { capacityTime } from "./capacity-quota.tsx";
import type { CapacityRead } from "./reads.ts";
import type { Clock } from "./view.ts";

/** The comparison matrix's column labels, drawn once above the accounts; a phone reads them in each card's headings instead. */
const COLUMNS = ["Account", "Slots", "Quota", "Spend", "Routing"] as const;

function RestrictedCapacityView() {
  return (
    <div className="pCapacity" data-fleet-visibility="restricted">
      <section
        className="panel healthOwnerCard"
        aria-labelledby="h-capacity-restricted"
      >
        <h2 id="h-capacity-restricted">Owner-scoped fleet capacity</h2>
        <p className="sm mut">
          Account quotas, worker utilization, and machine capacity telemetry are
          restricted to the host owner. Your viewer grant shows outcomes and
          status for your granted repositories only.
        </p>
      </section>
    </div>
  );
}

function isFleetRestricted(
  fleetResourcesVisible: boolean,
  capacity: CapacityRead,
): boolean {
  return (
    !fleetResourcesVisible ||
    (capacity.failure?.kind === "failed" &&
      capacity.failure.code === "viewer-refused")
  );
}

export function CapacityView({
  line,
  clock,
  capacity,
  fleetResourcesVisible = line?.health?.fleetResourcesVisible !== false,
  nestedUnderHealth = false,
}: {
  line: LineSnapshot | null;
  clock: Clock;
  /** The capacity read the page already keeps current for this tab. */
  capacity: CapacityRead;
  /** False when the viewer lacks owner/fleet visibility. */
  fleetResourcesVisible?: boolean;
  /** True when rendered beneath `RelayHealthPanel`'s primary `<h1>`. */
  nestedUnderHealth?: boolean;
}) {
  if (isFleetRestricted(fleetResourcesVisible, capacity))
    return <RestrictedCapacityView />;
  const Heading = nestedUnderHealth ? "h2" : "h1";
  return (
    <div className="pCapacity" data-fleet-visibility="owner">
      <header className="capacityIntro">
        <Heading>Model configuration, quotas &amp; workers</Heading>
        <a href="#capacity-usage">Jump to recent consumption</a>
      </header>
      {line === null || line.accounts.length === 0 ? null : (
        <CapacityGlance accounts={line.accounts} clock={clock} />
      )}
      <CapacityOverview line={line} capacity={capacity.data} clock={clock} />
      <PanelBoundary name="Account capacity" reads={line?.accounts}>
        <section
          className="capacityAccounts"
          aria-labelledby="h-capacity-accounts"
        >
          <div className="capacitySectionHead">
            <h2 id="h-capacity-accounts">Accounts</h2>
            <SlotLegend />
            {line === null ? null : (
              <span className="capacityNote">
                Tick at{" "}
                <time dateTime={line.startedAt}>
                  {capacityTime(line.startedAt, clock)}
                </time>
              </span>
            )}
          </div>
          {line === null || line.accounts.length === 0 ? (
            <p className="emptyLine">
              {line === null
                ? "Waiting for an account snapshot."
                : "This snapshot has no accounts."}
            </p>
          ) : (
            <div className="capacityAccountGrid">
              <div className="capacityColumnHead" aria-hidden="true">
                {COLUMNS.map((column) => (
                  <span key={column} className="capacityColumnLabel">
                    {column}
                  </span>
                ))}
              </div>
              {line.accounts.map((account, index) => (
                <CapacityAccount
                  key={account.name}
                  account={account}
                  clock={clock}
                  id={accountId(index)}
                />
              ))}
            </div>
          )}
        </section>
      </PanelBoundary>
      <CapacityConsumption clock={clock} read={capacity} />
    </div>
  );
}
