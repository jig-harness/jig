/**
 * The measures' arithmetic: bounds that keep open and unknown work, and the
 * difference between a field that was not collected and one that was
 * collected as empty.
 */
import { describe, expect, it } from "bun:test";
import type { Change } from "./evidence.ts";
import {
  bounds,
  coverage,
  HOUR,
  MEASURES,
  summarise,
  tally,
  tile,
} from "./measures.ts";
import { DEFAULT_PROTOCOL as P } from "./protocol.ts";

const T0 = Date.parse("2026-03-02T00:00:00Z");
const CUT = T0 + 30 * 24 * HOUR;

function change(over: Partial<Change> = {}): Change {
  return {
    id: "c",
    workload: "feature",
    scope: "api",
    owner: "alice",
    started: T0,
    ended: T0 + 24 * HOUR,
    outcome: "merged",
    ...over,
  };
}
const measure = (id: string) => {
  const m = MEASURES.find((x) => x.id === id);
  if (!m) throw new Error(id);
  return m;
};
const verdict = (id: string, c: Change) => measure(id).judge(c, P, CUT);

describe("bounds", () => {
  it("count open and unknown work as not over below, and over above", () => {
    const m = measure("late-rounds");
    const cs = [
      ...[5, 6].map((rounds) => change({ rounds })),
      ...[1, 2, 3].map((rounds) => change({ rounds })),
      ...[1, 2].map((rounds) =>
        change({ rounds, ended: null, outcome: "open" }),
      ),
      change(),
    ];
    const t = tally(cs, m, P, CUT);
    expect(t).toEqual({ over: 2, under: 3, open: 2, unknown: 1, den: 8 });
    expect(bounds(t)).toEqual({ low: 2 / 8, high: 5 / 8 });
    expect(coverage(t)).toBe(7 / 8);
  });

  it("keeps an open change over once it has crossed the limit", () => {
    const open = change({ rounds: 4, ended: null, outcome: "open" });
    expect(verdict("late-rounds", open)).toBe("over");
    expect(verdict("late-rounds", { ...open, rounds: 3 })).toBe("open");
  });

  it("counts a wait still open up to the cut", () => {
    const waiting = change({
      ended: null,
      outcome: "open",
      reviewRequestedAt: CUT - 30 * HOUR,
      firstAnswerAt: null,
    });
    expect(verdict("slow-answer", waiting)).toBe("over");
    expect(
      verdict("slow-answer", { ...waiting, reviewRequestedAt: CUT - 3 * HOUR }),
    ).toBe("open");
  });
});

describe("a missing field is unknown; null, [] and 0 happened not at all", () => {
  it("separates conflicts missing from conflicts none", () => {
    expect(verdict("conflict", change())).toBe("unknown");
    expect(verdict("conflict", change({ conflicts: [] }))).toBe("under");
    expect(verdict("conflict-waiting", change())).toBe("unknown");
  });

  it("separates zero rounds and interventions from none collected", () => {
    expect(verdict("late-rounds", change())).toBe("unknown");
    expect(verdict("late-rounds", change({ rounds: 0 }))).toBe("under");
    expect(verdict("interventions", change())).toBe("unknown");
    expect(verdict("interventions", change({ interventions: 0 }))).toBe(
      "under",
    );
    expect(verdict("interventions", change({ interventions: 1 }))).toBe("over");
  });

  it("separates no review requested (null) from a review request not collected", () => {
    expect(verdict("slow-answer", change({ reviewRequestedAt: null }))).toBe(
      "na",
    );
    expect(verdict("slow-answer", change())).toBe("unknown");
    expect(
      verdict(
        "conflict-waiting",
        change({ conflicts: [], reviewRequestedAt: null }),
      ),
    ).toBe("na");
    expect(
      verdict(
        "conflict-waiting",
        change({ conflicts: [], reviewRequestedAt: T0 }),
      ),
    ).toBe("under");
  });

  it("puts a conflict by when it happened: working or waiting for a person", () => {
    const asked = {
      reviewRequestedAt: T0 + 2 * HOUR,
      firstAnswerAt: T0 + 10 * HOUR,
    };
    const at = (hours: number) =>
      change({ ...asked, conflicts: [{ at: T0 + hours * HOUR }] });
    expect(verdict("conflict", at(1))).toBe("over");
    expect(verdict("conflict", at(5))).toBe("under");
    expect(verdict("conflict-waiting", at(5))).toBe("over");
    expect(verdict("conflict-waiting", at(12))).toBe("under");
    // Without the review request the phase of a conflict cannot be told.
    expect(verdict("conflict", change({ conflicts: [{ at: T0 }] }))).toBe(
      "unknown",
    );
  });

  it("summarises what was collected only, with its denominators", () => {
    const m = summarise(
      [change({ rounds: 1 }), change({ rounds: 5 }), change()],
      CUT,
    );
    expect(m.rounds).toEqual({ median: 3, collected: 2 });
    expect(m.interventions).toEqual({ total: 0, collected: 0 });
  });

  it("totals interventions and keeps open waits beside the answered median", () => {
    const asked = { reviewRequestedAt: CUT - 100 * HOUR };
    const m = summarise(
      [
        change({ interventions: 2, ...asked, firstAnswerAt: CUT - 98 * HOUR }),
        change({ interventions: 0, ...asked, firstAnswerAt: CUT - 90 * HOUR }),
        change({ ...asked, firstAnswerAt: null, ended: null, outcome: "open" }),
        change({ reviewRequestedAt: null }),
      ],
      CUT,
    );
    expect(m.interventions).toEqual({ total: 2, collected: 2 });
    expect(m.answer).toEqual({
      median: 6,
      answered: 2,
      asked: 3,
      waiting: 1,
      oldestWaitHours: 100,
    });
  });
});

describe("windows", () => {
  const at = (iso: string) => Date.parse(iso);
  const tiled = (cut: string, started: string[]) =>
    tile(
      {
        observed: [{ from: at("2026-03-01T00:00:00Z"), to: at(cut) }],
        cut: at(cut),
        changes: started.map((s) => change({ started: at(s) })),
        owners: {},
        decisions: [],
        pending: [],
      },
      P,
    );

  it("keep their boundaries when the cut moves, and leave the open one out", () => {
    const starts = (cut: string) => {
      const t = tiled(cut, []);
      return [...t.baseline, ...t.judged].map((w) => w.from);
    };
    expect(starts("2026-03-30T00:00:00Z")).toHaveLength(4);
    expect(starts("2026-03-31T00:00:00Z")).toEqual(
      starts("2026-03-30T00:00:00Z"),
    );
    const t = tiled("2026-03-31T00:00:00Z", [
      "2026-03-01T12:00:00Z",
      "2026-03-10T00:00:00Z",
      "2026-03-30T12:00:00Z",
    ]);
    expect([t.leftOut, t.notYet]).toEqual([1, 1]);
  });
});
