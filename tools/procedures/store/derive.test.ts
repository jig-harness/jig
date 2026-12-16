/**
 * What the store derives from its facts: paired counts, finding status,
 * novelty and outcome verdicts. Facts are immutable; every state is derived
 * on read, so the order facts arrive in never matters.
 */
import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { parseMs } from "../../../plugin/shared/time.ts";
import { findingId } from "./identity.ts";
import type { Store } from "./store.ts";
import {
  bundle,
  checkReport,
  GOAL,
  reportDigest,
  disp,
  disposition,
  finding,
  intervention,
  judgeReport,
  judgeSettlement,
  recheck,
  REPOSITORY,
  openExample,
  put,
  refusal,
  reservation,
  settle,
  revisit,
  settlement,
  study,
  studyCase,
} from "./test-data.ts";

const FID = findingId(
  REPOSITORY,
  "machine-defaults",
  "progress_review.enabled",
  "stale-default",
);
const KEY = `${FID}|example/app#pr-12`;
const AS_OF = parseMs("2026-12-31T00:00:00.000Z");

/** A study, a complete check on case D with finding A, and a judge that is unsure of A. */
function runPair(
  store: Store,
  studyId: string,
  extra: { number?: number } = {},
) {
  const check = checkReport("D", [finding("A")]);
  put(store, reservation(studyId, "check", extra));
  settle(store, settlement(studyId, "check", check, extra));
  put(store, reservation(studyId, "judge", extra));
  settle(
    store,
    judgeSettlement(
      studyId,
      check,
      judgeReport("D", [disposition("A", "uncertain")]),
      extra,
    ),
  );
  return check;
}

function model(store: Store, asOf = AS_OF) {
  return store.model(asOf);
}

function statusOf(store: Store, asOf = AS_OF): string | undefined {
  return model(store, asOf).findings.find((row) => row.id === FID)?.status;
}

describe("paired counts", () => {
  it("counts a complete pair once per distinct cause and recommendation", () => {
    const store = openExample();
    const { id } = put(store, study());
    const check = checkReport("D", [
      finding("A"),
      finding("B", {
        cause: "missing-test-owner",
        recommendation: "Narrow the selection.",
      }),
      finding("A2", { claim: "Another wording of the same cause." }),
    ]);
    settle(store, settlement(id, "check", check));
    settle(
      store,
      judgeSettlement(
        id,
        check,
        judgeReport(
          "D",
          [
            disposition("A", "uncertain"),
            disposition("B", "dismiss"),
            disposition("A2", "uncertain"),
          ],
          [
            finding("C", {
              cause: "missing-test",
              recommendation: "Restore the test.",
            }),
          ],
        ),
      ),
    );
    const pairs = model(store).pairs;
    expect(pairs).toHaveLength(2);
    const ordinary = pairs.find((pair) => pair.cohort === "ordinary");
    expect(ordinary?.complete).toBe(1);
    expect(ordinary?.counts).toEqual({
      retained: 0,
      uncertain: 1,
      dismissed: 1,
      added: 1,
    });
  });

  it("is not changed by duplicates, retries or arrival order", () => {
    const store = openExample();
    const { id } = put(store, study());
    const check = checkReport("D", [finding("A")]);
    const retryCheck = checkReport("D", [
      finding("A"),
      finding("Z", { cause: "other" }),
    ]);
    // The retry and the judge arrive before the first check.
    put(store, reservation(id, "check", { number: 2 }));
    put(
      store,
      settlement(id, "check", retryCheck, {
        number: 2,
        chargeMicroUsd: 90_000,
      }),
    );
    settle(
      store,
      judgeSettlement(
        id,
        check,
        judgeReport("D", [disposition("A", "confirm")]),
      ),
    );
    const first = put(store, reservation(id, "check"));
    expect(first.created).toBe(true);
    settle(store, settlement(id, "check", check));
    const before = model(store);
    // Replays change nothing.
    expect(put(store, reservation(id, "check")).created).toBe(false);
    expect(settle(store, settlement(id, "check", check)).created).toBe(false);
    const after = model(store);
    expect(after.storeRevision).toBe(before.storeRevision);
    const ordinary = after.pairs.find((pair) => pair.cohort === "ordinary");
    expect(ordinary?.complete).toBe(1);
    expect(ordinary?.counts).toEqual({
      retained: 1,
      uncertain: 0,
      dismissed: 0,
      added: 0,
    });
    expect(after.retries).toHaveLength(1);
    expect(after.retries[0]).toMatchObject({
      number: 2,
      chargeMicroUsd: 90_000,
    });
  });

  it("never lets a retry stand in for a failed first attempt", () => {
    const store = openExample();
    const { id } = put(store, study());
    const check = checkReport("D", [finding("A")]);
    settle(
      store,
      settlement(id, "check", null, {
        outcome: "incomplete",
        reason: "timeout",
      }),
    );
    settle(store, settlement(id, "check", check, { number: 2 }));
    settle(
      store,
      judgeSettlement(
        id,
        check,
        judgeReport("D", [disposition("A", "confirm")]),
      ),
    );
    const pair = model(store).pairs.find((row) => row.cohort === "ordinary");
    expect(pair?.complete).toBe(0);
    expect(pair?.incomplete[0]?.reasons.join(" ")).toContain("timeout");
  });

  it("is incomplete when the judge leaves a baseline finding unanswered", () => {
    const store = openExample();
    const { id } = put(store, study());
    const check = checkReport("D", [
      finding("A"),
      finding("B", { cause: "other" }),
    ]);
    settle(store, settlement(id, "check", check));
    settle(
      store,
      judgeSettlement(
        id,
        check,
        judgeReport("D", [disposition("A", "confirm")]),
      ),
    );
    const pair = model(store).pairs.find((row) => row.cohort === "ordinary");
    expect(pair?.complete).toBe(0);
    expect(pair?.incomplete[0]?.reasons.join(" ")).toContain("each baseline");
  });

  it("keeps nothing of a refused settlement", () => {
    const store = openExample();
    const { id } = put(store, study());
    put(store, reservation(id, "check"));
    const before = model(store);
    const report = checkReport("D", [
      finding("A"),
      finding("B", { evidence: ["Q"] }),
    ]);
    expect(refusal(store, settlement(id, "check", report))).toBe(
      "unknown-evidence",
    );
    expect(model(store)).toEqual(before);
    // A's text was written before B was refused, then rolled back.
    const db = new Database(join(store.directory, "state.sqlite"));
    expect(db.query("SELECT COUNT(*) AS n FROM bundles").get()).toEqual({
      n: 0,
    });
    db.close();
  });

  it("refuses a different result for a settled attempt and keeps the first", () => {
    const store = openExample();
    const { id } = put(store, study());
    settle(store, settlement(id, "check", checkReport("D", [finding("A")])));
    expect(refusal(store, settlement(id, "check", checkReport("D", [])))).toBe(
      "conflict",
    );
    const kept = model(store).attempts.find((row) => row.arm === "check");
    expect(kept?.status).toBe("complete");
  });

  it("keeps the arms apart", () => {
    const store = openExample();
    const { id } = put(store, study());
    const check = checkReport("D", [finding("A")]);
    settle(store, settlement(id, "check", check));
    settle(
      store,
      judgeSettlement(
        id,
        check,
        judgeReport(
          "D",
          [disposition("A", "dismiss")],
          [finding("C", { cause: "other" })],
        ),
      ),
    );
    const rows = model(store).attempts;
    expect(rows.find((row) => row.arm === "check")?.findings).toEqual(["A"]);
    expect(rows.find((row) => row.arm === "judge")?.findings).toEqual(["C"]);
    // A judge that was given another check report makes the pair incomplete.
    const other = openExample();
    const otherId = put(other, study()).id;
    settle(other, settlement(otherId, "check", check));
    settle(
      other,
      judgeSettlement(
        otherId,
        checkReport("D", []),
        judgeReport("D", [disposition("A", "dismiss")]),
      ),
    );
    const pair = model(other).pairs.find((row) => row.cohort === "ordinary");
    expect(pair?.complete).toBe(0);
    expect(pair?.incomplete[0]?.reasons.join(" ")).toContain("check report");
  });

  it("lists each incomplete pair with its reasons", () => {
    const store = openExample();
    const base = studyCase("D").inputs as Record<string, unknown>[];
    const partial = studyCase("D", {
      inputs: [
        ...base.filter((input) => input.id !== "P"),
        {
          id: "P",
          reader: "changed_paths",
          readerVersion: "1",
          repository: REPOSITORY,
          revision: "d1",
          scope: "s",
          observedAt: "2026-12-16T00:00:00.000Z",
          content: "a".repeat(64),
          required: true,
          coverage: "unavailable",
          gap: "no archived workflow",
        },
      ],
    });
    const { id } = put(
      store,
      study({ cases: [partial, studyCase("E", { cohort: "control" })] }),
    );
    const check = checkReport("D", [finding("A")]);
    settle(store, settlement(id, "check", check));
    settle(
      store,
      judgeSettlement(
        id,
        check,
        judgeReport("D", [disposition("A", "confirm")]),
      ),
    );
    // The control's check was reserved and never settled.
    put(store, reservation(id, "check", { case: "E" }));
    const rows = model(store).pairs;
    const ordinary = rows.find((pair) => pair.cohort === "ordinary");
    expect(ordinary?.complete).toBe(0);
    expect(ordinary?.incomplete[0]?.reasons.join(" ")).toContain("unavailable");
    const control = rows.find((pair) => pair.cohort === "control");
    expect(control?.incomplete[0]?.reasons.join(" ")).toContain("not settled");
    const unsettled = model(store).attempts.find((row) => row.case === "E");
    expect(unsettled).toMatchObject({
      status: "unsettled",
      chargeState: "unresolved",
    });
    expect(model(store).costs.unresolvedAttempts).toBe(1);
    expect(model(store).costs.heldMicroUsd).toBe(500_000);
  });

  it("refuses a bad settlement", () => {
    const store = openExample();
    const { id } = put(store, study());
    put(store, reservation(id, "check"));
    expect(
      refusal(
        store,
        settlement(
          id,
          "check",
          checkReport("D", [finding("A", { evidence: ["Q"] })]),
        ),
      ),
    ).toBe("unknown-evidence");
    expect(
      refusal(
        store,
        settlement(id, "check", checkReport("Q", []), { case: "Q" }),
      ),
    ).toBe("unknown-case");
    expect(
      refusal(store, settlement("f".repeat(64), "check", checkReport("D", []))),
    ).toBe("unknown-study");
    expect(refusal(store, { ...study(), repository: "other/repo" })).toBe(
      "wrong-repository",
    );
  });

  it("keeps partial findings of an incomplete attempt out of paired counts", () => {
    const store = openExample();
    const { id } = put(store, study());
    settle(
      store,
      settlement(id, "check", checkReport("D", [finding("A")], "incomplete"), {
        outcome: "incomplete",
        reason: "timeout",
        chargeMicroUsd: null,
      }),
    );
    const view = model(store);
    expect(view.pairs.find((p) => p.cohort === "ordinary")?.complete).toBe(0);
    expect(view.attempts[0]).toMatchObject({
      status: "incomplete",
      findings: ["A"],
      chargeState: "unresolved",
    });
  });

  it("reconciles an unresolved charge once", () => {
    const store = openExample();
    const { id } = put(store, study());
    put(store, reservation(id, "check"));
    const rec = {
      version: 1,
      type: "reconciliation",
      study: id,
      instance: "machine-defaults",
      case: "D",
      arm: "check",
      number: 1,
      at: "2026-12-17T00:00:00.000Z",
      chargeMicroUsd: 70_000,
    };
    expect(put(store, rec).created).toBe(true);
    expect(put(store, rec).created).toBe(false);
    expect(refusal(store, { ...rec, chargeMicroUsd: 80_000 })).toBe("conflict");
    const row = model(store).attempts[0];
    expect(row).toMatchObject({
      chargeMicroUsd: 70_000,
      chargeState: "reconciled",
    });
  });
});

describe("finding status", () => {
  function seeded(): { store: Store; studyId: string } {
    const store = openExample();
    const { id } = put(store, study());
    runPair(store, id);
    return { store, studyId: id };
  }

  it("starts outstanding and stays one finding across repeats", () => {
    const { store } = seeded();
    const view = model(store);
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
    const row = model(store).findings.find((r) => r.id === FID);
    expect(row?.status).toBe("rejected");
    expect(row?.novelty).toBe("recurring");
    expect(row?.decision).toMatchObject({
      decision: "rejected",
      reason: "The reader is being replaced.",
      revisit: "when the reader changes",
    });
    expect(model(store).sections.rejected).toEqual([FID]);
    put(store, revisit(FID));
    expect(statusOf(store)).toBe("outstanding");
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
    expect(model(store).sections.resolved).toEqual([FID]);
  });

  it("never resolves from a historical replay alone, however complete", () => {
    const { store } = seeded();
    put(store, intervention(FID));
    put(store, recheck(KEY, { source: "historical-replay" }));
    expect(statusOf(store)).toBe("awaiting-recheck");
  });

  it("reopens on a live recheck that finds the cause, and on a later observation", () => {
    const { store } = seeded();
    put(store, intervention(FID));
    put(store, recheck(KEY, { at: "2026-12-20T00:00:00.000Z" }));
    expect(statusOf(store)).toBe("resolved");
    put(
      store,
      recheck(KEY, {
        at: "2026-12-22T00:00:00.000Z",
        probes: [{ probe: "omission", result: "cause-found", evidence: ["R"] }],
      }),
    );
    expect(statusOf(store)).toBe("reopened");
    expect(model(store).sections.reopened).toEqual([FID]);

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

describe("references", () => {
  it("refuses a fact about something the store does not hold, and stores nothing", () => {
    const store = openExample();
    const { id } = put(store, study());
    const before = model(store).storeRevision;
    const check = checkReport("D", [finding("A")]);
    expect(refusal(store, settlement(id, "check", check))).toBe(
      "unreserved-attempt",
    );
    expect(refusal(store, bundle("f".repeat(64), "text"))).toBe(
      "unknown-study",
    );
    expect(refusal(store, intervention(FID))).toBe("unknown-finding");
    expect(refusal(store, revisit(FID))).toBe("unknown-finding");
    expect(refusal(store, recheck(KEY))).toBe("unknown-intervention");
    expect(refusal(store, disp(id, FID, "rejected"))).toBe(
      "unknown-observation",
    );
    expect(model(store).storeRevision).toBe(before);
    settle(store, settlement(id, "check", check));
    expect(refusal(store, disp(id, "f1:other", "rejected"))).toBe(
      "unknown-observation",
    );
    expect(put(store, disp(id, FID, "rejected")).created).toBe(true);
  });

  it("tells the caller the digest a judge must carry", () => {
    const store = openExample();
    const { id } = put(store, study());
    const check = checkReport("D", [finding("A")]);
    expect(settle(store, settlement(id, "check", check)).reportDigest).toBe(
      reportDigest(check),
    );
  });
});

describe("charges", () => {
  it("lets the provider's reconciled usage stand whichever arrives first", () => {
    const reconciled = (id: string) => ({
      version: 1,
      type: "reconciliation",
      study: id,
      instance: "machine-defaults",
      case: "D",
      arm: "judge",
      number: 1,
      at: "2026-12-17T00:00:00.000Z",
      chargeMicroUsd: 70_000,
    });
    const check = checkReport("D", []);
    for (const first of ["settlement", "reconciliation"]) {
      const store = openExample();
      const { id } = put(store, study());
      put(store, reservation(id, "judge"));
      const settled = judgeSettlement(id, check, judgeReport("D", []));
      const facts = [settled, reconciled(id)];
      if (first === "reconciliation") facts.reverse();
      for (const fact of facts) put(store, fact);
      expect(model(store).attempts[0]).toMatchObject({
        chargeMicroUsd: 70_000,
        chargeState: "reconciled",
      });
    }
  });

  it("keeps each study's costs apart", () => {
    const store = openExample();
    const one = put(store, study());
    const two = put(store, study({ sources: [] }));
    for (const { id } of [one, two])
      settle(store, settlement(id, "check", checkReport("D", [])));
    expect(model(store).costs.byInstance).toHaveLength(2);
    expect(model(store).costs.chargedMicroUsd).toBe(240_000);
  });
});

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
  function seeded(): { store: Store; studyId: string } {
    const store = openExample();
    const { id } = put(store, study());
    runPair(store, id);
    put(store, intervention(FID));
    return { store, studyId: id };
  }

  it("does not resolve a later intervention with an earlier one's recheck", () => {
    const { store } = seeded();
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
    const { store } = seeded();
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
    const { store, studyId } = seeded();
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
    const { store, studyId } = seeded();
    expect(model(store).sections.newOrChanged).toEqual([FID]);
    put(
      store,
      disp(studyId, FID, "rejected", { date: "2026-12-18T00:00:00.000Z" }),
    );
    expect(model(store).sections.newOrChanged).toEqual([]);
    expect(model(store).sections.rejected).toEqual([FID]);
  });

  it("keeps where each observation was made", () => {
    const { store, studyId } = seeded();
    expect(model(store).findings[0]?.evidence).toEqual([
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

describe("novelty", () => {
  it("separates new, changed, recurring and carried", () => {
    const store = openExample();
    const protocol = (digit: string) => ({
      reference: "docs/procedure-pilot.md",
      digest: digit.repeat(64),
    });
    const one = put(store, study());
    runPair(store, one.id);
    expect(model(store).findings[0]?.novelty).toBe("new");
    const two = put(
      store,
      study({ protocol: protocol("2"), sealedAt: "2026-12-17T00:00:00.000Z" }),
    );
    runPair(store, two.id);
    expect(model(store).findings[0]?.novelty).toBe("recurring");
    const three = put(
      store,
      study({ protocol: protocol("3"), sealedAt: "2026-12-18T00:00:00.000Z" }),
    );
    const check = checkReport("D", [
      finding("A", { recommendation: "Remove the setting." }),
    ]);
    settle(store, settlement(three.id, "check", check));
    expect(model(store).findings[0]?.novelty).toBe("changed");
    const four = put(
      store,
      study({ protocol: protocol("4"), sealedAt: "2026-12-19T00:00:00.000Z" }),
    );
    settle(store, settlement(four.id, "check", checkReport("D", [])));
    expect(model(store).findings[0]?.novelty).toBe("carried");
    expect(model(store).sections.newOrChanged).toEqual([]);
  });
});

describe("outcome verdicts", () => {
  function withIntervention(): Store {
    const store = openExample();
    const { id } = put(store, study());
    runPair(store, id);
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
