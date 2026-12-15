import type { DashboardCapacity } from "../../plugin/dispatch/lib/dashboard-contract.ts";
import { anatomyTotal } from "../../plugin/shared/agent-harness/token-anatomy.ts";
import type {
  WorkerSpend,
  WorkerSummary,
} from "../../plugin/shared/capacity/snapshot.ts";
import { PanelBoundary } from "./boundary.tsx";
import { capacityTime } from "./capacity-quota.tsx";
import { dollars, plural } from "./format.ts";
import { GutterFold } from "./gutter.tsx";
import { StageChip } from "./icon-word.tsx";
import type { CapacityRead } from "./reads.ts";
import type { Clock } from "./view.ts";

const COUNT = new Intl.NumberFormat("en-US");

function measured(value: number | null, floor = false): string {
  return value === null
    ? "Unknown"
    : `${floor ? "At least " : ""}${COUNT.format(value)}`;
}

function costLabel(micros: number | null, floor: boolean): string {
  return micros === null
    ? "Unknown"
    : `${floor ? "At least " : ""}${dollars(micros, floor)}`;
}

interface Consumption {
  runs: string;
  tokens: string;
  cost: string;
}

function Totals({ runs, tokens, cost }: Consumption) {
  return (
    <dl className="capacityTotals">
      <div>
        <dt>Runs</dt>
        <dd>{runs}</dd>
      </div>
      <div>
        <dt>Tokens</dt>
        <dd>{tokens}</dd>
      </div>
      <div>
        <dt>Cost</dt>
        <dd>{cost}</dd>
      </div>
    </dl>
  );
}

function dispatchCostLabel(
  { dispatchCost, unread }: DashboardCapacity,
  runs: number | null,
): string {
  if (dispatchCost === undefined) return "Unknown";
  const floor =
    runs === null || dispatchCost.pricedRuns < runs || unread.launchRecords > 0;
  return costLabel(dispatchCost.costMicros, floor);
}

/** Present the counts already attributed by the collector, keeping gaps visible. */
function dispatchTotals(report: DashboardCapacity): Consumption {
  const { stages, unread } = report;
  const runs = stages.some((s) => s.launches === null)
    ? null
    : stages.reduce((sum, stage) => sum + (stage.launches ?? 0), 0);
  const haveTokens = stages.some((s) => s.sessions > 0 || s.models.length > 0);
  const tokensIncomplete =
    unread.launchRecords > 0 ||
    unread.sessionFiles > 0 ||
    stages.some((s) => s.launchesWithoutUsage > 0);
  const tokens = haveTokens
    ? stages.reduce((sum, stage) => sum + anatomyTotal(stage.tokens), 0)
    : runs === 0 && !tokensIncomplete
      ? 0
      : null;
  return {
    runs: measured(runs, unread.launchRecords > 0),
    tokens: measured(tokens, tokensIncomplete),
    cost: dispatchCostLabel(report, runs),
  };
}

function DispatchConsumption({ report }: { report: DashboardCapacity }) {
  const { stages, unread } = report;
  const activity = stages.filter(
    (stage) => (stage.launches ?? 0) > 0 || stage.sessions > 0,
  );
  return (
    <section
      className="capacityAttribution"
      aria-labelledby="h-capacity-dispatch"
    >
      <h3 id="h-capacity-dispatch">Top-level dispatch</h3>
      <Totals {...dispatchTotals(report)} />
      {unread.launchRecords > 0 || unread.sessionFiles > 0 ? (
        <p className="capacityNote">
          Some launch records or session files were unreadable.
        </p>
      ) : null}
      {activity.map((stage) => (
        <GutterFold
          key={stage.stage}
          className="capacityBreakdown"
          label={`Models for ${stage.stage}`}
          head={
            <div className="capacityBreakdownHead">
              <StageChip stage={stage.stage} />
              <span>
                {measured(stage.launches, unread.launchRecords > 0)} runs
              </span>
            </div>
          }
        >
          {stage.launchesWithoutUsage > 0 ? (
            <p className="capacityNote">
              No complete usage reading for{" "}
              {plural(stage.launchesWithoutUsage, "run")}.
            </p>
          ) : null}
          {stage.models.length === 0 ? (
            <p className="capacityNote">No model usage recorded.</p>
          ) : (
            <ul className="capacityUsageList">
              {stage.models.map((model) => (
                <li key={model.model}>
                  <span className="capacityModel">{model.model}</span>
                  <span>
                    {measured(
                      anatomyTotal(model.tokens),
                      stage.launchesWithoutUsage > 0 ||
                        unread.launchRecords > 0 ||
                        unread.sessionFiles > 0,
                    )}{" "}
                    tokens
                  </span>
                </li>
              ))}
            </ul>
          )}
        </GutterFold>
      ))}
    </section>
  );
}

function workerTotals(summary: WorkerSpend, floor: boolean): Consumption {
  const { input, cacheWrite, cacheRead, output } = summary.tokens;
  const tokens = [input, cacheWrite, cacheRead, output];
  const known = tokens.filter((value): value is number => value !== null);
  const tokenFloor =
    floor ||
    summary.usage.partial > 0 ||
    summary.usage.unavailable > 0 ||
    known.length < tokens.length;
  const pricedFloor = floor || summary.pricedBriefs < summary.briefs;
  return {
    runs: measured(summary.briefs, floor),
    tokens: measured(
      known.length === 0 ? null : known.reduce((sum, value) => sum + value, 0),
      tokenFloor,
    ),
    cost: costLabel(summary.costMicros, pricedFloor),
  };
}

function WorkerBreakdowns({
  workers,
}: {
  workers: Extract<WorkerSummary, { telemetry: "read" }>;
}) {
  const floor = workers.recordsLeftOut > 0;
  return (
    <>
      <Totals {...workerTotals(workers.total, floor)} />
      {floor ? (
        <p className="capacityNote">
          {plural(workers.recordsLeftOut, "telemetry record")} left out.
        </p>
      ) : null}
      {workers.roles.length === 0 ? null : (
        <GutterFold
          className="capacityBreakdown"
          label="Worker consumption by role"
          head={<h4>By role</h4>}
        >
          <ul className="capacityUsageList">
            {workers.roles.map((row) => (
              <li key={row.role}>
                <span className="capacityModel">{row.role}</span>
                <Totals {...workerTotals(row, floor)} />
              </li>
            ))}
          </ul>
        </GutterFold>
      )}
      {workers.models.length === 0 ? null : (
        <GutterFold
          className="capacityBreakdown"
          label="Worker consumption by model"
          head={<h4>By model</h4>}
        >
          <ul className="capacityUsageList">
            {workers.models.map((row) => (
              <li key={JSON.stringify([row.account, row.provider, row.model])}>
                <span className="capacityModel">{row.model}</span>
                <span className="capacityNote">
                  {[row.account ?? "Unknown account", row.provider]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
                <Totals {...workerTotals(row, floor)} />
              </li>
            ))}
          </ul>
        </GutterFold>
      )}
    </>
  );
}

function WorkerConsumption({
  workers,
}: {
  workers: WorkerSummary | undefined;
}) {
  return (
    <section
      className="capacityAttribution"
      aria-labelledby="h-capacity-workers"
    >
      <h3 id="h-capacity-workers">Worker briefs</h3>
      {workers === undefined ? (
        <p className="capacityNote">
          No worker briefs recorded in this window.
        </p>
      ) : workers.telemetry === "unreadable" ? (
        <p className="capacityNote">
          Worker telemetry unreadable. Consumption is unknown.
        </p>
      ) : (
        <WorkerBreakdowns workers={workers} />
      )}
    </section>
  );
}

export function CapacityConsumption({
  clock,
  read,
}: {
  clock: Clock;
  /** The capacity read the view above carries, so the page asks the host once. */
  read: CapacityRead;
}) {
  const { data, failure, fetching, refresh } = read;
  return (
    <section
      className="panel capacityConsumption"
      aria-labelledby="h-capacity-usage"
      id="capacity-usage"
    >
      <div className="capacitySectionHead">
        <div>
          <h2 id="h-capacity-usage">Recent consumption</h2>
          {data === null ? null : (
            <p className="capacityNote">
              {plural(data.window.days, "day")} through{" "}
              <time dateTime={data.window.until}>
                {capacityTime(data.window.until, clock)}
              </time>
            </p>
          )}
        </div>
        <button
          className="capacityRefresh"
          type="button"
          disabled={fetching}
          onClick={refresh}
        >
          {fetching ? "Reading…" : "Refresh"}
        </button>
      </div>
      {failure === null ? null : (
        <p className="capacityReadFailure" role="status">
          Consumption{" "}
          {data === null ? "unavailable." : "could not be refreshed."}{" "}
          {failure.kind === "gone"
            ? "The server did not answer."
            : failure.reason}
        </p>
      )}
      {data === null ? (
        failure === null ? (
          <p className="capacityNote" role="status">
            Reading recent consumption…
          </p>
        ) : null
      ) : (
        <PanelBoundary name="Consumption" reads={data}>
          <div className="capacityAttributionGrid">
            <DispatchConsumption report={data} />
            <WorkerConsumption workers={data.workers} />
          </div>
        </PanelBoundary>
      )}
    </section>
  );
}
