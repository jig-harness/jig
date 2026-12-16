import { useState } from "react";
import {
  Activity,
  Clock3,
  Layers3,
  PauseCircle,
  ArrowUpRight,
} from "lucide-react";
import type { PageProps } from "./shared";
import { healthData, time, sum } from "./healthData";
function Trend({
  values,
  color,
  unit,
}: {
  values: number[];
  color: string;
  unit: string;
}) {
  const max = Math.max(...values) * 1.12;
  const pts = values.map((n, i) => [
    (i * 230) / (values.length - 1),
    58 - (55 * n) / max,
  ]);
  const points = pts.map((p) => p.join(",")).join(" ");
  return (
    <svg
      viewBox="-4 0 238 64"
      role="img"
      aria-label={`Daily ${unit}: ${values.join(", ")}`}
    >
      <path d="M0 58H230" stroke="var(--line)" />
      <polygon fill={color} opacity=".08" points={`0,58 ${points} 230,58`} />
      <polyline
        fill="none"
        stroke={color}
        strokeWidth="2.4"
        points={points}
        strokeLinejoin="round"
      />
      {pts.map(([x, y], i) => (
        <circle
          key={i}
          cx={x}
          cy={y}
          r={i === values.length - 1 ? 3.5 : 2.2}
          fill={color}
        >
          <title>{`Dec ${15 - values.length + i} · ${values[i]} ${unit}`}</title>
        </circle>
      ))}
    </svg>
  );
}
export default function Health({ scope, setScope }: PageProps) {
  const [days, windowSize] = useState<7 | 14>(7);
  const [cursor, setCursor] = useState<number>();
  const {
    series,
    reports,
    included,
    total,
    cycle,
    hours,
    stalled,
    busy,
    slots,
  } = healthData(scope, days);
  const max = Math.max(...series.map((d) => d.records.length));
  const meterSlots = included.flatMap((h) =>
    Array.from({ length: h.slots ?? 0 }, (_, i) => ({
      key: h.host + i,
      host: h.host,
      used: (h.busy ?? 0) > i,
    })),
  );
  const selected =
    series.find((d) => d.day === cursor) ?? series[series.length - 1];
  const metrics = [
    {
      title: "Median cycle",
      note: "Pickup to merge",
      values: series.map((d) => d.cycle),
      color: "var(--blue)",
      value: time(cycle),
      unit: "minutes",
      Icon: Clock3,
    },
    {
      title: "Agent hours",
      note: "Slot occupancy",
      values: series.map((d) => d.hours),
      color: "var(--mint)",
      value: `${hours}h`,
      unit: "agent hours",
      Icon: Activity,
    },
    {
      title: "Stalled work",
      note: "New stalls",
      values: series.map((d) => d.stalled),
      color: "var(--amber)",
      value: stalled,
      unit: "new stalls",
      Icon: PauseCircle,
    },
  ];
  return (
    <div className="fh">
      <div className="fh-between">
        <h1>Factory health</h1>
        <div className="fh-time">
          {([7, 14] as const).map((n) => (
            <button
              type="button"
              key={n}
              aria-pressed={days === n}
              onClick={() => {
                windowSize(n);
                setCursor(undefined);
              }}
            >
              {n}d
            </button>
          ))}
        </div>
      </div>
      <p className="fh-coverage">
        {scope === "All" ? (
          <>
            <span>Partial coverage</span> · Cedar and Elm only. Pine is stale.
          </>
        ) : scope === "Pine" ? (
          <>
            <span>Stale report</span> · Historical data through 14:00 UTC
          </>
        ) : (
          `${scope} · Current as of 14:32 UTC`
        )}
      </p>
      <div className="fh-layout">
        <section className="fh-graph">
          <div className="fh-between">
            <h2>
              <strong>{total}</strong> merged PRs
            </h2>
            <span className="eyebrow">Dec {15 - days}–14</span>
          </div>
          <div className="fh-bars">
            {series.map((d) => (
              <button
                type="button"
                key={d.day}
                aria-pressed={d.day === selected.day}
                aria-label={`December ${d.day}, ${d.records.length} merges`}
                onClick={() => setCursor(d.day)}
              >
                <span style={{ height: `${(d.records.length / max) * 78}%` }}>
                  <b>{d.records.length}</b>
                  {d.counts.map((n, i) => (
                    <i key={i} style={{ flex: n }} />
                  ))}
                </span>
                <small>{d.day}</small>
              </button>
            ))}
          </div>
          <div className="fh-legend">
            {included.map((h, i) => (
              <span key={h.host}>
                {h.host} · {sum(series.map((d) => d.counts[i]))}
              </span>
            ))}
          </div>
          <div className="fh-readout" aria-live="polite">
            <b>Dec {selected.day}</b>
            <span>{selected.records.length} merged</span>
            <span>{time(selected.cycle)} median</span>
            <span>{selected.hours}h occupied</span>
            <span>{selected.stalled} new stalls</span>
          </div>
        </section>
        <div className="fh-trends">
          {metrics.map(({ title, note, values, color, value, unit, Icon }) => (
            <section key={title}>
              <div>
                <h3>
                  <Icon size={17} color={color} /> {title}
                </h3>
                <p>{note}</p>
              </div>
              <strong style={{ color }}>{value}</strong>
              <Trend values={values} color={color} unit={unit} />
            </section>
          ))}
        </div>
        <section className="fh-hosts">
          <div className="fh-between">
            <h2>Capacity now</h2>
            <span className="eyebrow">Owner view</span>
          </div>
          <div className="fh-cap">
            {busy === null ? (
              <strong>Unknown load</strong>
            ) : (
              <>
                <strong>
                  {busy} <small>/ {slots}</small>
                </strong>
                <p>slots in use</p>
              </>
            )}
          </div>
          <div className="fh-meter">
            {meterSlots.map((slot, index) => (
              <i
                key={slot.key}
                className={[
                  slot.used ? "used" : "",
                  index > 0 && meterSlots[index - 1].host !== slot.host
                    ? "group-start"
                    : "",
                ]
                  .filter(Boolean)
                  .join(" ")}
              />
            ))}
          </div>
          <div className="fh-report eyebrow">
            <Layers3 size={15} /> Dispatch reports
          </div>
          {reports.map((h) => (
            <button
              type="button"
              key={h.host}
              onClick={() => setScope(scope === "All" ? h.host : "All")}
              aria-label={
                scope === "All"
                  ? `Inspect ${h.host}`
                  : "Return to all dispatches"
              }
            >
              <span>
                <b>{h.host}</b>
                <small
                  style={{
                    color: h.busy === null ? "var(--amber)" : "var(--muted)",
                  }}
                >
                  {h.busy === null ? "Stale" : "Current"} · {h.age} ago
                </small>
              </span>
              <span>
                {h.busy === null ? "Unknown" : `${h.busy} / ${h.slots} used`}
                <ArrowUpRight size={16} />
              </span>
            </button>
          ))}
          <p>
            {scope === "All"
              ? "Choose a dispatch to inspect its history."
              : "Choose the dispatch to return to all reports."}
          </p>
        </section>
      </div>
      <details>
        <summary>How to read these charts</summary>
        <p>
          Illustrative owner view. The window ends today at{" "}
          {scope === "Pine" ? "14:00" : "14:32"} UTC. The combined view includes
          permitted records from current dispatches only. Missing reports never
          count as idle slots.
        </p>
        <p>
          Each merged pull request counts once by repository and number. The
          median uses all {total} observed pickup-to-merge times. Agent hours
          measure occupied time across slots, including simultaneous sessions. A
          stall counts once when work becomes blocked, even if several blockers
          overlap.
        </p>
      </details>
    </div>
  );
}
