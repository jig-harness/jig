/**
 * The outcome check study's command: reads one handoff record or builds a
 * demonstration, validates the capture, links the intervention once to
 * the Procedures outcome record in a simulation (no store is read),
 * computes the verdict and an independent
 * reviewer's recommendation. It reads local input only, writes nothing,
 * calls nothing outside this machine and changes no delivery or dispatch
 * decision.
 *
 * Exit 0 with the report; exit 1 with the report when the capture is
 * invalid; exit 2 for a usage error, unreadable input or a record that
 * cannot be read.
 */
import { readFileSync } from "node:fs";
import { cli, strictOptions } from "../../lib/cli.ts";
import { ExitError, USAGE_EXIT } from "../../plugin/shared/cli.ts";
import { currentMs, parseMs } from "../../plugin/shared/time.ts";
import {
  type Admission,
  type AdmissionLimits,
  DEFAULT_ADMISSION_LIMITS,
} from "./admission.ts";
import {
  type CaptureCheck,
  type DeliveryRecord,
  type Goal,
  type Handoff,
  checkCapture,
  linkIntervention,
} from "./handoff.ts";
import { parseHandoff } from "./record.ts";
import { renderStudy } from "./report.ts";
import { type ReviewRecommendation, reviewChange } from "./review.ts";
import { SCENARIOS, scenario } from "./scenarios.ts";
import {
  type ReopenResult,
  type Verdict,
  reopenFindings,
  verdictOf,
} from "./verdict.ts";

export interface LinkReport {
  key: string;
  created: boolean;
  replayCreated: boolean;
  records: number;
}

export interface StudyReport {
  source: "demonstration" | "handoff";
  scenario: string | null;
  captured: CaptureCheck;
  /** A record carries no capture time, so when it was written is not checked. */
  captureTiming: "unverified";
  owed: boolean;
  reason: string | null;
  goal: Goal | null;
  link: LinkReport | null;
  delivery: DeliveryRecord | null;
  admissionWindows: Admission | null;
  verdict: Verdict | null;
  reopening: ReopenResult | null;
  review: ReviewRecommendation | null;
  automaticReversal: false;
}

export interface StudyOptions {
  scenario?: string;
  conflictShareTolerance?: number;
  validationWaitTolerance?: number;
}

function limitsOf(
  options: StudyOptions | undefined,
): AdmissionLimits | undefined {
  if (
    options?.conflictShareTolerance === undefined &&
    options?.validationWaitTolerance === undefined
  )
    return undefined;
  return {
    conflictShare:
      options.conflictShareTolerance ?? DEFAULT_ADMISSION_LIMITS.conflictShare,
    validationWait:
      options.validationWaitTolerance ??
      DEFAULT_ADMISSION_LIMITS.validationWait,
    windowLength: DEFAULT_ADMISSION_LIMITS.windowLength,
    completedWork: DEFAULT_ADMISSION_LIMITS.completedWork,
  };
}

type BaseReport = Pick<
  StudyReport,
  "source" | "scenario" | "captured" | "captureTiming" | "automaticReversal"
>;

function emptyReport(base: BaseReport, reason: string | null): StudyReport {
  return {
    ...base,
    owed: false,
    reason,
    goal: null,
    link: null,
    delivery: null,
    admissionWindows: null,
    verdict: null,
    reopening: null,
    review: null,
  };
}

function owedReport(
  base: BaseReport,
  handoff: Handoff,
  goal: Goal,
  nowMs: number,
  options?: StudyOptions,
): StudyReport {
  const first = linkIntervention([], handoff.intervention);
  const replay = linkIntervention(first.records, handoff.intervention);
  const verdict = verdictOf(
    goal,
    handoff.admission,
    handoff.observations ?? [],
    nowMs,
    limitsOf(options),
  );
  return {
    ...base,
    owed: true,
    reason: null,
    goal,
    link: {
      key: first.key,
      created: first.created,
      replayCreated: replay.created,
      records: replay.records.length,
    },
    delivery: handoff.delivery ?? null,
    admissionWindows: handoff.admission ?? null,
    verdict,
    reopening: reopenFindings(
      handoff.findings ?? [],
      handoff.observations ?? [],
      nowMs,
    ),
    review: reviewChange(goal, handoff.review, verdict.status),
  };
}

/** Run the outcome check study over one handoff record at `nowMs`. */
export function studyOf(
  handoff: Handoff,
  nowMs: number,
  options?: StudyOptions,
): StudyReport {
  const captured = checkCapture(handoff);
  const base: BaseReport = {
    source: options?.scenario === undefined ? "handoff" : "demonstration",
    scenario: options?.scenario ?? null,
    captured,
    captureTiming: "unverified",
    automaticReversal: false,
  };
  if (!captured.valid) return emptyReport(base, null);
  if (!captured.owed || handoff.goal === undefined)
    return emptyReport(base, captured.reason);
  return owedReport(base, handoff, handoff.goal, nowMs, options);
}

const USAGE = `usage: bun tools/outcome-check/study.ts (--handoff <file> | --scenario <name>) [options]
  --handoff <file>    a handoff record as JSON
  --scenario <name>   a demonstration on synthetic records: ${SCENARIOS.map((item) => item.name).join(", ")}
  --now <instant>     the moment the study asks whether a verdict is due
                      (default: now for a handoff, the demonstration's own
                      moment for a scenario)
  --json              print the study as JSON`;

const CONFIG = {
  allowPositionals: false,
  options: {
    handoff: { type: "string" },
    scenario: { type: "string" },
    now: { type: "string" },
    json: { type: "boolean" },
  },
} as const;

function usage(message: string): never {
  throw new ExitError(USAGE_EXIT, `${message}\n${USAGE}`);
}

function instant(name: string, text: string | undefined): number | null {
  if (text === undefined) return null;
  const ms = parseMs(text);
  return Number.isFinite(ms)
    ? ms
    : usage(`--${name} is not an instant: ${text}`);
}

function readHandoff(path: string): Handoff {
  const json: unknown = JSON.parse(readFileSync(path, "utf8"));
  return parseHandoff(json);
}

function print(report: StudyReport, json: boolean): void {
  process.stdout.write(
    json ? `${JSON.stringify(report, null, 2)}\n` : renderStudy(report),
  );
}

function main(): number {
  const { values } = strictOptions(CONFIG, USAGE);
  const hasHandoff = values.handoff !== undefined;
  const hasScenario = values.scenario !== undefined;
  if (hasHandoff && hasScenario)
    usage("give either --handoff or --scenario, not both");
  if (!hasHandoff && !hasScenario) usage("give one of --handoff or --scenario");
  const now = instant("now", values.now);
  if (hasScenario) {
    const chosen = scenario(values.scenario ?? "");
    print(
      studyOf(chosen.handoff, now ?? chosen.nowMs, { scenario: chosen.name }),
      values.json === true,
    );
    return 0;
  }
  const report = studyOf(readHandoff(values.handoff ?? ""), now ?? currentMs());
  print(report, values.json === true);
  return report.captured.valid ? 0 : 1;
}

if (import.meta.main) cli(main);
