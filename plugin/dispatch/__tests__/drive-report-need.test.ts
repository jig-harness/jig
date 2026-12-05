/**
 * A drive's need shows the drive's closing report: a parked or stopped
 * drive whose stop this host's launch produced carries that launch's
 * `concluded`, and its `question` while the park it asks about still waits,
 * onto *What needs you*; a drive with no report, or a stop another driver
 * wrote, shows none.
 */
import { describe, expect, it } from "bun:test";
import type { ClosingReport } from "../../shared/closing-report.ts";
import { isoFromMs, parseMs } from "../../shared/time.ts";
import type { ReadRecord } from "../lib/launches.ts";
import { buildLine } from "../lib/line.ts";
import { withToolFailureRearm } from "../lib/drive-report-need.ts";
import { type PlanInput, planTick } from "../lib/plan.ts";
import type { DrivenPr, WaitingPark } from "../lib/types.ts";
import { SLUG } from "./fixtures.ts";
import { input as lineInput, PATH, record, report } from "./line-fixtures.ts";
import { planInput } from "./plan-input-fixtures.ts";

const NOW_MS = parseMs("2026-11-30T20:00:00.000Z");
const LAUNCHED = isoFromMs(NOW_MS - 3_600_000);
const STOPPED = isoFromMs(NOW_MS - 600_000);
const EXITED = isoFromMs(NOW_MS - 590_000);
const ID = "20261130T190000Z-aaaaaaaa";
const CONCLUDED =
  "HITL_PARKED: one parked item waits on a person. Fixed both review threads on the parser.";
const QUESTION = "Should the parser accept a trailing comma?";

/** A park still waiting on its answer, framed with a decision that asks `question`. */
const park = (key: string, question: string): WaitingPark => ({
  key,
  kind: "finding",
  lines: [],
  decision: {
    schema: "parked-decision/v1",
    class: "scope",
    call: {
      id: "a",
      question,
      options: [
        { id: "yes", name: "Accept", summary: "Accept it.", pay: ["None."] },
        { id: "no", name: "Refuse", summary: "Refuse it.", pay: ["None."] },
      ],
      recommended: "yes",
      why: "The grammar allows it.",
    },
    steps: [],
    alreadyDone: "Nothing.",
  },
});

const drive = (
  cls: DrivenPr["class"],
  heartbeat = STOPPED,
  waiting?: WaitingPark[],
): DrivenPr => ({
  number: 7,
  url: `https://github.com/${SLUG}/pull/7`,
  title: "Pull request 7",
  head: "feature/7",
  class: cls,
  why: "stopped HITL_PARKED",
  evidence: { generation: 3, exit: 10, heartbeat, driver: "stopped" },
  ...(waiting === undefined ? {} : { waiting }),
});

const closing = (question?: string): ClosingReport => ({
  schema: "closing-report/v1",
  concluded: CONCLUDED,
  ...(question === undefined ? {} : { question }),
  suggested_next: {
    step: "Answer the parked question.",
    owner: "person",
    act: "Decide",
  },
  cause: "needs-person",
});

/** The rearm launch that started the driver, ended with `code`, keeping `kept`. */
function launch(
  code: number,
  kept: ClosingReport | null,
  action: "rearm" | "takeover" = "rearm",
): ReadRecord {
  return {
    ...record(
      { id: ID, repo: SLUG, pr: 7, createdAt: LAUNCHED, action },
      {
        kind: "ended",
        exit: { at: EXITED, code, signal: null },
        process: null,
      },
    ),
    report: kept === null ? null : { report: kept, by: "driver", at: EXITED },
  };
}

const plan = (over: Partial<PlanInput>) => planInput(NOW_MS, over);

const needOf = (input: PlanInput) =>
  planTick(input).actions.find(
    (a) => a.stage === "notify" && a.target === "PR #7",
  );

function lineNeed(input: PlanInput) {
  const action = needOf(input);
  const line = buildLine(
    lineInput({
      inputs: new Map([
        [
          PATH,
          {
            drives: [],
            known: [],
            sessions: { ok: true, source: "fake", workspaces: [] },
          },
        ],
      ]),
      reports: [report({ slug: SLUG, actions: action ? [action] : [] })],
      records: [...input.launches],
    }),
  );
  return line.needs.find((n) => n.target === "PR #7");
}

describe("a drive's closing report on its need", () => {
  it("shows a parked drive's concluded and question", () => {
    const input = plan({
      drives: [drive("parked", STOPPED, [park("F1", QUESTION)])],
      launches: [launch(10, closing(QUESTION))],
    });
    expect(needOf(input)).toMatchObject({
      cause: "parked",
      launched: true,
      evidence: { concluded: CONCLUDED, question: QUESTION },
    });
    expect(lineNeed(input)).toMatchObject({
      cause: "parked",
      concluded: CONCLUDED,
      question: QUESTION,
    });
  });

  it("drops the question once its park is answered and the drive waits on another", () => {
    const input = plan({
      drives: [
        drive("parked", STOPPED, [park("F2", "Should the lexer keep tabs?")]),
      ],
      launches: [launch(10, closing(QUESTION))],
    });
    expect(needOf(input)?.evidence.question).toBeUndefined();
    const need = lineNeed(input);
    expect(need).toMatchObject({ cause: "parked", concluded: CONCLUDED });
    expect(need?.question).toBeNull();
  });

  it("shows a takeover's report on a stop with no question", () => {
    const input = plan({
      drives: [drive("needs-person")],
      launches: [launch(10, closing(), "takeover")],
    });
    const need = lineNeed(input);
    expect(need).toMatchObject({ cause: "needs-person", concluded: CONCLUDED });
    expect(need?.question).toBeNull();
  });

  it("shows nothing for a drive whose launch left no report", () => {
    const input = plan({
      drives: [drive("parked")],
      launches: [launch(10, null)],
    });
    expect(needOf(input)?.evidence.concluded).toBeUndefined();
    expect(lineNeed(input)?.concluded).toBeUndefined();
  });

  it("does not take the report of a launch whose driver did not write the stop", () => {
    const input = plan({
      drives: [
        drive("parked", isoFromMs(NOW_MS - 60_000), [park("F1", QUESTION)]),
      ],
      launches: [launch(10, closing(QUESTION))],
    });
    const need = needOf(input);
    expect(need?.cause).toBe("parked");
    expect(need?.launched).toBeUndefined();
    expect(need?.evidence.concluded).toBeUndefined();
    expect(need?.evidence.question).toBeUndefined();
  });

  it("shows the question of an unframed park whose reason already is one", () => {
    const reason = "Should the parser accept a trailing comma?";
    const unframed: WaitingPark = {
      key: "F2",
      kind: "finding",
      lines: [],
      reason,
    };
    const input = plan({
      drives: [drive("parked", STOPPED, [unframed])],
      launches: [launch(10, closing(reason))],
    });
    expect(needOf(input)).toMatchObject({ evidence: { question: reason } });
  });

  it("does not take the report of a launch when another driver, started before it, wrote the stop", () => {
    const later = drive("parked", STOPPED, [park("F1", QUESTION)]);
    later.evidence = {
      ...later.evidence,
      started: isoFromMs(NOW_MS - 4_000_000),
    };
    const input = plan({
      drives: [later],
      launches: [launch(10, closing(QUESTION))],
    });
    const need = needOf(input);
    expect(need?.launched).toBeUndefined();
    expect(need?.evidence.concluded).toBeUndefined();
  });
});

describe("tool-failure recovery", () => {
  const stoppedToolFailure = (): DrivenPr => ({
    ...drive("needs-person"),
    evidence: {
      generation: 3,
      exit: 1,
      heartbeat: STOPPED,
      headSha: "a".repeat(40),
    },
  });

  it("re-arms an exit-1 tool-failed report that carries the retry-safe signal", () => {
    const report: ClosingReport = {
      ...closing(),
      cause: "tool-failed",
      suggested_next: {
        step: "The line re-drives this retry-safe tool failure once for the current head.",
        owner: "line",
      },
      retry_safe: true,
    };

    expect(
      withToolFailureRearm(stoppedToolFailure(), [launch(1, report)]),
    ).toMatchObject({
      class: "re-armable",
      why: expect.stringContaining("re-arm the drive"),
    });
  });

  it("does not re-arm an exit-1 report whose line next step carries no retry-safe signal", () => {
    const pr = stoppedToolFailure();
    const report: ClosingReport = {
      ...closing(),
      cause: "tool-failed",
      suggested_next: {
        step: "The line re-drives this confirmed tool failure once for the current head.",
        owner: "line",
      },
    };

    expect(withToolFailureRearm(pr, [launch(1, report)])).toEqual(pr);
  });

  it("does not re-arm an exit-1 report that still directs a person", () => {
    const pr = stoppedToolFailure();
    const report: ClosingReport = {
      ...closing(),
      cause: "tool-failed",
      suggested_next: {
        step: "Inspect the Ready-mark observation before deciding whether to retry.",
        owner: "person",
        act: "Investigate",
      },
    };
    const launchRecord = launch(1, report);

    expect(withToolFailureRearm(pr, [launchRecord])).toEqual(pr);
  });
});
