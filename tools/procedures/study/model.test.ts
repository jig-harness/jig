/**
 * A study's report from a real store of synthetic facts: what is counted
 * together, what each charge is called, whose week it is, and that no word of
 * a finding is in it.
 */
import { describe, expect, test } from "bun:test";
import { isoFromMs, parseMs } from "../../../plugin/shared/time.ts";
import {
  checkReport,
  disposition,
  finding,
  judgeReport,
  judgeSettlement,
  openExample,
  type Overrides,
  put,
  REPOSITORY,
  reservation,
  settle,
  settlement,
  study,
  studyCase,
} from "../store/test-data.ts";
import type { StudyCase } from "../store/records.ts";
import type { Store } from "../store/store.ts";
import type { RunLog } from "./execute.ts";
import { renderStudyReport } from "./markdown.ts";
import { type ReportInput, type StudyReport, studyReport } from "./model.ts";
import { buildPacket, type PacketKey } from "./packet.ts";
import { completePairs } from "./pairs.ts";
import type { Sealed, SealedRun } from "./seal.ts";
import { settled } from "../pilot/test-pilot.ts";

const INSTANCE = "machine-defaults";
const CLAIM = "The reference says on. Omission disables review.";
/** The instant the judge of the default pair ends. */
const LAST = parseMs("2026-12-16T01:04:00.000Z");
const WEEK = 7 * 24 * 3_600_000;

/** One study in a store of its own over `cases`, and the report made of it. */
function bed(cases: Overrides[]) {
  const store = openExample();
  const { id } = put(store, study({ cases }));
  const own = cases as unknown as StudyCase[];
  const runs: SealedRun[] = [
    {
      instance: INSTANCE,
      digest: "a".repeat(64),
      maximum_micros: 5_000_000,
      cases: own.map((one) => ({
        case: one.case,
        manifest: one.snapshot,
        incomplete: null,
      })),
    },
  ];
  const sealed = {
    version: 1,
    id,
    repository: REPOSITORY,
    sealed_at: "2026-12-16T00:00:00.000Z",
    file: "/example/study.yaml",
    token: "s-example",
    runs,
    plan: {
      departures: ["range", "criteria"],
      study: {
        seed: "pilot-v1",
        sample: 30,
        range: {
          end: "e".repeat(40),
          base: "b".repeat(40),
          count: 500,
        },
        criteria: {
          minimum_pairs: 1,
          most_introduced_alarms: 1,
          least_additions: 2,
        },
        model_knowledge_ends: "2026-12-10",
        grader: "Example Grader",
      },
      selections: [
        {
          instance: INSTANCE,
          counts: { changes: 9, excluded: 4, eligible: 5, ordinary: 2 },
          cases: [],
          exclusions: [],
          unmatched: ["c-unmatched"],
        },
      ],
    },
  } as unknown as Sealed;
  const keyAt = (nowMs: number): PacketKey => {
    const facts = store.facts(nowMs);
    const record = facts.studies[0]?.record;
    const pairs =
      record === undefined ? [] : settled(completePairs(facts, id, record));
    return buildPacket(id, pairs).key;
  };
  const report = (over: Partial<ReportInput> = {}): StudyReport => {
    const nowMs = over.nowMs ?? LAST;
    return studyReport({
      sealed,
      facts: store.facts(nowMs),
      cases: own,
      logs: [],
      key: keyAt(nowMs),
      grades: null,
      packet: true,
      nowMs,
      ...over,
    });
  };
  return { store, id, sealed, report, keyAt, run: runs[0] as SealedRun };
}

/** Both arms of one case; the judge confirms the one finding, unless `judge` says what became of its request. */
function ran(store: Store, id: string, name: string, judge?: Overrides): void {
  const found = checkReport(name, [finding("A")]);
  settle(
    store,
    settlement(id, "check", found, { case: name, chargeMicroUsd: 0 }),
  );
  settle(
    store,
    judge === undefined
      ? judgeSettlement(id, found, judgeReport(name, [disposition("A")]), {
          case: name,
        })
      : settlement(id, "judge", null, {
          case: name,
          outcome: "incomplete",
          reason: "the answer was no report",
          ...judge,
        }),
  );
}

const only = ({ procedures }: StudyReport) => {
  const [one] = procedures;
  if (one === undefined) throw new Error("the report has no procedure");
  return one;
};

describe("a study's report", () => {
  test("counts cohorts apart, and recorded runs apart from simulated ones", () => {
    const { store, id, report } = bed([
      studyCase("D"),
      studyCase("G", { basis: "event-verified" }),
      studyCase("H"),
      studyCase("I", { cohort: "incident" }),
      studyCase("E", { cohort: "control" }),
    ]);
    for (const name of ["D", "G", "H", "I", "E"]) ran(store, id, name);
    const { groups, decision } = only(report());
    expect(
      groups.map((one) => [
        one.cohort,
        one.basis,
        one.complete,
        one.decision === null,
      ]),
    ).toEqual([
      ["ordinary", "simulated", 2, false],
      ["ordinary", "event-verified", 1, false],
      ["incident", "simulated", 1, true],
      ["control", "simulated", 1, true],
    ]);
    expect(decision.basis).toBe("simulated");
  });

  test("calls each charge by what came of it", () => {
    const { store, id, report } = bed(
      ["D", "F", "U", "O"].map((one) => studyCase(one)),
    );
    ran(store, id, "D");
    ran(store, id, "F", { chargeMicroUsd: 30_000 });
    ran(store, id, "U", { chargeMicroUsd: null });
    put(store, reservation(id, "check", { case: "O" }));
    put(
      store,
      reservation(id, "judge", { case: "O", reservedMicroUsd: 70_000 }),
    );
    expect(only(report()).charges).toEqual({
      charged: 150_000,
      of_failures: 30_000,
      held: 570_000,
      maximum: 5_000_000,
    });
    put(store, {
      version: 1,
      type: "reconciliation",
      study: id,
      instance: INSTANCE,
      case: "U",
      arm: "judge",
      number: 1,
      at: "2026-12-16T01:04:00.000Z",
      chargeMicroUsd: 40_000,
    });
    expect(only(report()).charges).toMatchObject({
      charged: 190_000,
      of_failures: 70_000,
      held: 70_000,
    });
  });

  test("says why a pair is incomplete, and that a run ended early", () => {
    const { store, id, report, run } = bed(
      ["D", "F", "N", "S"].map((one) => studyCase(one)),
    );
    ran(store, id, "D");
    ran(store, id, "F", { chargeMicroUsd: 30_000 });
    const [, , , silent] = run.cases;
    if (silent !== undefined)
      silent.incomplete = { code: "unsafe", reason: "a path of this machine" };
    const log: RunLog = {
      instance: INSTANCE,
      started_at: "2026-12-16T01:00:00.000Z",
      finished_at: "2026-12-16T01:04:00.000Z",
      reasons: [
        { case: "N", code: "denied", reason: "the ceiling is reached" },
      ],
      unclosed: 0,
    };
    const { stopped, incomplete, decision } = only(report({ logs: [log] }));
    expect(stopped).toBe("1 of 4 cases were not done, the ceiling is reached");
    expect(decision).toMatchObject({ verdict: "collect-evidence", rule: 1 });
    expect(decision.reasons[0]).toContain("before every case was done");
    const reasons = new Map(incomplete.map((one) => [one.case, one.reasons]));
    expect([...reasons.keys()].sort()).toEqual(["F", "N", "S"]);
    expect(reasons.get("F")?.join()).toContain("the answer was no report");
    expect(reasons.get("N")).toContain("denied: the ceiling is reached");
    expect(reasons.get("S")).toContain("unsafe: a path of this machine");
  });

  test("is stopped when its last check reported and nobody asked the judge, unless it never could be asked", () => {
    const { store, id, report } = bed([studyCase("D"), studyCase("F")]);
    ran(store, id, "D");
    const found = checkReport("F", [finding("A")]);
    const over = { case: "F", chargeMicroUsd: 0 };
    settle(store, settlement(id, "check", found, over));
    const saying = (code: string) =>
      only(
        report({
          logs: [
            {
              instance: INSTANCE,
              started_at: "2026-12-16T01:00:00.000Z",
              finished_at: "2026-12-16T01:04:00.000Z",
              reasons: [{ case: "F", code, reason: "an example reason" }],
              unclosed: 0,
            },
          ],
        }),
      );
    const stopped = "1 of 2 cases were not done";
    expect(only(report()).stopped).toBe(stopped);
    for (const code of ["route-drift", "denied", "provider-failure"])
      expect(saying(code)).toMatchObject({
        stopped: `${stopped}, an example reason`,
        decision: { verdict: "collect-evidence", rule: 1 },
      });
    expect(saying("too-large").stopped).toBeNull();
  });

  test("takes no pair for graded that its packet leaves out, and no grades of another packet", () => {
    const { store, id, report, keyAt } = bed([studyCase("D"), studyCase("F")]);
    ran(store, id, "D");
    const key = keyAt(LAST);
    const graded = (items: readonly { item: string }[]) =>
      items.map(({ item }) => ({
        item,
        verdict: "confirmed" as const,
        evidence: ["the two commits"],
      }));
    const grades = {
      version: 1 as const,
      packet: key.packet,
      grader: "Example Grader",
      produced_neither_report: true as const,
      started_at: isoFromMs(LAST),
      finished_at: isoFromMs(LAST),
      minutes: 1,
      observations: graded(key.observations),
      recommendations: graded(key.recommendations),
    };
    ran(store, id, "F");
    const stale = report({ key, grades });
    expect(only(stale)).toMatchObject({
      groups: [{ complete: 2, unpacked: 1, ungraded: 0 }],
      decision: { verdict: "collect-evidence", rule: 1 },
    });
    expect(only(stale).decision.reasons).toContain(
      "1 complete pair that no grader was given",
    );
    expect(only(report({ key: null })).groups[0]?.unpacked).toBe(2);
    const other = report({ grades });
    expect(other.grading.state).toBe("waiting");
    expect(only(other).groups[0]).toMatchObject({ unpacked: 0, ungraded: 4 });
  });

  test("says so when the packet is gone and nobody graded it", () => {
    const { store, id, report } = bed([studyCase("D")]);
    ran(store, id, "D");
    const gone = report({ packet: false });
    expect(gone.grading.state).toBe("no-packet");
    expect(renderStudyReport(gone)).toContain("cannot be made again");
  });

  test("names a case the judge may remember up to the last second its model may know of", () => {
    const cases = [
      studyCase("D", { headCommitTime: "2026-12-10T23:59:59.000Z" }),
      studyCase("F", { headCommitTime: "2026-12-11T00:00:00.000Z" }),
    ];
    const { report, sealed } = bed(cases);
    expect(only(report()).remembered).toEqual(["D"]);
    const { study: asked } = sealed.plan;
    asked.model_knowledge_ends = null;
    expect(only(report()).remembered).toEqual(["D", "F"]);
  });

  test("gives the grader a week from the last scheduled case or a stop", () => {
    const { store, id, report } = bed([studyCase("D"), studyCase("F")]);
    expect(report().grading).toMatchObject({
      state: "nothing-to-grade",
      due: null,
      in_time: null,
    });
    // A run that stopped before any attempt settled still starts the week from the stop.
    const earlyStop: RunLog = {
      instance: INSTANCE,
      started_at: "2026-12-16T01:00:00.000Z",
      finished_at: "2026-12-16T02:00:00.000Z",
      reasons: [{ case: "D", code: "denied", reason: "grant revoked" }],
      unclosed: 0,
    };
    expect(
      report({ logs: [earlyStop], nowMs: parseMs("2026-12-23T02:00:00.000Z") })
        .grading,
    ).toMatchObject({
      due: "2026-12-23T02:00:00.000Z",
      in_time: true,
    });
    ran(store, id, "D");
    const due = "2026-12-23T01:04:00.000Z";
    expect(report({ nowMs: LAST + WEEK }).grading).toMatchObject({
      state: "waiting",
      due,
      in_time: true,
    });
    expect(report({ nowMs: LAST + WEEK + 1 }).grading).toMatchObject({
      state: "waiting",
      due,
      in_time: false,
    });
    // When the run stops later than its last settled attempt, the week starts at the stop.
    const laterStop: RunLog = {
      instance: INSTANCE,
      started_at: "2026-12-16T01:00:00.000Z",
      finished_at: "2026-12-17T06:00:00.000Z",
      reasons: [{ case: "F", code: "cancelled", reason: "stopped" }],
      unclosed: 0,
    };
    expect(
      report({
        logs: [laterStop],
        nowMs: parseMs("2026-12-24T06:00:00.000Z"),
      }).grading,
    ).toMatchObject({
      state: "waiting",
      due: "2026-12-24T06:00:00.000Z",
      in_time: true,
    });
    // A no-op re-run of a completed study does not move the due date forward.
    ran(store, id, "F");
    const completedRerun: RunLog = {
      instance: INSTANCE,
      started_at: "2026-12-30T01:00:00.000Z",
      finished_at: "2026-12-30T01:01:00.000Z",
      reasons: [],
      unclosed: 0,
    };
    expect(
      report({
        logs: [completedRerun],
        nowMs: LAST + WEEK + 1,
      }).grading,
    ).toMatchObject({
      state: "waiting",
      due,
      in_time: false,
    });
  });

  test("starts the week at a case whose judge the run log alone says was never asked", () => {
    const { store, id, report } = bed([studyCase("D"), studyCase("F")]);
    ran(store, id, "D");
    settle(
      store,
      settlement(id, "check", checkReport("F", [finding("A")]), {
        case: "F",
        chargeMicroUsd: 0,
      }),
    );
    const refused: RunLog = {
      instance: INSTANCE,
      started_at: "2026-12-16T01:00:00.000Z",
      finished_at: "2026-12-17T06:00:00.000Z",
      reasons: [{ case: "F", code: "too-large", reason: "it is too large" }],
      unclosed: 0,
    };
    const made = report({
      logs: [refused],
      nowMs: parseMs("2026-12-24T05:00:00.000Z"),
    });
    expect(only(made).stopped).toBeNull();
    expect(made.grading).toMatchObject({
      due: "2026-12-24T06:00:00.000Z",
      in_time: true,
    });
  });

  test("holds the grader to that week by when they finished, however late it is made", () => {
    const { store, id, report, keyAt } = bed([studyCase("D")]);
    ran(store, id, "D");
    const key = keyAt(LAST);
    const graded = (items: readonly { item: string }[]) =>
      items.map(({ item }) => ({
        item,
        verdict: "confirmed" as const,
        evidence: ["the two commits"],
      }));
    const finishing = (at: number) =>
      report({
        nowMs: LAST + 2 * WEEK,
        key,
        grades: {
          version: 1,
          packet: key.packet,
          grader: "Example Grader",
          produced_neither_report: true,
          started_at: isoFromMs(LAST),
          finished_at: isoFromMs(at),
          minutes: 40,
          observations: graded(key.observations),
          recommendations: graded(key.recommendations),
        },
      });
    const inTime = finishing(LAST + WEEK);
    expect(inTime.grading).toMatchObject({ state: "graded", in_time: true });
    expect(only(inTime).decision).toMatchObject({ rule: 3 });
    expect(only(inTime).groups[0]).toMatchObject({
      ungraded: 0,
      observations: { both: { confirmed: 1 } },
      effects: { retained: { confirmed: 1 } },
    });
    expect(renderStudyReport(inTime)).toContain(
      "Example Grader finished at 2026-12-23T01:04:00.000Z, within the week",
    );
    const late = finishing(LAST + WEEK + 1);
    expect(late.grading.in_time).toBe(false);
    expect(renderStudyReport(late)).toContain("after the week");
  });

  test("lists a retry without changing counts or the grading deadline", () => {
    const { store, id, report } = bed([studyCase("D")]);
    ran(store, id, "D", { chargeMicroUsd: 30_000 });
    const before = only(report());
    const found = checkReport("D", [finding("A")]);
    settle(
      store,
      judgeSettlement(id, found, judgeReport("D", [disposition("A")]), {
        number: 2,
        finishedAt: "2026-12-16T08:00:00.000Z",
      }),
    );
    const made = report({ nowMs: LAST + WEEK + 1 });
    const after = only(made);
    expect(after.retries).toMatchObject([
      { case: "D", arm: "judge", number: 2 },
    ]);
    expect(after.groups).toEqual(before.groups);
    expect(after.groups[0]?.complete).toBe(0);
    expect(made.grading.due).toBe(isoFromMs(LAST + WEEK));
  });

  test("quotes no finding, in either file", () => {
    const { store, id, report } = bed([studyCase("D")]);
    ran(store, id, "D");
    const made = report();
    expect(only(made).groups[0]).toMatchObject({ complete: 1, ungraded: 2 });
    const page = renderStudyReport(made);
    for (const text of [JSON.stringify(made), page]) {
      expect(text).not.toContain(CLAIM);
      expect(text).not.toContain("Document the default as off.");
    }
    expect(page).toContain("**collect the missing evidence first** (rule 1");
    expect(page).toContain("- 2 items without a grade");
    expect(page).toContain("| ordinary, simulated | 1 of 1 |");
    expect(page).toContain("- c-unmatched");
    expect(made.departures).toEqual(["range", "criteria"]);
    expect(page).toContain("Its own: range, criteria.");
    expect(page).toContain(
      "Example Grader has until 2026-12-23T01:04:00.000Z.",
    );
  });
});
