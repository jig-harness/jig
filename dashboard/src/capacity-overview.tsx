/**
 * The Capacity view's overview: the fleet's slots, what the workers were
 * briefed to do, how much of the work a frontier model read, the hourly
 * concurrency, each stage's token split, and every queued target no account
 * can start. All of it derives from the line and the capacity read alone.
 */
import type {
  DashboardCapacity,
  DashboardConcurrencyHours,
  LineSnapshot,
} from "../../plugin/dispatch/lib/dashboard-contract.ts";
import type { StageAnatomy } from "../../plugin/shared/capacity/snapshot.ts";
import {
  bottlenecks,
  briefsLabel,
  flatRateCount,
  fleetSlots,
  frontierShare,
  percentText,
  stageShare,
} from "./capacity-overview.ts";
import { capacityTime } from "./capacity-quota.tsx";
import { plural } from "./format.ts";
import { StageChip } from "./icon-word.tsx";
import type { Clock } from "./view.ts";

const COUNT = new Intl.NumberFormat("en-US");

/** The fleet's slots in one figure: `2 + 3 / 17`, with an unknown worker as `?`. */
function fleetFigure(line: LineSnapshot): string {
  const slots = fleetSlots(line.accounts);
  return `${slots.dispatch} + ${slots.worker ?? "?"} / ${slots.cap}`;
}

/** The frontier share of the tokens read, as the frontier tile reads it. */
function frontierFigure(capacity: DashboardCapacity | null): string {
  if (capacity === null) return "Not read";
  const share = frontierShare(capacity.stages, capacity.unread);
  if (share.percent === null) return "Unknown";
  return `${percentText(share.percent)} frontier${share.partial ? " of read tokens" : ""}`;
}

function Tile({
  label,
  figure,
  note,
}: {
  label: string;
  figure: string;
  note: string;
}) {
  return (
    <div className="capacityTile">
      <h3>{label}</h3>
      <p className="capacityTileFigure">{figure}</p>
      <p className="capacityNote">{note}</p>
    </div>
  );
}

function Tiles({
  line,
  capacity,
}: {
  line: LineSnapshot | null;
  capacity: DashboardCapacity | null;
}) {
  return (
    <div className="capacityTiles">
      {line === null ? null : (
        <Tile
          label="Fleet slots"
          figure={fleetFigure(line)}
          note={
            line.accounts.length === 0
              ? "No account on this snapshot."
              : "Dispatcher + worker of each account's cap."
          }
        />
      )}
      <Tile
        label="Worker briefs"
        figure={capacity === null ? "Not read" : briefsLabel(capacity.workers)}
        note="What the workers were briefed to do over this window."
      />
      <Tile
        label="Frontier share"
        figure={frontierFigure(capacity)}
        note={
          line === null
            ? "Flat-rate accounts were not read."
            : flatRateCount(line.accounts)
        }
      />
    </div>
  );
}

/** The series in a unit square, one point a bucket, the highest count at the top. */
function pointsOf(buckets: DashboardConcurrencyHours["buckets"]): string {
  const most = Math.max(1, ...buckets.map((bucket) => bucket.launches));
  const last = Math.max(buckets.length - 1, 1);
  return buckets
    .map((bucket, at) => {
      const x = (100 * at) / last;
      const y = 100 - (96 * bucket.launches) / most;
      return `${x.toFixed(2)},${y.toFixed(2)}`;
    })
    .join(" ");
}

function peakOf(buckets: DashboardConcurrencyHours["buckets"]): number {
  return buckets.reduce((most, bucket) => Math.max(most, bucket.launches), 0);
}

/**
 * The hourly concurrency as a line: the shape is the point, so the drawing
 * is one stroke and carries no colour of its own. A series the report does
 * not carry says so instead.
 */
function Sparkline({
  series,
  capacity,
  clock,
}: {
  series: DashboardConcurrencyHours | undefined;
  capacity: DashboardCapacity | null;
  clock: Clock;
}) {
  if (series === undefined || capacity === null)
    return <p className="capacityNote">Hourly concurrency unavailable.</p>;
  const peak = peakOf(series.buckets);
  const from = series.buckets[0]?.at;
  // A series that left launches out holds at least what it counts: its peak is
  // a floor, never an upper bound.
  const peakWords = series.complete
    ? `peak ${plural(peak, "launch", "launches")} at once`
    : `at least ${plural(peak, "launch", "launches")} at once, as far as the records read`;
  const label = `Hourly concurrency from ${from === undefined ? "unknown" : capacityTime(from, clock)} to ${capacityTime(capacity.window.until, clock)}: ${peakWords}`;
  return (
    <figure className="capacitySpark">
      <svg
        className="capacitySparkLine"
        viewBox="0 0 100 100"
        preserveAspectRatio="none"
        role="img"
        aria-label={label}
      >
        <polyline
          points={pointsOf(series.buckets)}
          fill="none"
          stroke="currentColor"
          strokeWidth={2}
          vectorEffect="non-scaling-stroke"
        />
      </svg>
      <figcaption className="capacityNote">
        {plural(capacity.window.days, "day")} through{" "}
        {capacityTime(capacity.window.until, clock)} · {peakWords}
      </figcaption>
    </figure>
  );
}

/** A stage's tokens split between the frontier models and every other. */
function StageBar({ stage }: { stage: StageAnatomy }) {
  const share = stageShare(stage);
  return (
    <li className="capacityStage">
      <div className="capacityStageHead">
        <StageChip stage={stage.stage} />
        {stage.tier === undefined ? null : (
          <span className="capacityTier">{stage.tier}</span>
        )}
      </div>
      {share.empty ? (
        <p className="capacityNote">No tokens read for this stage.</p>
      ) : (
        <>
          <div className="capacityTrack" aria-hidden="true">
            <div className="capacityBar capacityStageBar">
              <span
                className="capacitySegment frontier"
                style={{ width: `${share.frontierPct}%` }}
              />
              <span
                className="capacitySegment other striped"
                style={{ width: `${share.otherPct}%` }}
              />
            </div>
          </div>
          <div className="capacityGaugeNotes">
            <span>
              {`${percentText(share.frontierPct)} frontier${share.partial ? " of read tokens" : ""}`}
            </span>
            <span>{percentText(share.otherPct)} other models</span>
            <span>{COUNT.format(share.tokens)} tokens</span>
          </div>
        </>
      )}
    </li>
  );
}

function StageBars({ capacity }: { capacity: DashboardCapacity | null }) {
  if (capacity === null)
    return <p className="capacityNote">The capacity report was not read.</p>;
  if (capacity.stages.length === 0)
    return <p className="capacityNote">No stage was read in this window.</p>;
  return (
    <ul className="capacityStageList">
      {capacity.stages.map((stage) => (
        <StageBar key={`${stage.stage}:${stage.tier ?? ""}`} stage={stage} />
      ))}
    </ul>
  );
}

/**
 * Queued work no account can start: the text tag carries the state, so it
 * never rests on colour, and the callout keeps its border under the
 * operating system's high-contrast mode.
 */
function Bottlenecks({ line, clock }: { line: LineSnapshot; clock: Clock }) {
  const found = bottlenecks(line, clock.nowMs);
  if (found.length === 0) return null;
  return (
    <div className="capacityBottleneck">
      <p className="capacityBottleneckLead">
        <span className="capacityState blocked">Bottleneck</span>
        Queued work waits on no account that can start it.
      </p>
      <ul className="capacityBottleneckList">
        {found.map((entry) => (
          <li key={`${entry.stage}:${entry.repo}`}>
            <StageChip stage={entry.stage} />
            <span>
              {plural(entry.count, "queued target")} in{" "}
              <span className="capacityModel">{entry.repo}</span>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function CapacityOverview({
  line,
  capacity,
  clock,
}: {
  line: LineSnapshot | null;
  capacity: DashboardCapacity | null;
  clock: Clock;
}) {
  return (
    <section className="capacityOverview" aria-labelledby="h-capacity-overview">
      <div className="capacitySectionHead">
        <h2 id="h-capacity-overview">Overview</h2>
        {capacity === null ? null : (
          <span className="capacityNote">
            {plural(capacity.window.days, "day")} through{" "}
            {capacityTime(capacity.window.until, clock)}
          </span>
        )}
      </div>
      <Tiles line={line} capacity={capacity} />
      <div className="capacityOverviewPanels">
        <div className="capacitySparkPanel">
          <h3>Hourly concurrency</h3>
          <Sparkline
            series={capacity?.concurrencyHours}
            capacity={capacity}
            clock={clock}
          />
        </div>
        <div className="capacityStagePanel">
          <h3>Token split by stage</h3>
          <StageBars capacity={capacity} />
        </div>
      </div>
      {line === null ? null : <Bottlenecks line={line} clock={clock} />}
    </section>
  );
}
