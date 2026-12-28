// Scope: one daily figure on Health as a card with its line over the days
// shown. The line breaks at a day without a value instead of falling to zero.
import { h, svg } from "./dom.ts";
import { icon } from "./icons.ts";

export interface TrendPoint {
  /** The day and its figure in words, or the reason there is none. */
  readonly said: string;
  readonly value: number | undefined;
  readonly partial: boolean;
}

export interface Trend {
  readonly tone: "cycle" | "hours";
  readonly title: string;
  readonly note: string;
  readonly figure: string;
  /** What the line shows, where that is not what the figure is. */
  readonly lineTitle?: string;
  readonly points: readonly TrendPoint[];
}

const width = 230;
const base = 58;
const room = 52;

type Dot = TrendPoint & { readonly x: number; readonly y: number };

/** The days with a value, split where a day has none. */
function runs(points: readonly TrendPoint[]): Dot[][] {
  const highest = Math.max(0, ...points.map(({ value }) => value ?? 0));
  const step = width / Math.max(1, points.length - 1);
  const found: Dot[][] = [[]];
  points.forEach((point, index) => {
    if (point.value === undefined) {
      found.push([]);
      return;
    }
    const share = highest ? point.value / highest : 0;
    found.at(-1)?.push({ ...point, x: index * step, y: base - room * share });
  });
  return found.filter((run) => run.length);
}

function line(points: readonly TrendPoint[], title: string): SVGSVGElement {
  const chart = svg("svg", {
    class: "trend-line",
    viewBox: `-5 0 ${width + 10} 64`,
    role: "img",
    "aria-label": `${title} by day. ${points.map(({ said }) => said).join("; ")}`,
  });
  chart.append(svg("path", { class: "trend-base", d: `M0 ${base}H${width}` }));
  for (const run of runs(points)) {
    const path = run.map(({ x, y }) => `${x.toFixed(1)},${y.toFixed(1)}`);
    const from = run[0]?.x.toFixed(1);
    const to = run.at(-1)?.x.toFixed(1);
    if (run.length > 1)
      chart.append(
        svg("polygon", {
          points: [`${from},${base}`, ...path, `${to},${base}`].join(" "),
        }),
        svg("polyline", { points: path.join(" ") }),
      );
    for (const { x, y, said, partial } of run) {
      const title = svg("title", {});
      title.textContent = said;
      const dot = svg("circle", {
        class: partial ? "trend-partial" : "",
        cx: x.toFixed(1),
        cy: y.toFixed(1),
        r: partial ? 3 : 2.4,
      });
      dot.append(title);
      chart.append(dot);
    }
  }
  return chart;
}

export function trendCard(trend: Trend): HTMLElement {
  const { tone, title, note, figure, lineTitle = title, points } = trend;
  return h(
    "section",
    `health-card health-trend trend-${tone}`,
    h(
      "div",
      "",
      h("h3", "", icon(tone === "cycle" ? "clock" : "health", 17), title),
      h("p", "muted", note),
    ),
    h("strong", "", figure),
    line(points, lineTitle),
  );
}
