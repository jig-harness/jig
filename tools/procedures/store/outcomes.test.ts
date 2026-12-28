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
  runPair,
  seeded,
  statusOf,
  study,
  studyCase,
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
    // Once settled, the cause found anywhere is the cause come back.
    put(
      store,
      recheck(KEY, {
        at: "2026-12-26T00:00:00.000Z",
        probes: [{ probe: "omission", result: "cause-found", evidence: ["R"] }],
      }),
    );
    expect(statusOf(store)).toBe("reopened");
  });

  it("reopens when a live recheck finds the cause before anything resolved it", () => {
    const { store } = linked();
    const found = [
      { probe: "omission", result: "cause-found", evidence: ["R"] },
      { probe: "explicit", result: "pass", evidence: ["S"] },
    ];
    put(
      store,
      recheck(KEY, {
        source: "historical-replay",
        at: "2026-12-19T00:00:00.000Z",
        probes: found,
      }),
    );
    expect(statusOf(store)).toBe("awaiting-recheck");
    put(store, recheck(KEY, { probes: found }));
    expect(statusOf(store)).toBe("reopened");
    expect(store.model(AS_OF).sections.reopened).toEqual([FID]);
    // Only a new intervention can settle it now.
    put(store, recheck(KEY, { at: "2026-12-21T00:00:00.000Z" }));
    expect(statusOf(store)).toBe("reopened");
    put(store, second());
    expect(statusOf(store)).toBe("awaiting-recheck");
  });

  it("reopens when the cause is seen on a commit made after the change", () => {
    const observe = (store: Store, head: string, sealed: string) => {
      const { id } = put(
        store,
        study({
          sealedAt: sealed,
          cases: [studyCase("D", { headCommitTime: head })],
        }),
      );
      runPair(store, id);
    };
    const pass = recheck(KEY, { at: "2026-12-20T00:00:00.000Z" });
    const after = "2026-12-21T00:00:00.000Z";
    // Seen after a passing recheck, on a commit older than that recheck.
    const seenLater = linked().store;
    put(seenLater, pass);
    observe(seenLater, "2026-12-18T00:00:00.000Z", after);
    expect(statusOf(seenLater)).toBe("reopened");
    // Seen before any recheck: a later pass does not hide it.
    const seenFirst = linked().store;
    observe(seenFirst, "2026-12-18T00:00:00.000Z", "2026-12-19T00:00:00.000Z");
    expect(statusOf(seenFirst)).toBe("reopened");
    put(seenFirst, pass);
    expect(statusOf(seenFirst)).toBe("reopened");
    // A commit made at the very time of the change counts as after it.
    const same = linked().store;
    observe(same, "2026-12-17T00:00:00.000Z", after);
    expect(statusOf(same)).toBe("reopened");
    // A commit from before the change shows the old cause, not a new one.
    const old = linked().store;
    put(old, pass);
    observe(old, "2026-12-16T00:00:00.000Z", after);
    expect(statusOf(old)).toBe("resolved");
  });

  it("leaves a rejected finding rejected until its condition is met, whatever else is recorded", () => {
    const rejected = { date: "2026-12-16T12:00:00.000Z" };
    const pass = { at: "2026-12-18T00:00:00.000Z" };
    // Rejected, then changed and rechecked anyway.
    const before = seeded();
    put(before.store, disp(before.studyId, FID, "rejected", rejected));
    put(before.store, intervention(FID));
    expect(statusOf(before.store)).toBe("rejected");
    put(before.store, recheck(KEY, pass));
    expect(statusOf(before.store)).toBe("rejected");
    expect(before.store.model(AS_OF).sections.rejected).toEqual([FID]);
    // Changed, then rejected, then rechecked.
    const after = linked();
    put(
      after.store,
      disp(after.studyId, FID, "rejected", {
        date: "2026-12-17T12:00:00.000Z",
      }),
    );
    put(after.store, recheck(KEY, pass));
    expect(statusOf(after.store)).toBe("rejected");
    put(after.store, revisit(FID));
    expect(statusOf(after.store)).toBe("awaiting-recheck");
  });

  it("keeps a resolved finding resolved when it is changed or revisited again", () => {
    const { store } = linked();
    put(store, recheck(KEY, { at: "2026-12-18T00:00:00.000Z" }));
    put(store, revisit(FID));
    expect(statusOf(store)).toBe("resolved");
    put(store, second());
    expect(statusOf(store)).toBe("resolved");
  });

  it("does not let a recheck settle a cause that came back while rejected", () => {
    const { store, studyId } = linked();
    put(
      store,
      disp(studyId, FID, "rejected", { date: "2026-12-17T12:00:00.000Z" }),
    );
    put(
      store,
      recheck(KEY, {
        at: "2026-12-18T00:00:00.000Z",
        probes: [{ probe: "omission", result: "cause-found", evidence: ["R"] }],
      }),
    );
    expect(statusOf(store)).toBe("rejected");
    put(store, revisit(FID));
    put(store, recheck(KEY, { at: "2026-12-20T00:00:00.000Z" }));
    expect(statusOf(store)).toBe("outstanding");
  });

  it("keeps awaiting the latest intervention when an earlier one's recheck finds the cause", () => {
    const { store } = linked();
    put(store, second());
    put(
      store,
      recheck(KEY, {
        at: "2026-12-25T00:00:00.000Z",
        probes: [{ probe: "omission", result: "cause-found", evidence: ["R"] }],
      }),
    );
    expect(statusOf(store)).toBe("awaiting-recheck");
  });

  it("says in both reports what every recheck did and why", () => {
    const { store } = linked();
    const day = (n: number) => `2026-12-${20 + n}T00:00:00.000Z`;
    const pass = { probe: "omission", result: "pass", evidence: ["R"] };
    const cases: [Record<string, unknown>, string, string][] = [
      [{ source: "historical-replay" }, "none", "historical replay"],
      [{ at: "2026-12-16T12:00:00.000Z" }, "none", "before the change"],
      [{ scope: "receipts_other" }, "none", "another scope"],
      [{ coverage: "partial", gap: "no workflow" }, "none", "no workflow"],
      [{ revision: "c0" }, "none", "c0"],
      [{ probes: [pass] }, "none", "explicit"],
      [
        {
          probes: [
            pass,
            { probe: "explicit", result: "fail", evidence: ["S9"] },
          ],
        },
        "none",
        "explicit",
      ],
      [{}, "resolves", "every required probe passed"],
      [
        {
          probes: [
            { probe: "omission", result: "cause-found", evidence: ["R7"] },
          ],
        },
        "finds-cause",
        "found at c1 by omission",
      ],
    ];
    for (const [index, [change]] of cases.entries())
      put(store, recheck(KEY, { at: day(index), ...change }));
    const view = store.model(AS_OF);
    const shown = view.interventions[0]?.rechecks ?? [];
    expect(shown).toHaveLength(cases.length);
    const markdown = renderMarkdown(view);
    for (const [index, [change, effect, reason]] of cases.entries()) {
      const at = (change.at as string | undefined) ?? day(index);
      const row = shown.find((item) => item.at === at);
      expect(row?.effect).toBe(effect as "none");
      expect(row?.reason).toContain(reason);
      const line = markdown
        .split("\n")
        .find((text) => text.startsWith("|") && text.includes(`| ${at} |`));
      expect(line).toContain(effect);
      expect(line).toContain(reason);
    }
  });

  it("makes one intervention of one change, however its repository is spelled", () => {
    const { store } = linked();
    const again = store.record(
      intervention(FID, {
        intervention: {
          repository: "https://github.com/Example/App.git",
          change: "pr-12",
          at: "2026-12-17T00:00:00.000Z",
        },
      }),
    );
    expect(again.ok ? null : again.failure.code).toBe("conflict");
    expect(store.model(AS_OF).interventions).toHaveLength(1);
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
        cohort: "ordinary",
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
    expect(verdict(store, "2026-12-29T23:59:59.999Z")).toBe("pending");
    expect(verdict(store, GOAL.dueDate)).toBe("overdue");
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
    const slightlyBetter = withIntervention();
    put(
      slightlyBetter,
      recheck(KEY, {
        at: "2026-12-26T00:00:00.000Z",
        measurement: measured(3.8),
      }),
    );
    expect(verdict(slightlyBetter, "2026-12-31T00:00:00.000Z")).toBe(
      "inconclusive",
    );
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
          from: "2026-12-20T00:00:00.000Z",
          to: "2026-12-24T00:00:00.000Z",
        },
      },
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
    for (const shown of [
      FID.slice(0, 11),
      "4 stale",
      "2026-11-01",
      "1 stale",
      "2026-12-30",
      "seen again",
      "revision c1",
      "omission, explicit",
    ])
      expect(line).toContain(shown);
  });
});
