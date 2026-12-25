// Scope: 7-day and 14-day daily totals on Health (merged PRs, cycle time, and
// agent hours). A day without evidence stays a gap (never zero), and any total
// resting on work outside the viewer's grant is named as withheld.
import type {
  HealthDayTotals,
  HealthMeasuredValue,
  HealthMedianValue,
  HealthTotalsPayload,
} from "@jig/protocol/health-totals";
import { button, h, paint } from "./dom.ts";
import { duration, reported } from "./health-model.ts";
import { type TrendPoint, trendCard } from "./health-trend.ts";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import { diagnostic, ViewerError } from "./protocol.ts";

const readMs = 30_000;
const unservedMs = 20 * readMs;
const hourMs = 3_600_000;

const utcDate = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});
const utcDayNum = new Intl.DateTimeFormat("en-US", {
  day: "numeric",
  timeZone: "UTC",
});

const utcMoment = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
  timeZone: "UTC",
});

/** Why the figures of a day are not the whole day, if they are not. */
type PartialDay = "running" | "collecting";

function partialOf(
  { dayStartMs }: HealthDayTotals,
  { firstMergeSeenAtMs, serverTimeMs }: HealthTotalsPayload,
): PartialDay | undefined {
  if (firstMergeSeenAtMs !== null && dayStartMs <= firstMergeSeenAtMs)
    return "collecting";
  return serverTimeMs < dayStartMs + 24 * hourMs ? "running" : undefined;
}

const PARTIAL_WORDS: Readonly<Record<PartialDay, string>> = {
  running: "so far today",
  collecting: "partial day, at least",
};
/** For a daily average too, which later merges can lower as well as raise. */
const PARTIAL_TREND_WORDS: Readonly<Record<PartialDay, string>> = {
  running: "so far today",
  collecting: "partial day",
};

type WindowSummary =
  | {
      readonly kind: "measured";
      readonly total: number;
      readonly count: number;
      readonly missing: number;
    }
  | { readonly kind: "absent"; readonly missing: number }
  | { readonly kind: "withheld" }
  | { readonly kind: "withdrawn"; readonly atMs: number };

function summarize(values: readonly HealthMeasuredValue[]): WindowSummary {
  let total = 0;
  let count = 0;
  let missing = 0;
  let withdrawnAtMs: number | undefined;
  for (const value of values) {
    if (value.kind === "withheld") return { kind: "withheld" };
    if (value.kind === "withdrawn") {
      withdrawnAtMs = Math.max(withdrawnAtMs ?? 0, value.atMs);
      continue;
    }
    if (value.kind === "absent") missing += value.missing;
    else {
      total += value.total;
      count += value.count;
      missing += value.missing;
    }
  }
  if (withdrawnAtMs !== undefined)
    return { kind: "withdrawn", atMs: withdrawnAtMs };
  if (count === 0) return { kind: "absent", missing };
  return { kind: "measured", total, count, missing };
}

function formatHours(ms: number): string {
  if (ms === 0) return "0h";
  const hours = ms / hourMs;
  if (hours < 0.1) return "<0.1h";
  return `${hours.toFixed(1).replace(/\.0$/, "")}h`;
}

function stateLabel({ kind }: Pick<HealthMeasuredValue, "kind">): string {
  switch (kind) {
    case "absent":
      return "No evidence";
    case "withheld":
      return "Withheld";
    case "withdrawn":
      return "Withdrawn";
    case "measured":
      return "";
  }
}

type Figure = (value: HealthMeasuredValue | WindowSummary) => string;

const cycleFigure: Figure = (value) =>
  value.kind === "measured"
    ? duration(Math.round(value.total / value.count))
    : stateLabel(value);

const hoursFigure: Figure = (value) =>
  value.kind === "measured" ? formatHours(value.total) : stateLabel(value);

const medianFigure = (value: HealthMedianValue) =>
  value.kind === "measured" ? duration(value.medianMs) : stateLabel(value);

function unmeasured(
  value: HealthMeasuredValue | HealthMedianValue | WindowSummary,
): string {
  return value.kind === "measured" && value.missing > 0
    ? `${reported(value.missing)} unmeasured`
    : "";
}

function withGap(figure: Figure, value: HealthMeasuredValue): string {
  const gap = unmeasured(value);
  return gap ? `${figure(value)} (${gap})` : figure(value);
}

function formatDayMerges(value: HealthMeasuredValue): string {
  if (value.kind !== "measured") return stateLabel(value);
  return `${reported(value.total)} merged`;
}

function formatRange(series: readonly HealthDayTotals[]): string {
  const first = series[0];
  const last = series.at(-1);
  if (!first || !last) return "";
  return `${utcDate.format(first.dayStartMs)}–${utcDate.format(last.dayStartMs)} UTC`;
}

/** The days that are so, by their dates, with those in a row as one range. */
function daysNamed(
  series: readonly HealthDayTotals[],
  isSo: (day: HealthDayTotals) => boolean,
): string {
  const ranges: { from: number; to: number }[] = [];
  for (const [index, day] of series.entries()) {
    if (!isSo(day)) continue;
    const last = ranges.at(-1);
    if (last?.to === index - 1) last.to = index;
    else ranges.push({ from: index, to: index });
  }
  const dateOf = (index: number) =>
    utcDate.format(series[index]?.dayStartMs ?? 0);
  return ranges
    .map(({ from, to }) =>
      from === to ? dateOf(from) : `${dateOf(from)}–${dateOf(to)}`,
    )
    .join(", ");
}

const anyIs =
  (kind: HealthMeasuredValue["kind"]) =>
  ({ merges, cycleTimeMs, agentDurationMs }: HealthDayTotals) =>
    [merges, cycleTimeMs, agentDurationMs].some((value) => value.kind === kind);

/** What the figures leave out, each with the days it is about. */
function windowNotes(series: readonly HealthDayTotals[]): string[] {
  const withheld = daysNamed(series, anyIs("withheld"));
  const withdrawn = daysNamed(series, anyIs("withdrawn"));
  const isGap = ({ merges }: HealthDayTotals) => merges.kind === "absent";
  const gaps = series.filter(isGap).length;
  // A day without merges has no cycle time to miss.
  const untimed = daysNamed(
    series,
    ({ merges, cycleTimeMs }) =>
      merges.kind === "measured" &&
      merges.total > 0 &&
      cycleTimeMs.kind === "absent",
  );
  const gapNote =
    gaps === series.length
      ? `No merge facts recorded in the last ${series.length} days. Days without evidence stay gaps, never zero.`
      : `${reported(gaps)} of ${series.length} days without merge evidence (shown as gaps, never zero): ${daysNamed(series, isGap)}.`;
  return [
    ...(withheld
      ? [
          `Some totals rest on work outside your grant and are withheld: ${withheld}.`,
        ]
      : []),
    ...(withdrawn
      ? [`Some days were withdrawn after evidence was purged: ${withdrawn}.`]
      : []),
    ...(gaps > 0 ? [gapNote] : []),
    ...(untimed ? [`Merged, but cycle time unknown: ${untimed}.`] : []),
  ];
}

function unknownFigures(): HTMLElement {
  return h(
    "ul",
    "health-readout",
    h("li", "", "Average cycle · Unknown"),
    h("li", "", "Agent hours · Unknown"),
  );
}

function fallbackCard(): HTMLElement[] {
  return [
    h("h2", "", h("strong", "", "Unknown"), " merged PRs"),
    h(
      "p",
      "muted",
      "Jig does not report when a pull request merged yet, so there is no chart to draw.",
    ),
    unknownFigures(),
  ];
}

function dayButton(
  day: HealthDayTotals,
  maxMerges: number,
  partial: PartialDay | undefined,
  selected: boolean,
  onSelect: () => void,
): HTMLElement {
  const label = utcDate.format(day.dayStartMs);
  const num = utcDayNum.format(day.dayStartMs);
  const { merges } = day;
  let bar: HTMLElement;
  let aria: string;
  if (merges.kind === "measured") {
    const pct = maxMerges > 0 ? (merges.total / maxMerges) * 100 : 0;
    const fill = h("i", "health-bar-fill");
    fill.style.height = `${pct}%`;
    bar = h(
      "span",
      "health-bar-track",
      h(
        "b",
        "health-bar-count",
        `${reported(merges.total)}${partial === "collecting" ? "+" : ""}`,
      ),
      merges.total > 0 ? fill : !!partial && h("i", "health-bar-mark"),
    );
    if (partial) bar.classList.add("health-bar-partial");
    aria = `${label} UTC: ${partial ? `${PARTIAL_WORDS[partial]} ` : ""}${reported(merges.total)} merged PRs`;
  } else if (merges.kind === "withheld") {
    bar = h(
      "span",
      "health-bar-track health-bar-withheld",
      h("b", "health-bar-count", "?"),
      h("i", "health-bar-mark"),
    );
    aria = `${label} UTC: withheld`;
  } else if (merges.kind === "withdrawn") {
    bar = h(
      "span",
      "health-bar-track health-bar-withdrawn",
      h("b", "health-bar-count", "×"),
      h("i", "health-bar-mark"),
    );
    aria = `${label} UTC: withdrawn`;
  } else {
    bar = h(
      "span",
      "health-bar-track health-bar-gap",
      h("b", "health-bar-count", "—"),
      h("i", "health-bar-mark"),
    );
    aria = `${label} UTC: no evidence (gap)`;
  }
  const btn = h("button", "health-bar", bar, h("small", "", num));
  btn.type = "button";
  btn.dataset.focus = `health-day-${day.dayStartMs}`;
  btn.dataset.day = String(day.dayStartMs);
  btn.setAttribute("aria-pressed", String(selected));
  btn.setAttribute("aria-label", aria);
  btn.addEventListener("click", onSelect);
  return btn;
}

function detailNodes(
  day: HealthDayTotals,
  partial: PartialDay | undefined,
): (Node | string)[] {
  return [
    h("b", "", `${utcDate.format(day.dayStartMs)} UTC`),
    partial ? ` · ${partial === "running" ? "So far" : "Partial day"}` : "",
    ` · ${formatDayMerges(day.merges)} · Cycle: ${withGap(cycleFigure, day.cycleTimeMs)} · Agent: ${withGap(hoursFigure, day.agentDurationMs)}`,
  ];
}

/** The words and the figure of the cycle card: the median of the window's merges
 * where the Hub gives one, and their average where it does not yet. */
function cycleWords(
  median: HealthMedianValue | undefined,
  average: WindowSummary,
) {
  const words = (
    title: string,
    note: string,
    figure: string,
    value: HealthMedianValue | WindowSummary,
  ) => ({
    title,
    note: [note, unmeasured(value)].filter(Boolean).join(" · "),
    figure,
  });
  return median
    ? words(
        "Median cycle",
        "First launch to merge · line: daily average",
        medianFigure(median),
        median,
      )
    : words(
        "Average cycle",
        "First launch to merge",
        cycleFigure(average),
        average,
      );
}

function trends(
  totals: HealthTotalsPayload,
  cycle: WindowSummary,
  hours: WindowSummary,
): HTMLElement[] {
  const points = (
    read: (day: HealthDayTotals) => HealthMeasuredValue,
    figure: Figure,
    height: (value: { total: number; count: number }) => number,
  ): TrendPoint[] =>
    totals.series.map((day) => {
      const value = read(day);
      const partial = partialOf(day, totals);
      const said = `${utcDate.format(day.dayStartMs)}: ${withGap(figure, value)}`;
      return {
        said: partial ? `${said}, ${PARTIAL_TREND_WORDS[partial]}` : said,
        value: value.kind === "measured" ? height(value) : undefined,
        partial: !!partial,
      };
    });
  return [
    trendCard({
      tone: "cycle",
      ...cycleWords(totals.cycleMedian, cycle),
      lineTitle: "Average cycle",
      points: points(
        (day) => day.cycleTimeMs,
        cycleFigure,
        ({ total, count }) => total / count,
      ),
    }),
    trendCard({
      tone: "hours",
      title: "Agent hours",
      note: ["Time agents ran", unmeasured(hours)].filter(Boolean).join(" · "),
      figure: hoursFigure(hours),
      points: points(
        (day) => day.agentDurationMs,
        hoursFigure,
        ({ total }) => total,
      ),
    }),
  ];
}

export class HealthTotalsSection {
  readonly root = h("section", "health-card health-merged");
  readonly trends = h("div", "health-trends");
  /** The choice of days, which stands beside the page's title. */
  readonly action = h("div", "health-window");
  #shown = false;
  /** Whether the Hub has answered for daily totals, so a choice has effect. */
  #served = false;
  readonly #viewer: LiveViewer;
  readonly #detail = h("p", "health-day-detail");
  #scopeEpoch: number;
  #days: 7 | 14 = 7;
  #selectedDayMs: number | undefined;
  #reading: AbortController | undefined;
  #totals: HealthTotalsPayload | undefined;
  #problem: string | undefined;
  #readFrom = 0;

  constructor(viewer: LiveViewer) {
    this.#viewer = viewer;
    this.#scopeEpoch = viewer.state.scopeEpoch;
    this.#detail.setAttribute("aria-live", "polite");
    this.action.setAttribute("role", "group");
    this.action.setAttribute("aria-label", "Days shown");
    for (const days of [7, 14] as const) {
      const choice = button(`${days}d`, "");
      choice.dataset.focus = `health-window-${days}`;
      choice.setAttribute("aria-pressed", String(this.#days === days));
      choice.addEventListener("click", () => {
        for (const other of this.action.children)
          other.setAttribute("aria-pressed", String(other === choice));
        this.#chooseWindow(days);
      });
      this.action.append(choice);
    }
    this.#render(viewer.state);
  }

  /** Hides everything this section draws from a viewer who may not read it. */
  show(shown: boolean): void {
    this.#shown = shown;
    this.root.hidden = !shown;
    this.trends.hidden = !shown || !this.trends.childElementCount;
    this.action.hidden = !shown || !this.#served;
  }

  update(state: LiveState, allowed: boolean): void {
    this.#shown = allowed;
    if (state.scopeEpoch !== this.#scopeEpoch) {
      this.#scopeEpoch = state.scopeEpoch;
      this.#forget();
    }
    const { now, phase } = state;
    const from = Math.max(this.#readFrom, this.#viewer.capacityFrom);
    if (allowed && phase === "live" && !this.#reading && now >= from)
      void this.#read();
    this.#render(state);
  }

  dispose(): void {
    this.#reading?.abort();
    this.#reading = undefined;
  }

  #forget(): void {
    this.dispose();
    this.#totals = undefined;
    this.#selectedDayMs = undefined;
    this.#problem = undefined;
    this.#served = false;
    this.#readFrom = 0;
  }

  #chooseWindow(days: 7 | 14): void {
    if (this.#days === days) return;
    this.#days = days;
    this.#totals = undefined;
    this.#selectedDayMs = undefined;
    this.dispose();
    this.#readFrom = 0;
    this.#problem = undefined;
    if (this.#viewer.state.phase === "live") void this.#read();
    this.#render(this.#viewer.state);
  }

  #selectDay(day: HealthDayTotals): void {
    this.#selectedDayMs = day.dayStartMs;
    for (const button of this.root.querySelectorAll("button[data-day]"))
      button.setAttribute(
        "aria-pressed",
        String(button.getAttribute("data-day") === String(day.dayStartMs)),
      );
    this.#detail.replaceChildren(
      ...detailNodes(day, this.#totals && partialOf(day, this.#totals)),
    );
  }

  async #read(): Promise<void> {
    const reading = new AbortController();
    this.#reading = reading;
    const requestedDays = this.#days;
    let nextMs = readMs;
    try {
      const totals = await this.#viewer.healthTotals(
        requestedDays,
        reading.signal,
      );
      if (reading.signal.aborted || requestedDays !== this.#days) return;
      this.#totals = totals;
      this.#served = true;
      this.#problem = undefined;
    } catch (error) {
      if (reading.signal.aborted) return;
      if (error instanceof ViewerError && error.code === "not-found") {
        this.#totals = undefined;
        this.#problem = undefined;
        this.#served = false;
        nextMs = unservedMs;
      } else if (this.#viewer.state.phase !== "live") nextMs = 0;
      else {
        this.#served = true;
        this.#problem = diagnostic(error, "Daily totals unavailable.");
      }
    }
    this.#reading = undefined;
    const { state } = this.#viewer;
    this.#readFrom = state.now + nextMs;
    this.#render(state);
  }

  #renderPending(phase: LiveState["phase"]): void {
    paint(this.trends, []);
    if (!this.#reading && !this.#problem) {
      paint(this.root, fallbackCard());
      return;
    }
    const status =
      phase === "live"
        ? (this.#problem ?? `Loading ${this.#days}-day totals…`)
        : "Not live. Waiting to reload totals.";
    paint(this.root, [
      h("h2", "", h("strong", "", "Unknown"), " merged PRs"),
      h("p", "checking-text", status),
      unknownFigures(),
    ]);
  }

  #render({ phase }: LiveState): void {
    const totals = this.#totals;
    if (totals?.days === this.#days) this.#renderTotals(totals, phase);
    else this.#renderPending(phase);
    this.show(this.#shown);
  }

  #renderTotals(totals: HealthTotalsPayload, phase: LiveState["phase"]): void {
    const { firstMergeSeenAtMs: since, series } = totals;
    const merges = summarize(series.map((d) => d.merges));
    const cycle = summarize(series.map((d) => d.cycleTimeMs));
    const hours = summarize(series.map((d) => d.agentDurationMs));
    const maxMerges = Math.max(
      0,
      ...series.map((d) => (d.merges.kind === "measured" ? d.merges.total : 0)),
    );
    const selected =
      series.find((d) => d.dayStartMs === this.#selectedDayMs) ?? series.at(-1);
    const headline =
      merges.kind === "measured" ? reported(merges.total) : stateLabel(merges);

    const bars = h(
      "div",
      "health-bars",
      ...series.map((day) =>
        dayButton(
          day,
          maxMerges,
          partialOf(day, totals),
          selected?.dayStartMs === day.dayStartMs,
          () => this.#selectDay(day),
        ),
      ),
    );
    bars.setAttribute("role", "group");
    bars.setAttribute(
      "aria-label",
      `Daily merged pull requests (${totals.days} days)`,
    );

    const problem =
      phase === "live" ? this.#problem : "Not live. Showing last report.";
    if (selected)
      this.#detail.replaceChildren(
        ...detailNodes(selected, partialOf(selected, totals)),
      );
    else this.#detail.replaceChildren();

    paint(this.root, [
      h(
        "div",
        "health-heading",
        h("h2", "", h("strong", "", headline), " merged PRs"),
        h("span", "eyebrow", formatRange(series)),
      ),
      ...(problem ? [h("p", "checking-text", problem)] : []),
      ...windowNotes(series).map((note) => h("p", "muted", note)),
      ...(since === null || since < (series[0]?.dayStartMs ?? 0)
        ? []
        : [
            h(
              "p",
              "muted",
              `First merge recorded ${utcMoment.format(since)} UTC. That day and earlier days are partial.`,
            ),
          ]),
      bars,
      ...(selected ? [this.#detail] : []),
    ]);
    paint(this.trends, trends(totals, cycle, hours));
  }
}
