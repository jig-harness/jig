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
      "5 of 7 days without merge evidence (shown as gaps, never zero).",
    );
    expect(view.text()).toContain("Average cycle · 2h (1 unmeasured)");
    expect(view.text()).toContain("Agent hours · 6.5h");
    expect(view.text()).toContain("Stalled work · Unknown");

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
    const toggle14 = [
      ...view.fleet.root.querySelectorAll<HTMLButtonElement>(
        ".health-window button",
      ),
    ].find((btn) => btn.textContent === "14d");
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
      "Some totals rest on work outside your grant and are withheld.",
    );
    expect(view.text()).toContain("Average cycle · Withheld");
    expect(view.text()).toContain("Agent hours · Withheld");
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
    expect(view.text()).toContain("Average cycle · No evidence");
    expect(view.text()).toContain("Agent hours · No evidence");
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
    const btn14 = Array.from(
      view.fleet.root.querySelectorAll<HTMLButtonElement>(
        ".health-window button",
      ),
    ).find((b) => b.textContent === "14d");
    btn14?.click();
    await view.settled();
    expect(view.fleet.root.querySelector(".health-bars")).toBeNull();
    expect(view.text()).toContain("Daily totals unavailable.");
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
        0: merged(1),
        1: merged(4),
        2: merged(3),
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
    expect(said[5]).toEndWith("UTC: 4 merged PRs");
    expect(said[6]).toContain("so far today 1 merged PRs");
    expect(bars[4]?.querySelector(".health-bar-count")?.textContent).toBe("3+");
    bars[4]?.click();
    expect(
      view.fleet.root.querySelector(".health-day-detail")?.textContent,
    ).toContain("Partial day · 3 merged");
    expect(view.text()).toContain("That day and earlier days are partial.");
  } finally {
    view.fleet.dispose();
  }
});
