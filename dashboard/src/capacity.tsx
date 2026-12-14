import type { LineSnapshot } from "../../plugin/dispatch/lib/dashboard-contract.ts";
import { PanelBoundary } from "./boundary.tsx";
import { CapacityAccount } from "./capacity-account.tsx";
import { CapacityConsumption } from "./capacity-consumption.tsx";
import { capacityTime } from "./capacity-quota.tsx";
import type { Clock } from "./view.ts";

export function CapacityView({
  line,
  clock,
  token,
}: {
  line: LineSnapshot | null;
  clock: Clock;
  token: string;
}) {
  return (
    <div className="pCapacity">
      <header className="capacityIntro">
        <h1>Model configuration, quotas &amp; workers</h1>
        <a href="#capacity-usage">Jump to recent consumption</a>
      </header>
      <PanelBoundary name="Account capacity" reads={line?.accounts}>
        <section
          className="capacityAccounts"
          aria-labelledby="h-capacity-accounts"
        >
          <div className="capacitySectionHead">
            <h2 id="h-capacity-accounts">Accounts</h2>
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
              {line.accounts.map((account) => (
                <CapacityAccount
                  key={account.name}
                  account={account}
                  clock={clock}
                />
              ))}
            </div>
          )}
        </section>
      </PanelBoundary>
      <CapacityConsumption token={token} clock={clock} />
    </div>
  );
}
