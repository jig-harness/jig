/**
 * Interventions: which rechecks resolve a finding, and each outcome's verdict.
 */
import { describe, expect, it } from "bun:test";
import { parseMs } from "../../../plugin/shared/time.ts";
import { renderMarkdown } from "./markdown.ts";
import type { Store } from "./store.ts";
import {
  AS_OF,
  disp,
  FID,
  GOAL,
  intervention,
  KEY,
  put,
  recheck,
  REPOSITORY,
  revisit,
  seeded,
  statusOf,
} from "./test-data.ts";

describe("several interventions and decisions", () => {
  const second = (extra: Record<string, unknown> = {}) =>
    intervention(FID, {
      intervention: {
        repository: REPOSITORY,
        change: "pr-20",
        at: "2026-12-23T00:00:00.000Z",
      },
      correctedRevision: "c2",
      goal: {
        ...GOAL,
        comparisonWindow: {
          from: "2026-12-24T00:00:00.000Z",
          to: "2026-12-26T00:00:00.000Z",
        },
      },
      ...extra,
    });
  function linked() {
    const made = seeded();
    put(made.store, intervention(FID));
    return made;
  }

  it("does not resolve a later intervention with an earlier one's recheck", () => {
    const { store } = linked();
    put(store, second());
    put(store, recheck(KEY, { at: "2026-12-25T00:00:00.000Z" }));
    expect(statusOf(store)).toBe("awaiting-recheck");
    put(
      store,
      recheck(`${FID}|example/app#pr-20`, {
        at: "2026-12-25T01:00:00.000Z",
        revision: "c2",
      }),
    );
    expect(statusOf(store)).toBe("resolved");
  });

  it("needs a new intervention once the cause has come back", () => {
    const { store } = linked();
    put(store, recheck(KEY, { at: "2026-12-20T00:00:00.000Z" }));
    put(
      store,
      recheck(KEY, {
        at: "2026-12-21T00:00:00.000Z",
        probes: [{ probe: "omission", result: "cause-found", evidence: ["R"] }],
      }),
    );
    put(store, recheck(KEY, { at: "2026-12-22T00:00:00.000Z" }));
    expect(statusOf(store)).toBe("reopened");
  });

  it("still resolves after a rejection was revisited", () => {
    const { store, studyId } = linked();
    put(
      store,
      disp(studyId, FID, "rejected", { date: "2026-12-18T00:00:00.000Z" }),
    );
    put(store, revisit(FID));
    expect(statusOf(store)).toBe("awaiting-recheck");
    put(store, recheck(KEY, { at: "2026-12-20T00:00:00.000Z" }));
    expect(statusOf(store)).toBe("resolved");
  });

  it("does not list a rejected finding as news", () => {
    const { store, studyId } = linked();
    expect(store.model(AS_OF).sections.newOrChanged).toEqual([FID]);
    put(
      store,
      disp(studyId, FID, "rejected", { date: "2026-12-18T00:00:00.000Z" }),
    );
    expect(store.model(AS_OF).sections.newOrChanged).toEqual([]);
    expect(store.model(AS_OF).sections.rejected).toEqual([FID]);
  });

  it("keeps where each observation was made", () => {
    const { store, studyId } = linked();
    expect(store.model(AS_OF).findings[0]?.evidence).toEqual([
      {
        study: studyId,
        case: "D",
        arm: "check",
        number: 1,
        inputs: ["R", "S"],
      },
    ]);
  });
});

describe("outcome verdicts", () => {
  function withIntervention(): Store {
    const { store } = seeded();
    put(store, intervention(FID));
    return store;
  }
  const measured = (value: number, extra: Record<string, unknown> = {}) => ({
    value,
    unit: "stale-settings",
    window: {
      from: "2026-12-18T00:00:00.000Z",
      to: "2026-12-24T00:00:00.000Z",
    },
    comparable: true,
    ...extra,
  });
  const verdict = (store: Store, asOf: string) =>
    store.model(parseMs(asOf)).interventions.find((row) => row.key === KEY)
      ?.verdict;

  it("is pending before the due date and overdue after it without a measurement", () => {
    const store = withIntervention();
    expect(verdict(store, "2026-12-20T00:00:00.000Z")).toBe("pending");
    expect(verdict(store, "2026-12-31T00:00:00.000Z")).toBe("overdue");
    put(
      store,
      recheck(KEY, {
        at: "2026-12-26T00:00:00.000Z",
        source: "historical-replay",
        measurement: measured(1),
      }),
    );
    expect(verdict(store, "2026-12-31T00:00:00.000Z")).toBe("overdue");
    put(store, recheck(KEY, { at: "2026-12-26T00:00:00.000Z" }));
    expect(verdict(store, "2026-12-31T00:00:00.000Z")).toBe("overdue");
  });

  it("is improved, regressed or inconclusive by the outcome check's comparison", () => {
    const improved = withIntervention();
    put(
      improved,
      recheck(KEY, {
        at: "2026-12-26T00:00:00.000Z",
        measurement: measured(1),
      }),
    );
    expect(verdict(improved, "2026-12-31T00:00:00.000Z")).toBe("improved");
    const regressed = withIntervention();
    put(
      regressed,
      recheck(KEY, {
        at: "2026-12-26T00:00:00.000Z",
        measurement: measured(9),
      }),
    );
    expect(verdict(regressed, "2026-12-31T00:00:00.000Z")).toBe("regressed");
    const within = withIntervention();
    put(
      within,
      recheck(KEY, {
        at: "2026-12-26T00:00:00.000Z",
        measurement: measured(4.2),
      }),
    );
    expect(verdict(within, "2026-12-31T00:00:00.000Z")).toBe("inconclusive");
  });

  it("is inconclusive when the measurement is not comparable, in another unit or outside the window", () => {
    for (const change of [
      { comparable: false, reason: "the denominator changed" },
      { unit: "share" },
      {
        window: {
          from: "2026-12-01T00:00:00.000Z",
          to: "2026-12-05T00:00:00.000Z",
        },
      },
      // Part of the comparison window says nothing about the rest of it.
      {
        window: {
          from: "2026-12-18T00:00:00.000Z",
          to: "2026-12-19T00:00:00.000Z",
        },
      },
    ]) {
      const store = withIntervention();
      put(
        store,
        recheck(KEY, {
          at: "2026-12-26T00:00:00.000Z",
          measurement: measured(1, change),
        }),
      );
      expect(verdict(store, "2026-12-31T00:00:00.000Z")).toBe("inconclusive");
    }
  });

  it("takes no verdict from a recheck at another revision or without the required probes", () => {
    for (const change of [
      { revision: "before-the-fix" },
      { probes: [] },
      { probes: [{ probe: "omission", result: "pass", evidence: ["R"] }] },
    ]) {
      const store = withIntervention();
      put(
        store,
        recheck(KEY, {
          at: "2026-12-26T00:00:00.000Z",
          measurement: measured(1),
          ...change,
        }),
      );
      expect(verdict(store, "2026-12-31T00:00:00.000Z")).toBe("overdue");
    }
  });

  it("keeps the baseline, follow-up, due date and reopening rule in both reports", () => {
    const store = withIntervention();
    put(
      store,
      recheck(KEY, {
        at: "2026-12-26T00:00:00.000Z",
        measurement: measured(1),
      }),
    );
    const view = store.model(AS_OF);
    expect(view.interventions[0]).toMatchObject({
      baseline: { value: 4, unit: "stale-settings" },
      measured: { value: 1, unit: "stale-settings" },
      dueDate: "2026-12-30T00:00:00.000Z",
      reopening: "Reopen when the stale default is seen again.",
      verdict: "improved",
    });
    const line = renderMarkdown(view)
      .split("\n")
      .find((text) => text.includes("pr\\-12"));
    for (const shown of ["4 stale", "1 stale", "2026-12-30", "seen again"])
      expect(line).toContain(shown);
  });
});
