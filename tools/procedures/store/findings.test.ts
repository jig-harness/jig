/**
 * Finding status and novelty, derived on read: which events change them, and
 * that the order the events arrive in does not.
 */
import { describe, expect, it } from "bun:test";
import { renderMarkdown } from "./markdown.ts";
import type { Store } from "./store.ts";
import { parseMs } from "../../../plugin/shared/time.ts";
import {
  AS_OF,
  checkReport,
  disp,
  disposition,
  FID,
  finding,
  intervention,
  judgeReport,
  judgeSettlement,
  KEY,
  openExample,
  put,
  recheck,
  refusal,
  reservation,
  revisit,
  runPair,
  seeded,
  settle,
  settlement,
  statusOf,
  study,
  studyCase,
} from "./test-data.ts";

describe("finding status", () => {
  it("starts outstanding and stays one finding across repeats", () => {
    const { store } = seeded();
    const view = store.model(AS_OF);
    expect(view.findings).toHaveLength(1);
    expect(view.findings[0]).toMatchObject({
      id: FID,
      status: "outstanding",
      novelty: "new",
    });
    expect(view.sections.outstandingDecisions).toEqual([FID]);
  });

  it("is rejected with its reason until the condition is revisited, and stays rejected on recurrence", () => {
    const { store, studyId } = seeded();
    put(
      store,
      disp(studyId, FID, "rejected", {
        reason: "The reader is being replaced.",
      }),
    );
    expect(statusOf(store)).toBe("rejected");
    // A second study sees the same cause again.
    const second = put(
      store,
      study({
        protocol: {
          reference: "docs/procedure-pilot.md",
          digest: "b".repeat(64),
        },
        sealedAt: "2026-12-26T00:00:00.000Z",
      }),
    );
    runPair(store, second.id);
    const row = store.model(AS_OF).findings.find((r) => r.id === FID);
    expect(row?.status).toBe("rejected");
    expect(row?.novelty).toBe("recurring");
    expect(row?.decision).toMatchObject({
      decision: "rejected",
      reason: "The reader is being replaced.",
      revisit: "when the reader changes",
    });
    // Its case is as old as the first one's: what counts is when it was seen.
    expect(row?.recurrencesSinceDecision).toBe(1);
    expect(store.model(AS_OF).sections.rejected).toEqual([FID]);
    put(store, revisit(FID));
    expect(statusOf(store)).toBe("outstanding");
    expect(statusOf(store, parseMs("2026-12-18T12:00:00.000Z"))).toBe(
      "rejected",
    );
  });

  it("awaits a recheck after an intervention and resolves only on a live, complete, same-scope pass", () => {
    const { store } = seeded();
    put(store, intervention(FID));
    expect(statusOf(store)).toBe("awaiting-recheck");
    const incomplete: Record<string, unknown>[] = [
      { source: "historical-replay" },
      { coverage: "partial", gap: "no workflow" },
      { scope: "progress_review.other" },
      { revision: "c0" },
      { probes: [{ probe: "omission", result: "pass", evidence: ["R"] }] },
      {
        probes: [
          { probe: "omission", result: "pass", evidence: ["R"] },
          { probe: "explicit", result: "fail", evidence: ["S"] },
        ],
      },
    ];
    for (const [index, change] of incomplete.entries()) {
      put(
        store,
        recheck(KEY, { at: `2026-12-20T00:00:0${index}.000Z`, ...change }),
      );
      expect(statusOf(store)).toBe("awaiting-recheck");
    }
    put(store, recheck(KEY, { at: "2026-12-21T00:00:00.000Z" }));
    expect(statusOf(store)).toBe("resolved");
    expect(store.model(AS_OF).sections.resolved).toEqual([FID]);
  });

  it("never resolves from a historical replay alone, however complete", () => {
    const { store } = seeded();
    put(store, intervention(FID));
    put(store, recheck(KEY, { source: "historical-replay" }));
    expect(statusOf(store)).toBe("awaiting-recheck");
  });

  it("reopens on a live recheck that finds the cause, and on a later observation", () => {
    const { store, studyId } = seeded();
    put(store, disp(studyId, FID, "accepted"));
    put(store, intervention(FID));
    put(store, recheck(KEY, { at: "2026-12-20T00:00:00.000Z" }));
    expect(statusOf(store)).toBe("resolved");
    // A decision about something settled changes nothing, then or later.
    put(
      store,
      disp(studyId, FID, "rejected", { date: "2026-12-21T00:00:00.000Z" }),
    );
    expect(statusOf(store)).toBe("resolved");
    put(
      store,
      recheck(KEY, {
        at: "2026-12-22T00:00:00.000Z",
        probes: [{ probe: "omission", result: "cause-found", evidence: ["R"] }],
      }),
    );
    expect(statusOf(store)).toBe("reopened");
    expect(store.model(AS_OF).sections.reopened).toEqual([FID]);
    // The earlier decision was about the cause that had gone.
    expect(store.model(AS_OF).findings[0]?.decision).toBeNull();

    const later = openExample();
    const first = put(later, study());
    runPair(later, first.id);
    put(later, intervention(FID));
    put(later, recheck(KEY));
    expect(statusOf(later)).toBe("resolved");
    // A later study observes the cause on a case whose head commit is later.
    const second = put(
      later,
      study({
        protocol: {
          reference: "docs/procedure-pilot.md",
          digest: "c".repeat(64),
        },
        sealedAt: "2026-12-27T00:00:00.000Z",
        cases: [studyCase("D", { headCommitTime: "2026-12-25T00:00:00.000Z" })],
        exclusions: [],
      }),
    );
    runPair(later, second.id);
    expect(statusOf(later)).toBe("reopened");
  });

  it("lets presence beat absence at equal times", () => {
    const { store } = seeded();
    put(store, intervention(FID));
    put(store, recheck(KEY, { at: "2026-12-20T00:00:00.000Z" }));
    put(
      store,
      recheck(KEY, {
        at: "2026-12-20T00:00:00.000Z",
        probes: [{ probe: "omission", result: "cause-found", evidence: ["R"] }],
      }),
    );
    expect(statusOf(store)).toBe("reopened");

    const seen = seeded().store;
    put(seen, intervention(FID));
    put(seen, recheck(KEY, { at: "2026-12-20T00:00:00.000Z" }));
    const { id } = put(
      seen,
      study({
        sealedAt: "2026-12-27T00:00:00.000Z",
        cases: [studyCase("D", { headCommitTime: "2026-12-20T00:00:00.000Z" })],
      }),
    );
    runPair(seen, id);
    expect(statusOf(seen)).toBe("reopened");
  });

  it("ignores events after the as-of instant", () => {
    const { store } = seeded();
    put(store, intervention(FID));
    put(store, recheck(KEY, { at: "2026-12-20T00:00:00.000Z" }));
    expect(statusOf(store, parseMs("2026-12-19T00:00:00.000Z"))).toBe(
      "awaiting-recheck",
    );
    expect(statusOf(store, parseMs("2026-12-16T12:00:00.000Z"))).toBe(
      "outstanding",
    );
    expect(statusOf(store, parseMs("2026-12-21T00:00:00.000Z"))).toBe(
      "resolved",
    );
  });
});

describe("control cases", () => {
  const control = (store: Store, sealedAt: string) => {
    const { id } = put(
      store,
      study({
        sealedAt,
        cases: [
          studyCase("D", {
            cohort: "control",
            headCommitTime: "2026-12-18T00:00:00.000Z",
          }),
        ],
      }),
    );
    runPair(store, id);
  };

  it("never reopen a finding, since a control may be made up", () => {
    const { store } = seeded();
    put(store, intervention(FID));
    put(store, recheck(KEY, { at: "2026-12-20T00:00:00.000Z" }));
    control(store, "2026-12-21T00:00:00.000Z");
    expect(statusOf(store)).toBe("resolved");
    expect(store.model(AS_OF).findings[0]?.cohorts).toEqual([
      "control",
      "ordinary",
    ]);
  });

  it("are named wherever only they showed a finding", () => {
    const store = openExample();
    control(store, "2026-12-21T00:00:00.000Z");
    const view = store.model(AS_OF);
    expect(view.findings[0]?.cohorts).toEqual(["control"]);
    expect(view.findings[0]?.evidence[0]?.cohort).toBe("control");
    const markdown = renderMarkdown(view);
    const section = (title: string) =>
      markdown.slice(markdown.indexOf(title)).split("\n\n")[1];
    expect(section("## New or changed findings")).toContain(
      "control case only",
    );
    expect(section("## All findings")).toContain("| control |");
  });
});

describe("decisions", () => {
  it("keeps every decision's reason in both reports, revisited ones too", () => {
    const { store, studyId } = seeded();
    put(
      store,
      disp(studyId, FID, "rejected", {
        reason: "The reader is being replaced.",
      }),
    );
    put(store, revisit(FID));
    put(
      store,
      disp(studyId, FID, "deferred", {
        date: "2026-12-20T00:00:00.000Z",
        reason: "Waits for the release.",
        revisit: "when the release ships",
      }),
    );
    const view = store.model(AS_OF);
    expect(view.findings[0]?.decisions).toEqual([
      {
        decision: "rejected",
        reason: "The reader is being replaced.",
        date: "2026-12-17T00:00:00.000Z",
        revisit: "when the reader changes",
      },
      {
        decision: "deferred",
        reason: "Waits for the release.",
        date: "2026-12-20T00:00:00.000Z",
        revisit: "when the release ships",
      },
    ]);
    expect(view.findings[0]?.revisits).toEqual([
      {
        metAt: "2026-12-19T00:00:00.000Z",
        evidence: ["the reader changed in c9"],
      },
    ]);
    const markdown = renderMarkdown(view);
    const decisions = markdown.slice(markdown.indexOf("## Decisions"));
    expect(decisions.indexOf("the reader changed in c9")).toBeGreaterThan(
      decisions.indexOf("The reader is being replaced."),
    );
    expect(decisions.indexOf("the reader changed in c9")).toBeLessThan(
      decisions.indexOf("Waits for the release."),
    );
    for (const shown of [
      "The reader is being replaced.",
      "when the release ships",
      "2026-12-17T00:00:00.000Z",
    ])
      expect(markdown).toContain(shown);
  });

  it("refuses a decision dated before its observation, or a second one at the same instant", () => {
    const { store, studyId } = seeded();
    for (const date of ["2026-12-16", "2020-01-01"])
      expect(refusal(store, disp(studyId, FID, "rejected", { date }))).toBe(
        "impossible-time",
      );
    put(store, disp(studyId, FID, "rejected"));
    expect(refusal(store, disp(studyId, FID, "accepted"))).toBe("conflict");
    expect(put(store, disp(studyId, FID, "rejected")).created).toBe(false);
    expect(statusOf(store)).toBe("rejected");
  });

  it("asks for a decision only while none stands", () => {
    const { store, studyId } = seeded();
    const waiting = () => store.model(AS_OF).sections.outstandingDecisions;
    expect(waiting()).toEqual([FID]);
    put(store, disp(studyId, FID, "accepted"));
    expect(waiting()).toEqual([]);
  });
});

describe("novelty", () => {
  it("separates new, changed, recurring and carried", () => {
    const store = openExample();
    const protocol = (digit: string) => ({
      reference: "docs/procedure-pilot.md",
      digest: digit.repeat(64),
    });
    const one = put(store, study());
    runPair(store, one.id);
    expect(store.model(AS_OF).findings[0]?.novelty).toBe("new");
    const two = put(
      store,
      study({ protocol: protocol("2"), sealedAt: "2026-12-17T00:00:00.000Z" }),
    );
    runPair(store, two.id);
    expect(store.model(AS_OF).findings[0]?.novelty).toBe("recurring");
    const three = put(
      store,
      study({ protocol: protocol("3"), sealedAt: "2026-12-18T00:00:00.000Z" }),
    );
    const check = checkReport("D", [
      finding("A", { recommendation: "Remove the setting." }),
    ]);
    settle(store, settlement(three.id, "check", check));
    expect(store.model(AS_OF).findings[0]?.novelty).toBe("changed");
    const four = put(
      store,
      study({ protocol: protocol("4"), sealedAt: "2026-12-19T00:00:00.000Z" }),
    );
    settle(store, settlement(four.id, "check", checkReport("D", [])));
    expect(store.model(AS_OF).findings[0]?.novelty).toBe("carried");
    expect(store.model(AS_OF).sections.newOrChanged).toEqual([]);
  });

  it("shows the latest study's claim, whatever the studies' ids", () => {
    for (let round = 0; round < 12; round++) {
      const store = openExample();
      const seal = (day: string, claim: string, head: string) => {
        const { id } = put(
          store,
          study({
            sealedAt: `2026-12-${day}T00:00:00.000Z`,
            sources: [{ name: `${claim}-${round}`, revision: "r" }],
            // The later study reads the older revision of the case.
            cases: [
              studyCase("D", { headCommitTime: `2026-12-${head}T00:00:00Z` }),
            ],
          }),
        );
        settle(
          store,
          settlement(id, "check", checkReport("D", [finding("A", { claim })])),
        );
      };
      seal("16", "OLD", "12");
      seal("18", "NEW", "10");
      expect(store.model(AS_OF).findings[0]).toMatchObject({
        claim: "NEW",
        novelty: "changed",
      });
    }
  });
});

describe("order independence", () => {
  it("gives the same report however the facts are delivered", () => {
    const build = (order: (facts: unknown[]) => unknown[]) => {
      const store = openExample();
      const { id } = put(store, study());
      const check = checkReport("D", [finding("A")]);
      const facts: unknown[] = [
        reservation(id, "check"),
        settlement(id, "check", check),
        reservation(id, "judge"),
        judgeSettlement(
          id,
          check,
          judgeReport("D", [disposition("A", "uncertain")]),
        ),
        reservation(id, "check", { number: 2 }),
        settlement(id, "check", check, {
          number: 2,
          chargeMicroUsd: null,
          finishedAt: "2026-12-16T02:00:00.000Z",
        }),
        disp(id, FID, "accepted"),
        intervention(FID),
        recheck(KEY, { at: "2026-12-20T00:00:00.000Z" }),
        recheck(KEY, {
          at: "2026-12-26T00:00:00.000Z",
          measurement: {
            value: 1,
            unit: "stale-settings",
            window: {
              from: "2026-12-18T00:00:00.000Z",
              to: "2026-12-24T00:00:00.000Z",
            },
            comparable: true,
          },
        }),
      ];
      // A fact that arrives before the one it depends on is refused and
      // delivered again, as a caller would.
      let waiting = order(facts);
      while (waiting.length > 0) {
        const refused = waiting.filter((fact) => !store.record(fact).ok);
        if (refused.length === waiting.length)
          throw new Error("no fact was accepted");
        waiting = refused;
      }
      return JSON.stringify(store.model(AS_OF));
    };
    const reference = build((facts) => facts);
    expect(
      JSON.parse(reference).pairs.find(
        (p: { cohort: string }) => p.cohort === "ordinary",
      ).complete,
    ).toBe(1);
    expect(build((facts) => [...facts].reverse())).toBe(reference);
    let seed = 7;
    for (let round = 0; round < 6; round++) {
      const shuffled = build((facts) => {
        const copy = [...facts];
        for (let i = copy.length - 1; i > 0; i--) {
          seed = (seed * 1103515245 + 12345) % 2147483648;
          const j = seed % (i + 1);
          [copy[i], copy[j]] = [copy[j], copy[i]];
        }
        return copy;
      });
      expect(shuffled).toBe(reference);
    }
  });
});

describe("rechecks of two interventions at one instant", () => {
  it("lets the one that finds the cause win whatever the record digests", () => {
    for (const note of ["a", "b", "c", "d", "e", "f"]) {
      const { store } = seeded();
      put(store, intervention(FID));
      const later = put(
        store,
        intervention(FID, {
          intervention: {
            repository: "example/app",
            change: "pr-13",
            at: "2026-12-17T12:00:00.000Z",
          },
        }),
      );
      put(
        store,
        recheck(KEY, {
          probes: [
            { probe: "omission", result: "cause-found", evidence: [note] },
          ],
        }),
      );
      put(store, recheck(later.id));
      expect(statusOf(store)).toBe("reopened");
    }
  });
});
