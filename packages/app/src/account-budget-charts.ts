// Scope: the shared reset calendar and the per-window budget scale.
import { type AccountPace, type BudgetGap, WEEK_MS } from "./account-pace.ts";
import { h } from "./dom.ts";

const weekday = new Intl.DateTimeFormat(undefined, {
  weekday: "short",
  timeZone: "UTC",
});
const DAY_MS = WEEK_MS / 7;
const share = (at: number, now: number) =>
  Math.max(0, Math.min(100, ((at - now) * 100) / WEEK_MS));

type Tick = { at: number; label: string };
export function calendarTicks(now: number): Tick[] {
  const midnight = Math.floor(now / DAY_MS) * DAY_MS;
  return Array.from({ length: 7 }, (_, index) => {
    const at = midnight + (index + 1) * DAY_MS;
    return { at, label: weekday.format(at) };
  });
}

function mark(className: string, start: number, width?: number) {
  const node = h("i", className);
  node.style.left = `${start}%`;
  if (width !== undefined) node.style.width = `${width}%`;
  return node;
}

function calendarMarks(ticks: readonly Tick[], now: number, labels = false) {
  return ticks.map(({ at, label }, index) => {
    const position = share(at, now);
    const tick = mark("budget-tick", position);
    if (labels && position >= 8 && position <= 95) {
      tick.textContent = label;
      if (index % 2 === 0) tick.classList.add("budget-tick-alternate");
    }
    return tick;
  });
}

function decorative(element: HTMLElement) {
  element.setAttribute("aria-hidden", "true");
  return element;
}

export function budgetCalendar(ticks: readonly Tick[], now: number) {
  return decorative(
    h(
      "div",
      "budget-calendar",
      h("span", "", "Account"),
      h(
        "span",
        "budget-scale",
        h("span", "budget-now", "Now"),
        ...calendarMarks(ticks, now, true),
      ),
      h("span", "", "Outlook"),
    ),
  );
}

export function budgetLegend() {
  const item = (className: string, text: string) =>
    h("span", "", decorative(h("i", className)), text);
  return h(
    "div",
    "budget-legend",
    item("budget-band", "Budget lasts"),
    item("budget-gap", "Budget gap"),
    item("budget-after-reset", "After reset"),
    item("budget-provisional", "Too early to forecast"),
    item("budget-reset-mark", "Reset"),
  );
}

type Runway = {
  reset: number | null;
  gaps: readonly BudgetGap[];
  forecast: boolean;
  newWindow: boolean;
};

function band(className: string, start: number, end: number) {
  return end > start ? mark(className, start, end - start) : undefined;
}

function gapBands(gaps: readonly BudgetGap[], now: number) {
  return gaps.flatMap(({ starts, ends }, index) => [
    band("budget-gap", share(starts, now), share(ends, now)),
    band(
      "budget-after-reset",
      share(ends, now),
      share(gaps[index + 1]?.starts ?? now + WEEK_MS, now),
    ),
  ]);
}

export function budgetRunway(
  ticks: readonly Tick[],
  now: number,
  { reset, gaps, forecast, newWindow }: Runway,
) {
  const firstGap = gaps[0];
  const boundary = reset === null ? 0 : share(reset, now);
  const knownResets = new Set([reset, ...gaps.map(({ ends }) => ends)]);
  return decorative(
    h(
      "span",
      "budget-runway",
      ...calendarMarks(ticks, now),
      firstGap && band("budget-band", 0, share(firstGap.starts, now)),
      ...gapBands(gaps, now),
      !firstGap && forecast && band("budget-band", 0, boundary),
      newWindow && band("budget-provisional", 0, boundary),
      !firstGap &&
        (forecast || newWindow) &&
        band("budget-after-reset", boundary, 100),
      ...[...knownResets].flatMap((at) =>
        at !== null && at > now && at <= now + WEEK_MS
          ? [mark("budget-reset-mark", share(at, now))]
          : [],
      ),
    ),
  );
}

export function budgetBalance(pace: AccountPace, old: boolean) {
  const { left, reserve } = pace;
  const balance = left ?? 0;
  return decorative(
    h(
      "span",
      `budget-balance${left === null ? " budget-unread" : ""}${old ? " budget-old" : ""}`,
      reserve > 0 && mark("budget-reserve", 0, Math.min(reserve, balance)),
      balance > reserve && mark("budget-band", reserve, balance - reserve),
      reserve > 0 && mark("budget-reserve-boundary", reserve),
      pace.kind === "forecast" && mark("budget-clock", pace.marker),
    ),
  );
}
