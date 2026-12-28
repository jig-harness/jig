/**
 * Paired counts, charges and references: what a duplicate, a retry, a late
 * arrival or a record about something unknown may change, which is nothing.
 */
import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { parseMs } from "../../../plugin/shared/time.ts";
import { renderMarkdown } from "./markdown.ts";
import {
  AS_OF,
  bundle,
  checkReport,
  disp,
  disposition,
  FID,
  finding,
  GOAL,
  intervention,
  judgeReport,
  judgeSettlement,
  KEY,
  openExample,
  put,
  recheck,
  refusal,
  reportDigest,
  REPOSITORY,
  reservation,
  revisit,
  runPair,
  seeded,
  settle,
  settlement,
  study,
  studyCase,
} from "./test-data.ts";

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
    const pairs = store.model(AS_OF).pairs;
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
    const before = store.model(AS_OF);
    // Replays change nothing.
    expect(put(store, reservation(id, "check")).created).toBe(false);
    expect(settle(store, settlement(id, "check", check)).created).toBe(false);
    const after = store.model(AS_OF);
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
    expect(after.costs.retryMicroUsd).toBe(90_000);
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
    const pair = store
      .model(AS_OF)
      .pairs.find((row) => row.cohort === "ordinary");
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
    const pair = store
      .model(AS_OF)
      .pairs.find((row) => row.cohort === "ordinary");
    expect(pair?.complete).toBe(0);
    expect(pair?.incomplete[0]?.reasons.join(" ")).toContain("each baseline");
  });

  it("keeps nothing of a refused settlement", () => {
    const store = openExample();
    const { id } = put(store, study());
    put(store, reservation(id, "check"));
    const before = store.model(AS_OF);
    const report = checkReport("D", [
      finding("A"),
      finding("B", { evidence: ["Q"] }),
    ]);
    expect(refusal(store, settlement(id, "check", report))).toBe(
      "unknown-evidence",
    );
    expect(store.model(AS_OF)).toEqual(before);
    // A's text was written before B was refused, then rolled back.
    const db = new Database(join(store.directory, "state.sqlite"));
    expect(db.query("SELECT COUNT(*) AS n FROM bundle_contents").get()).toEqual(
      {
        n: 0,
      },
    );
    db.close();
  });

  it("refuses a different result for a settled attempt and keeps the first", () => {
    const store = openExample();
    const { id } = put(store, study());
    settle(store, settlement(id, "check", checkReport("D", [finding("A")])));
    expect(refusal(store, settlement(id, "check", checkReport("D", [])))).toBe(
      "conflict",
    );
    const kept = store.model(AS_OF).attempts.find((row) => row.arm === "check");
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
    const rows = store.model(AS_OF).attempts;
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
    const pair = other
      .model(AS_OF)
      .pairs.find((row) => row.cohort === "ordinary");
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
          content: null,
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
    const rows = store.model(AS_OF).pairs;
    const ordinary = rows.find((pair) => pair.cohort === "ordinary");
    expect(ordinary?.complete).toBe(0);
    expect(ordinary?.incomplete[0]?.reasons.join(" ")).toContain("unavailable");
    // What never existed is a gap, not evidence the store has lost.
    expect(
      store
        .model(AS_OF)
        .missingEvidence.flatMap((item) => item.neededBy)
        .filter((text) => text.startsWith("input P of machine-defaults/D")),
    ).toEqual([]);
    const control = rows.find((pair) => pair.cohort === "control");
    expect(control?.incomplete[0]?.reasons.join(" ")).toContain("not settled");
    const unsettled = store
      .model(AS_OF)
      .attempts.find((row) => row.case === "E");
    expect(unsettled).toMatchObject({
      status: "unsettled",
      chargeState: "unresolved",
    });
    expect(store.model(AS_OF).costs.unresolvedAttempts).toBe(1);
    expect(store.model(AS_OF).costs.heldMicroUsd).toBe(500_000);
  });

  it("pairs a case whose optional input is partial", () => {
    const store = openExample();
    const [first, ...rest] = studyCase("D").inputs as Record<string, unknown>[];
    const optional = {
      ...first,
      required: false,
      coverage: "partial",
      gap: "older logs were rotated",
    };
    const { id } = put(
      store,
      study({ cases: [studyCase("D", { inputs: [optional, ...rest] })] }),
    );
    runPair(store, id);
    expect(store.model(AS_OF).pairs[0]?.complete).toBe(1);
  });

  it("counts each recommendation of one cause, and one cause however it is written", () => {
    const store = openExample();
    const { id } = put(store, study());
    const check = checkReport("D", [
      finding("A"),
      finding("B", { recommendation: "Remove the setting." }),
      finding("C", { cause: "Stale  Default" }),
    ]);
    settle(store, settlement(id, "check", check));
    // The judge dismisses one copy of a piece of advice and confirms the other.
    settle(
      store,
      judgeSettlement(
        id,
        check,
        judgeReport("D", [
          disposition("A", "confirm"),
          disposition("B", "uncertain"),
          disposition("C", "dismiss"),
        ]),
      ),
    );
    const pair = store
      .model(AS_OF)
      .pairs.find((row) => row.cohort === "ordinary");
    expect(pair?.counts).toEqual({
      retained: 1,
      uncertain: 1,
      dismissed: 0,
      added: 0,
    });
  });

  it("gives one study one id however its repository is spelled", () => {
    const store = openExample();
    const { id } = put(store, study());
    const again = put(store, study({ repository: "Example/App" }));
    expect(again).toMatchObject({ id, created: false });
  });

  it("names the study of every attempt in the Markdown", () => {
    const { store, studyId } = seeded();
    put(store, reservation(studyId, "check", { number: 2 }));
    const markdown = renderMarkdown(store.model(AS_OF));
    const short = studyId.slice(0, 8);
    for (const title of ["### Retries", "## Incomplete attempts"])
      expect(markdown.slice(markdown.indexOf(title)).split("\n")[4]).toContain(
        short,
      );
    expect(markdown).toContain(`${short} D check 1: R, S`);
  });

  it("counts two causes apart whatever characters their scopes hold", () => {
    const store = openExample();
    const { id } = put(store, study());
    const check = checkReport("D", [
      finding("A", { scope: "a|b", cause: "c" }),
      finding("B", { scope: "a", cause: "b|c" }),
    ]);
    settle(store, settlement(id, "check", check));
    settle(
      store,
      judgeSettlement(
        id,
        check,
        judgeReport("D", [disposition("A"), disposition("B")]),
      ),
    );
    const pair = store
      .model(AS_OF)
      .pairs.find((row) => row.cohort === "ordinary");
    expect(pair?.counts.retained).toBe(2);
  });

  it("keeps the earliest seal time whichever copy of a study arrives first", () => {
    const early = study();
    const late = study({ sealedAt: "2026-12-18T00:00:00.000Z" });
    for (const order of [
      [early, late],
      [late, early],
    ]) {
      const store = openExample();
      for (const copy of order) put(store, copy);
      expect(store.model(AS_OF).studies).toHaveLength(1);
      expect(store.model(AS_OF).studies[0]?.sealedAt).toBe(
        "2026-12-16T00:00:00.000Z",
      );
    }
  });

  it("reads a settlement without a report as one whose report is null", () => {
    const store = openExample();
    const { id } = put(store, study());
    const failed = settlement(id, "check", null, {
      outcome: "incomplete",
      reason: "timeout",
    });
    settle(store, failed);
    const { report: _report, ...omitted } = failed;
    expect(put(store, omitted).created).toBe(false);
  });

  it("leaves out a result or a charge that came after the as-of instant", () => {
    const { store, studyId } = seeded();
    put(store, {
      version: 1,
      type: "reconciliation",
      study: studyId,
      instance: "machine-defaults",
      case: "D",
      arm: "check",
      number: 1,
      at: "2026-12-20T00:00:00.000Z",
      chargeMicroUsd: 777_000,
    });
    const check = (instant: string) =>
      store
        .model(parseMs(instant))
        .attempts.find((item) => item.arm === "check");
    expect(check("2026-12-16T01:01:59.999Z")?.status).toBe("unsettled");
    expect(check("2026-12-16T01:02:00.000Z")).toMatchObject({
      status: "complete",
      chargeMicroUsd: 120_000,
    });
    expect(check("2026-12-20T00:00:00.000Z")?.chargeMicroUsd).toBe(777_000);
  });

  it("leaves out an attempt reserved after the as-of instant", () => {
    const store = openExample();
    const { id } = put(store, study());
    put(store, reservation(id, "check"));
    const at = (instant: string) =>
      store.model(parseMs(instant)).attempts.length;
    expect(at("2026-12-16T00:59:59.999Z")).toBe(0);
    expect(at("2026-12-16T01:00:00.000Z")).toBe(1);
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
    const view = store.model(AS_OF);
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
    const row = store.model(AS_OF).attempts[0];
    expect(row).toMatchObject({
      chargeMicroUsd: 70_000,
      chargeState: "reconciled",
    });
  });

  it("keeps the status of advice the judge dismissed and then gave itself", () => {
    const store = openExample();
    const { id } = put(store, study());
    const check = checkReport("D", [finding("A")]);
    settle(store, settlement(id, "check", check));
    settle(
      store,
      judgeSettlement(
        id,
        check,
        judgeReport("D", [disposition("A", "dismiss")], [finding("C")]),
      ),
    );
    const pair = store
      .model(AS_OF)
      .pairs.find((row) => row.cohort === "ordinary");
    expect(pair?.complete).toBe(1);
    expect(pair?.counts).toEqual({
      retained: 1,
      uncertain: 0,
      dismissed: 0,
      added: 0,
    });
  });

  it("is incomplete when an addition takes a baseline finding's id", () => {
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
          [disposition("A", "confirm")],
          [finding("A", { cause: "other" })],
        ),
      ),
    );
    const pair = store
      .model(AS_OF)
      .pairs.find((row) => row.cohort === "ordinary");
    expect(pair?.complete).toBe(0);
    expect(pair?.incomplete[0]?.reasons.join(" ")).toContain("repeats");
  });

  it("refuses a time that cannot be, and pairs no judge that began before its check ended", () => {
    const store = openExample();
    const { id } = put(store, study());
    expect(
      refusal(
        store,
        reservation(id, "check", { startedAt: "2026-12-15T23:00:00.000Z" }),
      ),
    ).toBe("impossible-time");
    const check = checkReport("D", [finding("A")]);
    put(store, reservation(id, "check"));
    expect(
      refusal(
        store,
        settlement(id, "check", check, {
          finishedAt: "2026-12-16T00:59:00.000Z",
        }),
      ),
    ).toBe("impossible-time");
    put(store, settlement(id, "check", check));
    put(
      store,
      reservation(id, "judge", { startedAt: "2026-12-16T01:01:00.000Z" }),
    );
    put(
      store,
      judgeSettlement(
        id,
        check,
        judgeReport("D", [disposition("A", "confirm")]),
      ),
    );
    const pair = store
      .model(AS_OF)
      .pairs.find((row) => row.cohort === "ordinary");
    expect(pair?.complete).toBe(0);
    expect(pair?.incomplete[0]?.reasons.join(" ")).toContain("before");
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
      expect(store.model(AS_OF).attempts[0]).toMatchObject({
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
    expect(store.model(AS_OF).costs.byInstance).toHaveLength(2);
    expect(store.model(AS_OF).costs.chargedMicroUsd).toBe(240_000);
  });
});

describe("references", () => {
  it("refuses a fact about something the store does not hold, and stores nothing", () => {
    const store = openExample();
    const { id } = put(store, study());
    const before = store.model(AS_OF).storeRevision;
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
    expect(store.model(AS_OF).storeRevision).toBe(before);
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

  it("refuses an intervention aimed at another scope than its finding's", () => {
    const { store } = seeded();
    expect(
      refusal(
        store,
        intervention(FID, { goal: { ...GOAL, scope: "progress review" } }),
      ),
    ).toBe("scope-mismatch");
    expect(put(store, intervention(FID)).created).toBe(true);
  });
});
