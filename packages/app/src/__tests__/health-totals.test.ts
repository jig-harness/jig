import { expect, test } from "bun:test";
import type {
  HealthDayTotals,
  HealthTotalsPayload,
} from "@jig/protocol/health-totals";
import { useDocument } from "./dom.ts";
import { NOW, scope } from "./fixtures.ts";
import { setup } from "./health-case.ts";

useDocument();

const DAY = 86_400_000;
const HOUR = 3_600_000;
const TODAY = Math.floor(NOW / DAY) * DAY;

function buildSeries(
  days: 7 | 14,
  overrides: Readonly<Record<number, Partial<HealthDayTotals>>> = {},
): HealthTotalsPayload {
  const series: HealthDayTotals[] = Array.from({ length: days }, (_, i) => {
    const offset = days - 1 - i;
    const dayStartMs = TODAY - offset * DAY;
    return {
      dayStartMs,
      merges: { kind: "absent", missing: 0 },
      cycleTimeMs: { kind: "absent", missing: 0 },
      agentDurationMs: { kind: "absent", missing: 0 },
      ...overrides[offset],
    };
  });
  return {
    ...scope,
    days,
    covers: ["example/app"],
    keptFromMs: TODAY - 90 * DAY,
    firstMergeSeenAtMs: null,
    series,
  };
}

const date = (offset: number) =>
  new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  }).format(TODAY - offset * DAY);

function trendsOf(root: HTMLElement): string[] {
  return [...root.querySelectorAll(".health-trend")].map((card) =>
    ["h3", "p", "strong"]
      .map((part) => card.querySelector(part)?.textContent)
      .join(" | "),
  );
}

test("Health renders 7d and 14d totals, names gaps, and updates readout on day click", async () => {
  const requested: (7 | 14)[] = [];
  const view = setup({
    healthTotals: async (days) => {
      requested.push(days);
      return buildSeries(days, {
        0: {
          merges: { kind: "measured", total: 3, count: 3, missing: 0 },
          cycleTimeMs: {
            kind: "measured",
            total: 4 * HOUR,
            count: 2,
            missing: 1,
          },
          agentDurationMs: {
            kind: "measured",
            total: 5 * HOUR,
            count: 4,
            missing: 0,
          },
        },
        2: {
          merges: { kind: "measured", total: 1, count: 1, missing: 0 },
          cycleTimeMs: {
            kind: "measured",
            total: 2 * HOUR,
            count: 1,
            missing: 0,
          },
          agentDurationMs: {
            kind: "measured",
            total: 1.5 * HOUR,
            count: 1,
            missing: 0,
          },
        },
      });
    },
  });
  try {
    await view.settled();
    expect(requested).toEqual([7]);
    expect(
      view.fleet.root.querySelector(".health-merged h2")?.textContent,
    ).toBe("4 merged PRs");
    expect(view.text()).toContain(
      `5 of 7 days without merge evidence (shown as gaps, never zero): ${date(6)}–${date(3)}, ${date(1)}.`,
    );
    expect(trendsOf(view.fleet.root)).toEqual([
      "Average cycle | First launch to merge · 1 unmeasured | 2h",
      "Agent hours | Time agents ran | 6.5h",
    ]);

    // Clicking a gap day (index 5 = yesterday) names "No evidence", never zero.
    const bars = view.fleet.root.querySelectorAll<HTMLButtonElement>(
      ".health-bars .health-bar",
    );
    expect(bars).toHaveLength(7);
    expect(bars[5]?.getAttribute("aria-label")).toContain("no evidence (gap)");
    bars[5]?.click();
    const detail = view.fleet.root.querySelector(".health-day-detail");
    expect(detail?.textContent).toContain("No evidence");
    expect(detail?.textContent).not.toContain("0 merged");

    // Switching to 14d requests the 14-day window and renders 14 day bars.
    const toggle14 = [...view.fleet.action.querySelectorAll("button")].find(
      (btn) => btn.textContent === "14d",
    );
    toggle14?.click();
    await view.settled();
    expect(requested).toEqual([7, 14]);
    expect(
      view.fleet.root.querySelectorAll(".health-bars .health-bar"),
    ).toHaveLength(14);
  } finally {
    view.fleet.dispose();
  }
});

test("Health names withheld and withdrawn totals instead of making them smaller or zero", async () => {
  const view = setup({
    healthTotals: async (days) =>
      buildSeries(days, {
        0: {
          merges: { kind: "measured", total: 2, count: 2, missing: 0 },
          cycleTimeMs: { kind: "withheld" },
          agentDurationMs: { kind: "withdrawn", atMs: NOW - HOUR },
        },
        1: {
          merges: { kind: "withheld" },
          cycleTimeMs: { kind: "withheld" },
          agentDurationMs: { kind: "withheld" },
        },
      }),
  });
  try {
    await view.settled();
    expect(
      view.fleet.root.querySelector(".health-merged h2")?.textContent,
    ).toBe("Withheld merged PRs");
    expect(view.text()).toContain(
      `Some totals rest on work outside your grant and are withheld: ${date(1)}–${date(0)}.`,
    );
    expect(view.text()).toContain(
      `Some days were withdrawn after evidence was purged: ${date(0)}.`,
    );
    expect(trendsOf(view.fleet.root)).toEqual([
      "Average cycle | First launch to merge | Withheld",
      "Agent hours | Time agents ran | Withheld",
    ]);
    const withheldBar = view.fleet.root.querySelector(".health-bar-withheld");
    expect(withheldBar).not.toBeNull();
  } finally {
    view.fleet.dispose();
  }
});

test("Health shows No evidence (never zero) when all days in window are empty", async () => {
  const view = setup({
    healthTotals: async (days) => buildSeries(days),
  });
  try {
    await view.settled();
    expect(
      view.fleet.root.querySelector(".health-merged h2")?.textContent,
    ).toBe("No evidence merged PRs");
    expect(view.text()).toContain(
      "No merge facts recorded in the last 7 days. Days without evidence stay gaps, never zero.",
    );
    expect(trendsOf(view.fleet.root)).toEqual([
      "Average cycle | First launch to merge | No evidence",
      "Agent hours | Time agents ran | No evidence",
    ]);
    expect(
      view.fleet.root.querySelector(".trend-line :is(polyline, circle)"),
    ).toBeNull();
  } finally {
    view.fleet.dispose();
  }
});

test("day selection updates live detail in place and failed window switch clears stale chart", async () => {
  const view = setup({
    healthTotals: async (days) => {
      if (days === 14) throw new Error("server unavailable");
      return buildSeries(7, {
        0: { merges: { kind: "measured", total: 2, count: 2, missing: 0 } },
        1: { merges: { kind: "measured", total: 5, count: 5, missing: 0 } },
      });
    },
  });
  try {
    await view.settled();
    const barsBefore =
      view.fleet.root.querySelectorAll<HTMLButtonElement>("button.health-bar");
    const liveRegion = view.fleet.root.querySelector(".health-day-detail");
    const dayBtn = barsBefore[5];
    expect(dayBtn).toBeDefined();
    expect(liveRegion).not.toBeNull();
    dayBtn?.click();
    // Same DOM nodes stay mounted so focus and aria-live announcements hold.
    expect(view.fleet.root.querySelector(".health-day-detail")).toBe(
      liveRegion,
    );
    expect(view.fleet.root.querySelectorAll("button.health-bar")[5]).toBe(
      dayBtn,
    );
    expect(dayBtn?.getAttribute("aria-pressed")).toBe("true");
    expect(liveRegion?.textContent).toContain("5 merged");

    // Switching to 14d clears the 7d series and shows an error when 14d fails.
    const btn14 = Array.from(view.fleet.action.querySelectorAll("button")).find(
      (b) => b.textContent === "14d",
    );
    btn14?.click();
    await view.settled();
    expect(view.fleet.root.querySelector(".health-bars")).toBeNull();
    expect(trendsOf(view.fleet.root)).toEqual([]);
    expect(view.text()).toContain("Daily totals unavailable.");
    expect(view.fleet.action.hidden).toBe(false);
    expect(btn14?.getAttribute("aria-pressed")).toBe("true");
  } finally {
    view.fleet.dispose();
  }
});

test("the day the Hub began to record merges, any day before it and today are partial", async () => {
  const merged = (total: number) => ({
    merges: { kind: "measured", total, count: total, missing: 0 } as const,
  });
  const view = setup({
    healthTotals: async (days) => ({
      ...buildSeries(days, {
        0: merged(0),
        1: merged(1000),
        2: {
          ...merged(3),
          cycleTimeMs: {
            kind: "measured",
            total: 6 * HOUR,
            count: 3,
            missing: 0,
          },
        },
        5: merged(1),
      }),
      firstMergeSeenAtMs: TODAY - 2 * DAY + 20 * HOUR,
    }),
  });
  try {
    await view.settled();
    const bars = [
      ...view.fleet.root.querySelectorAll<HTMLButtonElement>(".health-bar"),
    ];
    const said = bars.map((bar) => bar.getAttribute("aria-label") ?? "");
    expect(said[1]).toContain("partial day, at least 1 merged PRs");
    expect(said[4]).toContain("partial day, at least 3 merged PRs");
    expect(said[5]).toEndWith("UTC: 1,000 merged PRs");
    expect(said[6]).toContain("so far today 0 merged PRs");
    expect(bars[4]?.querySelector(".health-bar-count")?.textContent).toBe("3+");
    const heights = bars.map(
      (bar) => bar.querySelector<HTMLElement>(".health-bar-fill")?.style.height,
    );
    expect(heights.slice(4)).toEqual(["0.3%", "100%", undefined]);
    // Today's zero so far must not look like a whole day's zero.
    expect(
      bars[6]?.querySelector(".health-bar-partial .health-bar-mark"),
    ).not.toBeNull();
    // More merges can lower an average, so a partial one is no lower bound.
    const cycle = view.fleet.root.querySelector(".trend-cycle .trend-line");
    expect(cycle?.getAttribute("aria-label")).toContain(": 2h, partial day; ");
    bars[4]?.click();
    expect(
      view.fleet.root.querySelector(".health-day-detail")?.textContent,
    ).toContain("Partial day · 3 merged");
    expect(view.text()).toContain("That day and earlier days are partial.");
  } finally {
    view.fleet.dispose();
  }
});

test("a trend's line breaks at a day without evidence and names each day", async () => {
  const cycled = (hours: number, count = 2) => ({
    cycleTimeMs: {
      kind: "measured",
      total: hours * count * HOUR,
      count,
      missing: 0,
    } as const,
  });
  const view = setup({
    healthTotals: async (days) =>
      buildSeries(days, {
        0: cycled(1),
        1: cycled(4),
        3: cycled(2, 6),
        4: { cycleTimeMs: { kind: "withheld" } },
        5: cycled(2),
        6: cycled(3),
      }),
  });
  try {
    await view.settled();
    const line = view.fleet.root.querySelector(".trend-cycle .trend-line");
    const runs = [...(line?.querySelectorAll("polyline") ?? [])].map(
      (run) => run.getAttribute("points")?.split(" ").length,
    );
    expect(runs).toEqual([2, 2]);
    expect(line?.querySelectorAll("circle")).toHaveLength(5);
    // Days of equal averages are equally high, however many merges they had.
    const heights = [...(line?.querySelectorAll("circle") ?? [])].map((dot) =>
      dot.getAttribute("cy"),
    );
    expect(heights[1]).toBe(heights[2] ?? "");
    const dots = [...(line?.querySelectorAll("circle title") ?? [])].map(
      (title) => title.textContent?.replace(/^\w+ \d+: /, ""),
    );
    expect(dots).toEqual(["3h", "2h", "2h", "4h", "1h, so far today"]);
    const label = line?.getAttribute("aria-label") ?? "";
    expect(label).toStartWith("Average cycle by day. ");
    expect(label).toContain(": No evidence; ");
    expect(label).toContain(": Withheld; ");
    expect(line?.querySelectorAll(".trend-partial")).toHaveLength(1);
  } finally {
    view.fleet.dispose();
  }
});

test("the cycle card gives the Hub's median, and says that its chart shows averages", async () => {
  const merged = { kind: "measured", total: 3, count: 3, missing: 0 } as const;
  const view = setup({
    healthTotals: async (days) => ({
      ...buildSeries(days, {
        0: {
          merges: merged,
          cycleTimeMs: {
            kind: "measured",
            total: 33 * HOUR,
            count: 3,
            missing: 0,
          },
        },
        1: { merges: merged, cycleTimeMs: { kind: "absent", missing: 3 } },
        2: { merges: merged, cycleTimeMs: { kind: "absent", missing: 3 } },
        // A day known to be without merges lacks no cycle time.
        3: { merges: { ...merged, total: 0 } },
      }),
      cycleMedian: {
        kind: "measured",
        medianMs: 2 * HOUR,
        count: 3,
        missing: 6,
      },
    }),
  });
  try {
    await view.settled();
    expect(trendsOf(view.fleet.root)[0]).toBe(
      "Median cycle | First launch to merge · chart: daily average · 6 unmeasured | 2h",
    );
    expect(
      view.fleet.root
        .querySelector(".trend-cycle .trend-line")
        ?.getAttribute("aria-label"),
    ).toStartWith("Average cycle by day. ");
    expect(view.text()).toContain(
      `Merged, but cycle time unknown: ${date(2)}–${date(1)}.`,
    );
  } finally {
    view.fleet.dispose();
  }
});

test.each([
  [{ kind: "withheld" }, " | Withheld"],
  [{ kind: "withdrawn", atMs: NOW }, " | Withdrawn"],
  [{ kind: "absent", missing: 0 }, " | No evidence"],
  [{ kind: "absent", missing: 4 }, " · 4 unmeasured | No evidence"],
] as const)(
  "a median the Hub does not give is named: %j",
  async (cycleMedian, said) => {
    const view = setup({
      healthTotals: async (days) => ({ ...buildSeries(days), cycleMedian }),
    });
    try {
      await view.settled();
      expect(trendsOf(view.fleet.root)[0]).toBe(
        `Median cycle | First launch to merge · chart: daily average${said}`,
      );
    } finally {
      view.fleet.dispose();
    }
  },
);
