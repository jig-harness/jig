// Scope: Last 24 hours and the review rounds in a real browser at phone width
// (390 px, light and dark). Every figure of the day explains itself by hover,
// focus and tap, inside a phone's width; a thin part keeps its target; a part
// of a bar links to its items in Work by pointer, keyboard and finger; and the
// review rounds hold their room while read.
import { expect, test } from "bun:test";
import {
  checkDayChartWidth,
  DAY_CHART_TIMEOUT_MS,
} from "./dashboard-day-chart-fixture.ts";

test(
  "Last 24 hours explains every figure, and the rounds hold their room on a phone",
  async () => {
    expect(await checkDayChartWidth(390)).toEqual([]);
  },
  DAY_CHART_TIMEOUT_MS,
);
