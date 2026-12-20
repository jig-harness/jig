// The joined gate's report as text: coverage per layer, the aliases,
// projections and fields left out of the comparison, each fault and where
// it was caught, the time of each stage, then every failure.

import { canonicalJson } from "./cases.ts";
import type { FaultResult } from "./faults.ts";
import {
  type GateReport,
  READINESS_NOTICE,
  type StageResult,
  type SubjectCoverage,
} from "./gate.ts";
import type { StepRecord, SubjectRun } from "./subject.ts";

function coverageLines(c: SubjectCoverage): string[] {
  const unobserved = Object.entries(c.unobserved).map(([f, n]) => `${f} ${n}`);
  const slowest = c.slowestCase;
  return [
    `${c.subject}: ${c.full} full, ${c.partial} partial, ${c.boundary} boundary; ${c.stepsReplayed}/${c.stepsTotal} steps replayed, ${c.stepsCompared} compared with the model`,
    ...c.owed.map(
      (o) =>
        `  owed by #${o.issue}: ${o.operations.join(", ")} (${o.cases} cases stop there)`,
    ),
    ...c.boundaries.map((b) => `  boundary ${b}`),
    `  not observed (steps): ${unobserved.join(", ")}`,
    ...(slowest ? [`  slowest case: ${slowest.case} ${slowest.ms} ms`] : []),
  ];
}

function faultLine(f: FaultResult): string {
  if (!f.caught)
    return `fault ${f.fault} NOT caught by ${f.layer}: ${f.reason}`;
  const at = f.difference ?? {
    step: f.expected.step,
    facet: f.expected.facets.join("/"),
  };
  return `fault ${f.fault} caught by ${f.layer}: ${f.case} step ${at.step} ${at.facet}`;
}

/** The differences in wording and shape the comparison allows, one a line. */
function allowanceLines(report: GateReport): string[] {
  return [
    ...report.aliases.map(
      (a) =>
        `alias ${a.subject} ${a.operation}: ${a.from} reads as ${a.to}${a.conditional ? " in the state the reason names" : ""}: ${a.reason}`,
    ),
    ...report.projections.map(
      (p) =>
        `projection ${p.subject} ${p.facets.join(", ")} ${p.field}: ${p.reason}`,
    ),
    ...report.fieldGaps.map(
      (g) => `not compared ${g.subject} ${g.facet} ${g.field}: ${g.reason}`,
    ),
    ...report.modelOnly.map(
      (m) => `not compared in any layer ${m.field}: ${m.reason}`,
    ),
  ];
}

const stageLine = ({ name, ms, failures }: StageResult) =>
  `stage ${name}: ${ms} ms${failures.length > 0 ? ` FAILED (${failures.length})` : ""}`;

export function formatReport(report: GateReport): string {
  const first = report.firstFailureMs;
  return [
    ...report.coverage.flatMap(coverageLines),
    ...allowanceLines(report),
    ...report.faults.map(faultLine),
    ...report.stages.map(stageLine),
    `total ${report.totalMs} ms${first === null ? "" : `, first failure after ${first} ms`}`,
    ...report.stages.flatMap((s) =>
      s.failures.map((f) => `FAIL [${s.name}] ${f}`),
    ),
    report.ok ? `OK: ${READINESS_NOTICE}` : "FAILED",
  ].join("\n");
}

function stepLines(s: StepRecord): string[] {
  const gaps =
    s.unobserved.length > 0
      ? ` (not observed: ${s.unobserved.join(", ")})`
      : "";
  return [
    `  step ${s.index} ${s.op}: ${JSON.stringify(s.observed.decision)}${gaps}`,
    ...s.differences.map(
      (d) =>
        `    DIFF ${d.facet}: expected ${canonicalJson(d.expected)} observed ${canonicalJson(d.observed)}`,
    ),
  ];
}

/** One case's replay through one layer, step by step. */
export function formatRun(run: SubjectRun): string {
  const stop = run.stopsAt
    ? `, stops at ${run.stopsAt.operation} (owed by #${run.stopsAt.issue}: ${run.stopsAt.reason})`
    : "";
  return [
    `${run.subject} ${run.case}: ${run.status}, ${run.replayed}/${run.total} steps${stop}`,
    ...run.steps.flatMap(stepLines),
    ...run.problems.map((p) => `  PROBLEM ${p}`),
  ].join("\n");
}
