// Scope: what each figure of Last 24 hours is, in plain words. The chart shows
// the short text, and its popover and a screen reader say the sentence, so all
// three take their words from here.
import type { HostCapacityEntry } from "@jig/protocol/contract";
import { age, duration, reported } from "./health-model.ts";

export type Metrics = NonNullable<HostCapacityEntry["metrics24h"]>;

export const outcomes = ["Completed", "Failed", "Aborted"] as const;
export type Outcome = (typeof outcomes)[number];

const DAY = "in the last 24 hours";

export const attemptsOf = (metrics: Metrics) => [
  metrics.completedAttempts,
  metrics.failedAttempts,
  metrics.abortedAttempts,
];

export const sum = (values: readonly number[]) =>
  values.reduce((total, value) => total + value, 0);

const attempts = (count: number) =>
  `${reported(count)} ${count === 1 ? "attempt" : "attempts"}`;

const endings: Record<Outcome, (count: number) => string> = {
  Completed: () => "ended with a result",
  Failed: () => "ended with an error",
  Aborted: (count) =>
    count === 1
      ? "was stopped before it finished"
      : "were stopped before they finished",
};

/** One figure: what the chart shows and what it means. */
export interface DayFigure {
  /** Which figure of which machine, stable while the figures change. */
  readonly key: string;
  readonly text: string;
  readonly says: string;
}

const figure = (key: string, text: string, says: string): DayFigure => ({
  key,
  text,
  says,
});

export function outcomeFigure(
  host: HostCapacityEntry,
  outcome: Outcome,
  count: number,
): DayFigure {
  return figure(
    `${host.hostId}:${outcome.toLowerCase()}`,
    "",
    `${outcome}: ${attempts(count)} on ${host.displayName} ${endings[outcome](count)} ${DAY}.`,
  );
}

/** The link from a part of the bar to its items in Work. */
export const SHOW_ITEMS = "Show these items";

/** What Work lists for a part of the bar: "4 attempts on 3 items · Failed on
 * build-1 · last 24 hours", and before the answer, which part it is. */
export function endedSummary(
  outcome: Outcome,
  machine: string,
  counted?: { attempts: number; items: number; partial?: true },
): string {
  const which = `${outcome} on ${machine} · last 24 hours`;
  if (!counted) return which;
  const items = `${reported(counted.items)} ${counted.items === 1 ? "item" : "items"}`;
  const hidden = counted.partial ? " · some are not shown to you" : "";
  return `${attempts(counted.attempts)} on ${items} · ${which}${hidden}`;
}

/** "6 completed · 3 failed · 1 aborted", in the order of the bar's parts. */
export function breakdownFigure(
  host: HostCapacityEntry,
  metrics: Metrics,
): DayFigure {
  const counts = attemptsOf(metrics);
  const parts = outcomes.map(
    (outcome, index) =>
      `${reported(counts[index] ?? 0)} ${outcome.toLowerCase()}`,
  );
  // A line may break between the parts, never inside one.
  const shown = parts.map((part) => part.replaceAll(" ", "\u00a0"));
  return figure(
    `${host.hostId}:breakdown`,
    shown.join(" · "),
    `Of the ${attempts(sum(counts))} that ended on ${host.displayName} ${DAY}, ${parts.join(", ")}, in the order of the bar.`,
  );
}

export function totalFigure(
  host: HostCapacityEntry,
  metrics: Metrics,
): DayFigure {
  const total = sum(attemptsOf(metrics));
  return figure(
    `${host.hostId}:total`,
    reported(total),
    `Attempts: ${attempts(total)} ended on ${host.displayName} ${DAY}.`,
  );
}

export function slotFigure(
  host: HostCapacityEntry,
  slotUse: number | null,
): DayFigure {
  if (slotUse === null)
    return figure(
      `${host.hostId}:slots`,
      "Slot use unavailable",
      `Slot use unavailable: Jig cannot tell how busy ${host.displayName}'s slots were in the last 24 hours.`,
    );
  const used = Math.round(slotUse);
  return figure(
    `${host.hostId}:slots`,
    `${used}%`,
    `Slot use: on average ${used}% of ${host.displayName}'s slots ran an attempt ${DAY}.`,
  );
}

/** How long its attempts took and how lately it reported. */
export function machineFacts(host: HostCapacityEntry, now: number): string {
  const metrics = host.metrics24h;
  const ms = metrics?.medianAttemptDurationMs;
  const median =
    ms != null && metrics && sum(attemptsOf(metrics))
      ? `${duration(ms)} median attempt`
      : "Duration unavailable";
  const seen = host.lastSeenAtMs
    ? `last report ${age(host.lastSeenAtMs, now)} ago`
    : "no reports yet";
  return `${median} · ${seen}`;
}

export function machineFigure(host: HostCapacityEntry, now: number): DayFigure {
  return figure(
    `${host.hostId}:name`,
    host.displayName,
    `${host.displayName}: a machine that runs attempts · ${machineFacts(host, now)}.`,
  );
}

export function staleFigure(host: HostCapacityEntry, since: string): DayFigure {
  return figure(
    `${host.hostId}:stale`,
    "No figures in window since ",
    `No figures: Jig has no figures it can show for ${host.displayName} since ${since}.`,
  );
}
