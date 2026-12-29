/**
 * The thresholds `health` holds each signal to, degraded then red
 * ([design/control-plane.md § Observability](../../../design/control-plane.md#observability)):
 * one row per line of the design's table, each read from the metric
 * windows or from what the adapter gathered (budgets, spend, walks).
 */
import type { MetricWindows } from "./metric-windows.ts";
import { METRIC } from "./signals.ts";

const MINUTE_MS = 60_000;
const TEN_MINUTES_MS = 10 * MINUTE_MS;
const HOUR_MS = 60 * MINUTE_MS;

export type ThresholdClass = "green" | "degraded" | "red";

/** One threshold row's state now. */
export interface ThresholdState {
  /** The row's name (`apply-lag`, `budget-remaining:<credential>`). */
  readonly signal: string;
  readonly class: ThresholdClass;
  /** What the row measured; null when nothing in its window to judge. */
  readonly value: number | null;
  readonly unit: "ms" | "share" | "ratio";
  /** Past which value the row is degraded, and red. */
  readonly degraded: number;
  readonly red: number;
  /** `above`: worse as it grows; `below`: worse as it falls. */
  readonly direction: "above" | "below";
}

/** A budget's window as the adapter read it from the outbound budget record. */
export interface BudgetShare {
  readonly credential: string;
  readonly window: string;
  readonly remaining: number;
  readonly limit: number;
}

/** The hub's GitHub spend for a repository over the trailing day, against one host's baseline. */
export interface RepositorySpend {
  readonly repository: string;
  readonly requests: number;
  /** One host's requests a day for this repository; null when none is set. */
  readonly baseline: number | null;
}

/** A walk over the world view (the sweep, the re-validation): when it was due to finish. */
export interface WalkDue {
  readonly job: string;
  readonly cadenceMs: number;
  /** When the walk in progress, or the next one, is due to be done; null when unknown. */
  readonly dueAt: number | null;
}

export interface ThresholdInput {
  readonly now: number;
  readonly windows: MetricWindows;
  readonly budgets: readonly BudgetShare[];
  readonly spend: readonly RepositorySpend[];
  readonly walks: readonly WalkDue[];
}

function judge(
  signal: string,
  value: number | null,
  unit: ThresholdState["unit"],
  degraded: number,
  red: number,
  direction: ThresholdState["direction"] = "above",
): ThresholdState {
  const past = (limit: number) =>
    value !== null && (direction === "above" ? value > limit : value < limit);
  return {
    signal,
    class: past(red) ? "red" : past(degraded) ? "degraded" : "green",
    value,
    unit,
    degraded,
    red,
    direction,
  };
}

/** A share of two sums over a window; null when the denominator is empty. */
function share(
  windows: MetricWindows,
  name: string,
  since: number,
  part: Readonly<Record<string, string>>,
  whole: Readonly<Record<string, string>> = {},
): number | null {
  const total = windows.sum(name, since, whole);
  return total > 0
    ? windows.sum(name, since, { ...whole, ...part }) / total
    : null;
}

/** The rows read from the metric windows alone. */
function windowRows({ now, windows }: ThresholdInput): ThresholdState[] {
  const tenMinutes = now - TEN_MINUTES_MS;
  const hour = now - HOUR_MS;
  return [
    judge(
      "apply-lag",
      windows.percentile(METRIC.webhookApplyLagMs, tenMinutes, 95),
      "ms",
      MINUTE_MS,
      5 * MINUTE_MS,
    ),
    judge(
      "webhook-ack",
      windows.percentile(METRIC.webhookAckMs, tenMinutes, 99),
      "ms",
      2_000,
      8_000,
    ),
    judge(
      "host-protocol",
      windows.percentile(METRIC.hostCallMs, tenMinutes, 95, {
        call: "!changes",
      }),
      "ms",
      500,
      2_000,
    ),
    judge(
      "change-feed-wake",
      windows.percentile(METRIC.changesWakeMs, tenMinutes, 95),
      "ms",
      500,
      2_000,
    ),
    judge(
      "change-to-host",
      windows.percentile(METRIC.changeToHostMs, hour, 95),
      "ms",
      2 * MINUTE_MS,
      10 * MINUTE_MS,
    ),
    judge(
      "read-through-share",
      share(windows, METRIC.readTargets, hour, { served: "through" }),
      "share",
      0.2,
      0.5,
    ),
    judge(
      "sweep-drift",
      share(
        windows,
        METRIC.worldChecks,
        hour,
        { result: "changed" },
        { pass: "sweep" },
      ),
      "share",
      0.02,
      0.1,
    ),
  ];
}

/** Every threshold row, in the design's order; one per budget, repository and walk. */
export function thresholdStates(input: ThresholdInput): ThresholdState[] {
  const budgets = input.budgets
    .filter((budget) => budget.limit > 0)
    .map((budget) =>
      judge(
        `budget-remaining:${budget.credential}:${budget.window}`,
        Math.max(0, budget.remaining) / budget.limit,
        "share",
        0.2,
        0.05,
        "below",
      ),
    );
  const spend = input.spend
    .filter((part) => part.baseline !== null && part.baseline > 0)
    .map((part) =>
      judge(
        `spend-against-host:${part.repository}`,
        part.requests / (part.baseline as number),
        "ratio",
        1.2,
        2,
      ),
    );
  const walks = input.walks.map((walk) =>
    judge(
      `late:${walk.job}`,
      walk.dueAt === null ? null : Math.max(0, input.now - walk.dueAt),
      "ms",
      walk.cadenceMs / 2,
      walk.cadenceMs,
    ),
  );
  return [...windowRows(input), ...budgets, ...spend, ...walks];
}
