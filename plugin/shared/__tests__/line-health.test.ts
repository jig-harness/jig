/**
 * The Health figures (`shared/line-health.ts`): which hosts count towards the
 * slots, how merges reported twice become one, how the cycle time is pooled,
 * and what is said to be missing instead of counted as zero.
 */
import { describe, expect, it } from "bun:test";
import {
  type HealthRow,
  type LineHealthHost,
  lineHealth,
} from "../line-health.ts";
import { isoFromMs, parseMs } from "../time.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const START = parseMs("2026-12-01T00:00:00.000Z");
const at = (hours: number) => isoFromMs(START + hours * HOUR);

const DAYS = [0, 1].map((i) => ({
  day: `2026-12-0${i + 1}`,
  fromMs: START + i * DAY,
  toMs: START + (i + 1) * DAY,
}));

/** A run that ended `hours` after the window's start and took `took` hours. */
const ended = (
  hours: number,
  stage: string,
  target: string,
  cls: string,
  over: Partial<HealthRow> & { took?: number } = {},
): HealthRow => {
  const { took = 0, ...rest } = over;
  return {
    kind: "ended",
    at: at(hours),
    repo: "acme/web",
    stage,
    target,
    class: cls,
    durationMs: took * HOUR,
    ...rest,
  };
};

/** A pickup of `item` that started `hours` after the window's start and opened `pr`. */
const pickup = (hours: number, item: string, pr: number, repo = "acme/web") =>
  ended(hours + 1, "pickup", item, "converged", {
    took: 1,
    repo,
    next: { address: `drive@${repo}#${pr}` },
  });

const merged = (hours: number, pr: number, over: Partial<HealthRow> = {}) =>
  ended(hours, "rearm", `PR #${pr}`, "merged", over);

const host = (
  name: string,
  over: Partial<LineHealthHost> = {},
): LineHealthHost => ({
  host: name,
  name,
  current: true,
  busy: 1,
  slots: 4,
  lastReportAt: at(47),
  ...over,
});

const health = (
  rows: readonly HealthRow[],
  hosts: readonly LineHealthHost[] = [host("east")],
  over: { truncated?: boolean; capacityWithheld?: boolean } = {},
) =>
  lineHealth({
    window: "7d",
    days: DAYS,
    rows,
    hosts,
    truncated: false,
    ...over,
  });

describe("slots across hosts", () => {
  it("adds the current hosts, leaves a stale one out, names it and says the figure is partial", () => {
    const figures = health(
      [],
      [
        host("east", { busy: 2, slots: 4 }),
        host("west", { current: false, busy: 9, slots: 9 }),
      ],
    );
    expect(figures).toMatchObject({
      busy: 2,
      slots: 4,
      partial: true,
      staleHosts: ["west"],
    });
    expect(figures.hosts[1]).toMatchObject({ busy: null, slots: null });
    expect(figures.gaps[0]?.reason).toContain("west");
  });

  it("is whole when every host is current", () => {
    expect(health([], [host("east"), host("west")])).toMatchObject({
      busy: 2,
      slots: 8,
      partial: false,
      staleHosts: [],
      gaps: [],
    });
  });

  it("is partial when a current host does not report its slots", () => {
    const figures = health(
      [],
      [host("east"), host("west", { busy: null, slots: null })],
    );
    expect(figures).toMatchObject({ busy: 1, slots: 4, partial: true });
    expect(figures.gaps[0]?.reason).toContain("west");
  });

  it("is unknown, never zero, when no host is current or none reported", () => {
    for (const hosts of [[host("west", { current: false })], []])
      expect(health([], hosts)).toMatchObject({
        busy: null,
        slots: null,
        partial: true,
      });
  });

  it("withholds the slots from a viewer who may not see them, and says so", () => {
    const figures = health([], [host("east")], { capacityWithheld: true });
    expect(figures).toMatchObject({ busy: null, slots: null });
    expect(figures.hosts[0]).toMatchObject({ busy: null, slots: null });
    expect(figures.gaps).toHaveLength(1);
  });
});

describe("merges", () => {
  it("counts a pull request two hosts reported once, whatever the case of its repository, at its earliest observation", () => {
    const figures = health([
      pickup(0, "#1", 7),
      merged(4, 7),
      merged(6, 7, { repo: "Acme/Web" }),
    ]);
    expect(figures.outcomes.merged).toBe(1);
    expect(figures.days.map((d) => d.merged)).toEqual([1, 0]);
    expect(figures.cycle).toEqual({
      medianMs: 4 * HOUR,
      samples: 1,
      missing: 0,
    });
  });

  it("keeps the same number of two repositories apart", () => {
    const figures = health([merged(4, 7), merged(5, 7, { repo: "acme/docs" })]);
    expect(figures.outcomes.merged).toBe(2);
  });

  it("takes a merge's own record over a follow-up that only implies it", () => {
    const figures = health([
      pickup(0, "#1", 7),
      merged(4, 7),
      ended(30, "followup", "PR #7", "converged", { took: 1 }),
    ]);
    expect(figures.cycle.medianMs).toBe(4 * HOUR);
    const implied = health([
      pickup(0, "#1", 8),
      ended(30, "followup", "PR #8", "converged", { took: 1 }),
    ]);
    expect(implied.cycle.medianMs).toBe(29 * HOUR);
  });

  it("counts a delegated merge", () => {
    expect(
      health([
        {
          kind: "event",
          at: at(3),
          repo: "acme/web",
          stage: "merge",
          target: "PR #9",
          class: "merged",
          event: "delegated merge merged",
          mergeAttempt: { pr: 9 },
        },
      ]).outcomes.merged,
    ).toBe(1);
  });
});

describe("cycle time", () => {
  it("pools the distinct samples before the median, not a median of each repository's", () => {
    // acme/web: 1, 2 and 3 hours (median 2); acme/docs: 10 hours (median 10).
    const rows = [1, 2, 3].flatMap((hours) => [
      pickup(0, `#${hours}`, hours),
      merged(hours, hours),
    ]);
    rows.push(
      pickup(0, "#4", 4, "acme/docs"),
      merged(10, 4, { repo: "acme/docs" }),
    );
    expect(health(rows).cycle).toEqual({
      medianMs: 2.5 * HOUR,
      samples: 4,
      missing: 0,
    });
  });

  it("counts a merge with no known pickup as missing, and has no median without a sample", () => {
    const figures = health([merged(4, 7)]);
    expect(figures.cycle).toEqual({ medianMs: null, samples: 0, missing: 1 });
    expect(figures.gaps.map((gap) => gap.field)).toEqual(["cycle"]);
  });
});

describe("a window's other figures", () => {
  it("sorts each pull request into what became of it", () => {
    const figures = health([
      ended(1, "rearm", "PR #1", "converged"),
      merged(2, 1),
      ended(3, "rearm", "PR #2", "converged"),
      ended(4, "rearm", "PR #3", "parked for a person"),
      ended(5, "rearm", "PR #4", "died"),
    ]);
    expect(figures.outcomes).toEqual({
      ready: 2,
      merged: 1,
      waiting: 2,
      lost: 1,
    });
  });

  it("adds up simultaneous runs in full, cut to the window", () => {
    const figures = health([
      ended(2, "rearm", "PR #1", "converged", { took: 2 }),
      ended(2, "rearm", "PR #2", "converged", { took: 2 }),
      ended(1, "rearm", "PR #3", "converged", { took: 5 }),
    ]);
    expect(figures.agentMs).toBe(5 * HOUR);
  });

  it("counts a stall once while it lasts, and again after other work", () => {
    const stalled = (hours: number) => ({
      ...ended(hours, "rearm", "PR #1", "stalled"),
      kind: "event" as const,
    });
    expect(
      health([
        stalled(1),
        stalled(2),
        ended(3, "rearm", "PR #1", "converged"),
        stalled(26),
      ]).stalls,
    ).toBe(2);
  });

  it("says when the log held more than one request reads", () => {
    const figures = health([], [host("east")], { truncated: true });
    expect(figures).toMatchObject({ truncated: true, partial: true });
    expect(figures.gaps.map((gap) => gap.field)).toEqual(["days"]);
  });
});

describe("a run with no recorded duration", () => {
  it("adds no agent time, and is counted in a gap", () => {
    const figures = health([
      ended(5, "rearm", "PR #7", "converged", { took: 2 }),
      ended(6, "rearm", "PR #8", "converged", { durationMs: null }),
    ]);
    expect(figures).toMatchObject({
      agentMs: 2 * HOUR,
      partial: true,
      gaps: [
        {
          field: "agentMs",
          reason: "runs with no recorded duration, left out: 1",
        },
      ],
    });
  });

  it("dates no merge, and the merge it alone names is counted in a gap", () => {
    const followup = (pr: number) =>
      ended(30, "followup", `PR #${pr}`, "converged", { durationMs: null });
    const figures = health([merged(4, 7), followup(7), followup(8)]);
    expect(figures.outcomes.merged).toBe(1);
    expect(figures.gaps).toContainEqual({
      field: "outcomes",
      reason:
        "merged pull requests left out, as only a follow-up with no recorded duration names them: 1",
    });
  });
});

describe("a host whose report could not be read", () => {
  it("leaves the slots unknown for that reason, not for want of a report", () => {
    const figures = lineHealth({
      window: "7d",
      days: DAYS,
      rows: [],
      hosts: [],
      truncated: false,
      hostsUnread: "the line is not JSON",
    });
    expect(figures).toMatchObject({
      slots: null,
      partial: true,
      gaps: [{ field: "slots", reason: "the line is not JSON" }],
    });
  });
});
