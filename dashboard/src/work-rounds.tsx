import { ChevronLeft, ChevronRight } from "lucide-react";
import { useState } from "react";
import type {
  EvidenceGap,
  RoundEvidence,
} from "../../plugin/dispatch/lib/dashboard-contract.ts";
import { Observation, Revision } from "./pr.tsx";
import type { Clock } from "./view.ts";

/** Counts are only observations from the retained slice of the review history. */
export function RoundSpark({ rounds }: { rounds: readonly RoundEvidence[] }) {
  if (rounds.length === 0) return null;
  const width = 80 / Math.max(rounds.length, 12);
  const peak = Math.max(1, ...rounds.map((r) => r.newComments ?? 0));
  return (
    <svg className="relayRoundSpark" viewBox="0 0 80 20" aria-hidden="true">
      {rounds.map(({ round, newComments }, i) => {
        const height =
          newComments === null ? 0 : Math.max(1, (18 * newComments) / peak);
        return newComments === null ? (
          <circle
            key={round}
            cx={i * width + width / 2}
            cy={18}
            r={Math.min(1, width / 2)}
            fill="var(--hl-line)"
          />
        ) : (
          <rect
            key={round}
            x={i * width}
            y={19 - height}
            width={width * 0.72}
            height={height}
            rx="0.7"
            fill="var(--accent)"
          />
        );
      })}
    </svg>
  );
}

function RoundStatusMark({
  status,
  at,
  kind,
  selected,
}: {
  status: boolean | null;
  at: number;
  kind: "build" | "conflict";
  selected: boolean;
}) {
  if (!selected && status !== true) return null;
  const { y, glyph, fill } =
    kind === "build"
      ? { y: 146, glyph: "×", fill: "var(--bad)" }
      : { y: 167, glyph: "◆", fill: "var(--hl-line)" };
  return (
    <text x={at} y={y} fill={status ? fill : undefined}>
      {status === null ? "?" : status ? glyph : "·"}
    </text>
  );
}

function RoundGraph({
  rounds,
  index,
}: {
  rounds: readonly RoundEvidence[];
  index: number;
}) {
  const peak = Math.max(
    2,
    ...rounds.flatMap((r) => [r.newComments ?? 0, r.unresolvedThreads ?? 0]),
  );
  const width = 326 / rounds.length;
  const x = (n: number) => 62 + width * (n + 0.5);
  const y = (count: number) => 124 - (count * 94) / peak;
  return (
    <svg
      className="relayRoundGraph"
      viewBox="0 0 390 176"
      role="img"
      aria-label="Review history by round"
    >
      <rect
        x={x(index) - width / 2}
        y="0"
        width={width}
        height="174"
        rx="4"
        fill="var(--accent-soft)"
      />
      {[0, peak].map((count) => (
        <g key={count}>
          <path d={`M60 ${y(count)}H388`} stroke="var(--line)" />
          <text x="44" y={y(count) + 4}>
            {count}
          </text>
        </g>
      ))}
      <text x="0" y="146" textAnchor="start">
        Build
      </text>
      <text x="0" y="167" textAnchor="start">
        Conflict
      </text>
      {rounds.map((r, i) => {
        const mark = rounds.length <= 18 || i === index;
        const height =
          r.newComments === null ? 0 : Math.max(1, 124 - y(r.newComments));
        return (
          <g key={r.round}>
            {mark || i % Math.ceil(rounds.length / 9) === 0 ? (
              <text x={x(i)} y="16">
                {r.round}
              </text>
            ) : null}
            {r.newComments === null ? (
              mark && (
                <text x={x(i)} y="118" fill="var(--hl-line)">
                  ?
                </text>
              )
            ) : (
              <rect
                x={x(i) - Math.min(16, width * 0.35)}
                y={124 - height}
                height={height}
                width={Math.min(32, width * 0.7)}
                rx="1.5"
                fill="var(--accent)"
                opacity={i === index ? 1 : 0.6}
              />
            )}
            <RoundStatusMark
              status={r.buildFailed}
              at={x(i)}
              kind="build"
              selected={mark}
            />
            <RoundStatusMark
              status={r.hasConflict}
              at={x(i)}
              kind="conflict"
              selected={mark}
            />
          </g>
        );
      })}
      {rounds.map(({ round, unresolvedThreads: count }, i) => {
        const previous = rounds[i - 1]?.unresolvedThreads;
        if (count === null)
          return rounds.length <= 18 || i === index ? (
            <text key={round} x={x(i)} y="65" fill="var(--hl-line)">
              ?
            </text>
          ) : null;
        return (
          <g key={round}>
            {previous == null ? null : (
              <line
                className="relayThreadSegment"
                x1={x(i - 1)}
                y1={y(previous)}
                x2={x(i)}
                y2={y(count)}
                stroke="var(--hl-line)"
                strokeWidth="1.8"
              />
            )}
            <circle
              cx={x(i)}
              cy={y(count)}
              r={Math.min(3, width / 2)}
              fill="var(--card)"
              stroke="var(--hl-line)"
              strokeWidth="1.6"
            />
          </g>
        );
      })}
    </svg>
  );
}

export function EvidenceGaps({ gaps }: { gaps: readonly EvidenceGap[] }) {
  const reasons = [...new Set(gaps.map((gap) => gap.reason))];
  return reasons.length === 0 ? null : (
    <ul className="relayGaps">
      {reasons.map((reason) => (
        <li key={reason}>{reason}</li>
      ))}
    </ul>
  );
}

export function WorkReview({
  rounds,
  gaps,
  clock,
}: {
  rounds: readonly RoundEvidence[];
  gaps: readonly EvidenceGap[];
  clock: Clock;
}) {
  const [picked, setPicked] = useState<number>();
  const found = rounds.findIndex((r) => r.round === picked);
  const index = found < 0 ? rounds.length - 1 : found;
  const selected = rounds[index];
  const select = (i: number) => setPicked(rounds[i]?.round);
  if (!selected)
    return <p className="relayMuted">Review history unavailable.</p>;
  return (
    <section className="relayRoundPlot" aria-labelledby="relay-review-heading">
      <h3 id="relay-review-heading">Review history</h3>
      <div className="relayRoundLegend">
        <span>New comments</span>
        <span>First-observed unresolved threads</span>
      </div>
      <RoundGraph rounds={rounds} index={index} />
      <p className="relayMuted relayRoundCaption">
        × Build failed · ◆ Conflict · ? Missing evidence
      </p>
      <input
        className="relayRoundRange"
        aria-label="Review round"
        aria-valuetext={`Round ${selected.round}`}
        type="range"
        min={0}
        max={rounds.length - 1}
        value={index}
        disabled={rounds.length < 2}
        onChange={(event) => select(Number(event.currentTarget.value))}
      />
      <div className="relayRoundStep">
        <button
          type="button"
          aria-label="Previous round"
          disabled={index === 0}
          onClick={() => select(index - 1)}
        >
          <ChevronLeft size={17} aria-hidden="true" />
        </button>
        <strong>Round {selected.round}</strong>
        <button
          type="button"
          aria-label="Next round"
          disabled={index === rounds.length - 1}
          onClick={() => select(index + 1)}
        >
          <ChevronRight size={17} aria-hidden="true" />
        </button>
      </div>
      <div className="relayRoundReading" aria-live="polite">
        <p>
          <b>{selected.newComments ?? "?"}</b> new comments ·{" "}
          <b>{selected.unresolvedThreads ?? "?"}</b> unresolved threads
        </p>
        <p>
          <span className={selected.buildFailed ? "relayFailed" : undefined}>
            {selected.buildFailed === null
              ? "Build status unknown"
              : selected.buildFailed
                ? "Build failed"
                : "No build failure observed"}
          </span>
          {" · "}
          <span className={selected.hasConflict ? "relayWarn" : undefined}>
            {selected.hasConflict === null
              ? "Conflict status unknown"
              : selected.hasConflict
                ? "Merge conflict"
                : "No conflict observed"}
          </span>
        </p>
        <p>
          <Revision head={selected.head} /> ·{" "}
          <Observation at={selected.observedAt} clock={clock} />
        </p>
        <EvidenceGaps
          gaps={[
            ...(selected.gaps ?? []),
            ...gaps.filter((gap) => gap.round === selected.round),
          ]}
        />
      </div>
    </section>
  );
}
