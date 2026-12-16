/**
 * Relay Health view: displays deduplicated outcomes (merges keyed by
 * repository and PR, pooled cycle-time median, stalled work counts, session
 * occupancy hours) alongside host capacity and hub health across selectable
 * 7d/14d ranges and the host display filter.
 *
 * - Excludes stale-host capacity from combined totals and flags partial
 *   coverage clearly.
 * - Never computes a median of daily medians for sub-ranges.
 * - Respects owner-scoped visibility (`fleetResourcesVisible`) so non-owner
 *   viewers never see unowned fleet metrics or host capacity.
 */
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Clock,
  Lock,
  Server,
} from "lucide-react";
import { useState } from "react";
import type {
  HealthDailyBucket,
  LineSnapshot,
} from "../../plugin/dispatch/lib/dashboard-contract.ts";
import { ALL_HOSTS, type HostScope } from "./host-filter.ts";
import {
  capacitySlots,
  formatCycleTime,
  HEALTH_RANGES,
  type HealthRangeDays,
  type RelayHealthCoverage,
  type RelayHealthHostRow,
  relayHealthView,
} from "./relay-health-view.ts";
import type { Clock as PageClock } from "./view.ts";

function shortDay(day: string): string {
  const parts = day.split("-");
  return parts.length === 3 ? `${parts[1]}-${parts[2]}` : day;
}

/** Compact SVG sparkline over daily numbers (`null` values break the path rather than coercing to zero). */
function TrendSparkline({
  values,
  label,
  tone = "accent",
}: {
  values: readonly (number | null)[];
  label: string;
  tone?: "accent" | "warn" | "info";
}) {
  const numeric = values.filter(
    (v): v is number => v !== null && Number.isFinite(v),
  );
  if (numeric.length === 0) {
    return (
      <span
        className="healthSparkEmpty sm mut"
        role="img"
        aria-label={`${label}: no samples`}
      >
        No daily samples
      </span>
    );
  }
  const width = 160;
  const height = 34;
  const pad = 4;
  const min = Math.min(...numeric, 0);
  const max = Math.max(...numeric, min + 1);
  const span = max - min || 1;
  const step = values.length > 1 ? (width - pad * 2) / (values.length - 1) : 0;

  const segments: string[] = [];
  let drawing = false;
  for (let i = 0; i < values.length; i += 1) {
    const v = values[i];
    if (v === null || v === undefined || !Number.isFinite(v)) {
      drawing = false;
      continue;
    }
    const x = Math.round((pad + i * step) * 10) / 10;
    const y =
      Math.round(
        (height - pad - ((v - min) / span) * (height - pad * 2)) * 10,
      ) / 10;
    segments.push(`${drawing ? "L" : "M"}${x} ${y}`);
    drawing = true;
  }

  return (
    <svg
      className={`healthSpark healthSpark-${tone}`}
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label={label}
    >
      <path d={segments.join(" ")} fill="none" strokeWidth="2" />
    </svg>
  );
}

function CoverageBadge({ coverage }: { coverage: RelayHealthCoverage }) {
  const Icon =
    coverage.kind === "current"
      ? CheckCircle2
      : coverage.kind === "stale"
        ? Clock
        : coverage.kind === "partial"
          ? AlertTriangle
          : Activity;
  return (
    <div
      className={`healthCoverage healthCoverage-${coverage.kind}`}
      data-health-coverage={coverage.kind}
    >
      <span className="healthCoverageBadge">
        <Icon size={15} aria-hidden="true" />
        <span>{coverage.badge}</span>
      </span>
      <p className="sm">{coverage.detail}</p>
      {coverage.hostScopedHistoryNote === null ? null : (
        <p className="sm mut" data-health-scope-note="">
          {coverage.hostScopedHistoryNote}
        </p>
      )}
    </div>
  );
}

function MergesChart({
  series,
  maxDailyMerges,
  selectedDay,
  onSelectDay,
}: {
  series: readonly HealthDailyBucket[];
  maxDailyMerges: number;
  selectedDay: string | null;
  onSelectDay: (day: string) => void;
}) {
  if (series.length === 0) {
    return (
      <p className="sm mut">No daily merge history recorded in this window.</p>
    );
  }
  const active =
    series.find((b) => b.day === selectedDay) ?? series.at(-1) ?? null;
  const max = Math.max(maxDailyMerges, 1);
  return (
    <>
      <ul className="healthBars" aria-label="Daily deduplicated merges">
        {series.map((bucket) => {
          const isSelected = active?.day === bucket.day;
          const pct = Math.max(
            bucket.merges > 0 ? 12 : 4,
            Math.round((bucket.merges / max) * 100),
          );
          return (
            <li key={bucket.day} className="healthBarCol">
              <button
                type="button"
                className={`healthDayBtn${isSelected ? " active" : ""}`}
                aria-pressed={isSelected}
                data-health-day={bucket.day}
                aria-label={`${bucket.day}: ${bucket.merges} merged ${bucket.merges === 1 ? "PR" : "PRs"}, median cycle ${formatCycleTime(bucket.medianCycleMs)}, ${bucket.stalled} stalled, ${bucket.occupancyHours} occupancy hours`}
                onClick={() => onSelectDay(bucket.day)}
              >
                <span className="healthBarCount m">{bucket.merges}</span>
                <span className="healthBarTrack" aria-hidden="true">
                  <span
                    className={`healthBarFill${bucket.merges === 0 ? " empty" : ""}`}
                    style={{ height: `${pct}%` }}
                  />
                </span>
                <span className="healthBarDay m">{shortDay(bucket.day)}</span>
              </button>
            </li>
          );
        })}
      </ul>
      {active === null ? null : (
        <p
          className="healthDayReadout sm"
          aria-live="polite"
          data-health-day-readout=""
        >
          <strong className="m">{active.day}</strong>:{" "}
          <span className="m">{active.merges}</span> merged{" "}
          {active.merges === 1 ? "PR" : "PRs"} · daily median cycle{" "}
          <span className="m">{formatCycleTime(active.medianCycleMs)}</span>
          {active.cycleSamples > 0
            ? ` (${active.cycleSamples} ${active.cycleSamples === 1 ? "sample" : "samples"})`
            : ""}{" "}
          · <span className="m">{active.stalled}</span> stalled ·{" "}
          <span className="m">{active.occupancyHours}h</span> occupancy
        </p>
      )}
    </>
  );
}

function HostDispatchRow({
  host,
  fleetResourcesVisible,
  onToggle,
}: {
  host: RelayHealthHostRow;
  fleetResourcesVisible: boolean;
  onToggle: (hostId: string) => void;
}) {
  return (
    <li>
      <button
        type="button"
        className={`healthHostBtn${host.active ? " active" : ""}${host.health === "stale" ? " stale" : ""}`}
        aria-pressed={host.active}
        data-health-host={host.host}
        onClick={() => onToggle(host.host)}
      >
        <div className="healthHostTop">
          <span className="healthHostName m">
            <Server size={14} aria-hidden="true" />
            {host.name}
          </span>
          <span
            className={`chip hubState hubState-${host.health}`}
            data-health-host-state={host.health}
          >
            {host.health}
          </span>
          <span className="sm mut m healthHostAge">{host.reportAgeLabel}</span>
        </div>
        <div className="healthHostMeta sm">
          {fleetResourcesVisible && host.capacityLabel !== null ? (
            <span className="m healthHostCap">{host.capacityLabel}</span>
          ) : null}
          {fleetResourcesVisible && host.loadLabel !== null ? (
            <span className="m mut">{host.loadLabel}</span>
          ) : null}
          {host.staleNote !== null ? (
            <span className="relayWarn">{host.staleNote}</span>
          ) : null}
          {host.repositories.length > 0 ? (
            <span className="mut healthHostRepos">
              {host.repositories.join(", ")}
            </span>
          ) : null}
        </div>
      </button>
    </li>
  );
}

function HealthOutcomesSection({
  model,
  selectedDay,
  onSelectDay,
}: {
  model: ReturnType<typeof relayHealthView>;
  selectedDay: string | null;
  onSelectDay: (day: string) => void;
}) {
  if (!model.hasHealthSummary) return null;
  return (
    <div className="healthOutcomes">
      <article className="panel healthChartCard" data-health-metric="merges">
        <div className="healthCardHead">
          <div>
            <h2>Merged PRs</h2>
            <p className="sm mut">
              Deduplicated by repository &amp; PR ({model.rangeDays}d)
            </p>
          </div>
          <p className="healthBigNum m" data-health-merges-total="">
            {model.mergesTotal}
          </p>
        </div>
        <MergesChart
          series={model.series}
          maxDailyMerges={model.maxDailyMerges}
          selectedDay={selectedDay}
          onSelectDay={onSelectDay}
        />
      </article>

      <div className="healthTrends">
        <article className="panel healthKpi" data-health-metric="cycle">
          <h2>Median cycle time</h2>
          <p className="healthBigNum m" data-health-cycle-value="">
            {model.cycleDisplay.label}
          </p>
          <TrendSparkline
            values={model.series.map((b) => b.medianCycleMs)}
            label={`Daily median cycle time over ${model.rangeDays} days`}
            tone="accent"
          />
          <p className="sm mut" data-health-cycle-note="">
            {model.cycleDisplay.note}
          </p>
        </article>

        <article className="panel healthKpi" data-health-metric="stalled">
          <h2>Stalled work</h2>
          <p className="healthBigNum m" data-health-stalled-total="">
            {model.stalledTotal}
          </p>
          <TrendSparkline
            values={model.series.map((b) => b.stalled)}
            label={`Daily stalled work counts over ${model.rangeDays} days`}
            tone="warn"
          />
          <p className="sm mut">
            Stalled outcomes recorded in the last {model.rangeDays} days.
          </p>
        </article>

        <article className="panel healthKpi" data-health-metric="occupancy">
          <h2>Occupancy hours</h2>
          <p className="healthBigNum m" data-health-occupancy-total="">
            {model.occupancyHoursTotal}h
          </p>
          <TrendSparkline
            values={model.series.map((b) => b.occupancyHours)}
            label={`Daily session occupancy hours over ${model.rangeDays} days`}
            tone="info"
          />
          <p className="sm mut">
            Total active slot hours across visible repositories.
          </p>
        </article>
      </div>
    </div>
  );
}

function HealthCapacitySummary({
  model,
}: {
  model: ReturnType<typeof relayHealthView>;
}) {
  const pips = capacitySlots(model.hosts);
  if (!model.fleetResourcesVisible || model.capacity === null) {
    return (
      <div className="healthOwnerNotice sm" data-health-fleet-hidden="true">
        <Lock size={15} aria-hidden="true" />
        <span>
          Machine and fleet capacity metrics are visible only to the host owner.
        </span>
      </div>
    );
  }
  return (
    <div className="healthCapacityBlock" data-health-capacity-summary="">
      <div className="healthCapacityHead">
        <span className="sm mut">Capacity now</span>
        <strong className="m" data-health-capacity-label="">
          {model.capacity.occupancyLabel}
        </strong>
      </div>
      {pips.length > 0 ? (
        <div
          className="healthSlotMeter"
          role="img"
          aria-label={`Slot occupancy: ${model.capacity.occupancyLabel} across ${model.capacity.includedHosts.join(", ")}`}
        >
          {pips.map((pip) => (
            <span
              key={`${pip.host}-${pip.index}`}
              className={`healthSlotPip${pip.used ? " used" : " free"}${pip.groupStart ? " groupStart" : ""}`}
              title={`${pip.hostName}: slot ${pip.index + 1} (${pip.used ? "busy" : "free"})`}
            />
          ))}
        </div>
      ) : null}
      {model.capacity.excludedStaleHosts.length > 0 ? (
        <p className="sm relayWarn" data-health-excluded-stale="">
          Excluded stale capacity:{" "}
          {model.capacity.excludedStaleHosts.join(", ")}
        </p>
      ) : null}
    </div>
  );
}

function HealthHostsSection({
  model,
  hostScope,
  setHostScope,
}: {
  model: ReturnType<typeof relayHealthView>;
  hostScope: HostScope;
  setHostScope: (scope: HostScope) => void;
}) {
  const toggleHost = (hostId: string) => {
    setHostScope(hostScope === hostId ? ALL_HOSTS : hostId);
  };
  return (
    <section className="panel healthHostsCard" aria-labelledby="h-health-hosts">
      <div className="healthCardHead">
        <div>
          <h2 id="h-health-hosts">Capacity &amp; dispatch reports</h2>
          <p className="sm mut">
            {model.fleetResourcesVisible
              ? "Combined slot occupancy uses fresh host reports only."
              : "Host status for your granted repositories."}
          </p>
        </div>
        {hostScope !== ALL_HOSTS ? (
          <button
            type="button"
            className="fbtn"
            onClick={() => setHostScope(ALL_HOSTS)}
          >
            Show all hosts
          </button>
        ) : null}
      </div>
      <HealthCapacitySummary model={model} />
      {model.hosts.length > 0 ? (
        <ul className="healthHostList" aria-label="Enrolled dispatch hosts">
          {model.hosts.map((host) => (
            <HostDispatchRow
              key={host.host}
              host={host}
              fleetResourcesVisible={model.fleetResourcesVisible}
              onToggle={toggleHost}
            />
          ))}
        </ul>
      ) : null}
    </section>
  );
}

function HealthLegend({ shown }: { shown: boolean }) {
  if (!shown) return null;
  return (
    <details className="healthLegend sm">
      <summary>How to read these metrics</summary>
      <ul>
        <li>
          <strong>Merged PRs</strong> are deduplicated by repository and pull
          request number so retries or follow-ups never double-count a merge.
        </li>
        <li>
          <strong>Median cycle time</strong> pools raw merge samples on the
          server rather than taking a median of daily medians; pick any bar to
          inspect that day&apos;s pooled median.
        </li>
        <li>
          <strong>Capacity now</strong> excludes stale hosts from combined slot
          totals and marks coverage partial until a fresh report arrives.
        </li>
        <li>
          <strong>Viewer scope</strong> withholds host capacity, machine load,
          and account telemetry unless you hold owner visibility.
        </li>
      </ul>
    </details>
  );
}

export function RelayHealthPanel({
  line,
  sourceLine,
  hostScope,
  setHostScope,
  clock,
  capacityFailureCode,
}: {
  line: LineSnapshot | null;
  sourceLine: LineSnapshot | null;
  hostScope: HostScope;
  setHostScope: (scope: HostScope) => void;
  clock: PageClock;
  capacityFailureCode: string | null;
}) {
  const [rangeDays, setRangeDays] = useState<HealthRangeDays>(14);
  const [selectedDay, setSelectedDay] = useState<string | null>(null);

  if (line === null) return null;
  if (line.health === undefined && (line.hosts?.length ?? 0) === 0) {
    return null;
  }

  const model = relayHealthView({
    line,
    sourceLine,
    hostScope,
    rangeDays,
    clock,
    capacityFailureCode,
  });

  return (
    <section
      className="relayHealth"
      aria-labelledby="relay-health-heading"
      data-fleet-resources-visible={String(model.fleetResourcesVisible)}
    >
      <header className="relayViewHead healthHead">
        <div>
          <h1 id="relay-health-heading" tabIndex={-1}>
            Factory health
          </h1>
          <p className="sm mut">
            Outcomes, slot occupancy, and enrolled dispatch reports
            {model.hasHealthSummary ? ` · ${model.rangeDays}d window` : ""}
          </p>
        </div>
        {model.hasHealthSummary ? (
          <fieldset className="healthRangeGroup">
            <legend className="vh">Health date range</legend>
            {HEALTH_RANGES.map((days) => (
              <button
                key={days}
                type="button"
                className={`fbtn healthRangeBtn${rangeDays === days ? " active" : ""}`}
                aria-pressed={rangeDays === days}
                data-health-range={String(days)}
                onClick={() => {
                  setRangeDays(days);
                  setSelectedDay(null);
                }}
              >
                {days}d
              </button>
            ))}
          </fieldset>
        ) : null}
      </header>

      <CoverageBadge coverage={model.coverage} />
      <HealthOutcomesSection
        model={model}
        selectedDay={selectedDay}
        onSelectDay={setSelectedDay}
      />
      <HealthHostsSection
        model={model}
        hostScope={hostScope}
        setHostScope={setHostScope}
      />
      <HealthLegend shown={model.hasHealthSummary} />
    </section>
  );
}
