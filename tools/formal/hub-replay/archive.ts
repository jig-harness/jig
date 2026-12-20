// The archive of the replay: how far each layer replays each case and where it
// stops, so coverage that shrinks shows as a change; and for each seeded fault
// and layer, the case, the trace up to and including the first difference, the
// passing replay of the same case and the command that reproduces it. Everything is normalized to
// model numbering and carries no timing, random identifier, path or signature,
// so the file is deterministic and a stale copy can be detected by recomputing
// it.

import { join } from "node:path";
import { casesDigest, type ReplayCase, safeCaseFor } from "./cases.ts";
import { expectedOf, type Facets, type Observed } from "./compare.ts";
import type { FaultResult } from "./faults.ts";
import type { SubjectRun } from "./subject.ts";

export const ARCHIVE_PATH = "formal/hub/replay-archive.json";

interface FailingStep {
  step: number;
  op: string;
  /** Every facet at the first difference; the decision alone before it. */
  expected: Partial<Facets>;
  observed: Observed;
}

interface Entry {
  fault: string;
  layer: string;
  case: string;
  reproduce: string;
  mutation?: { file: string; find: string; replace: string }[];
  failing: FailingStep[];
  passing: { step: number; op: string; decision: unknown }[];
}

/** How far one layer replays one case, and what stops it. */
interface CaseCoverage {
  status: SubjectRun["status"];
  replayed: number;
  total: number;
  stopsAt?: { step: number; operation: string; issue: number };
  boundary?: { step: number; name: string };
}

function coverageOf(run: SubjectRun): CaseCoverage {
  const { status, replayed, total, stopsAt, boundary } = run;
  return {
    status,
    replayed,
    total,
    ...(stopsAt
      ? {
          stopsAt: {
            step: stopsAt.step,
            operation: stopsAt.operation,
            issue: stopsAt.issue,
          },
        }
      : {}),
    ...(boundary ? { boundary: { ...boundary } } : {}),
  };
}

/** Every case by name, with each layer's coverage of it. */
function coverageByCase(runs: readonly SubjectRun[]) {
  const out: Record<string, Record<string, CaseCoverage>> = {};
  for (const run of runs)
    out[run.case] = { ...out[run.case], [run.subject]: coverageOf(run) };
  return out;
}

function trimTrace(run: SubjectRun, upTo: number): FailingStep[] {
  return run.steps
    .filter((s) => s.index <= upTo)
    .map((s) =>
      s.index === upTo
        ? {
            step: s.index,
            op: s.op,
            expected: s.expected,
            observed: s.observed,
          }
        : {
            step: s.index,
            op: s.op,
            expected: pick(s.expected),
            observed: pick(s.observed),
          },
    );
}

const pick = (facets: Observed) =>
  facets.decision === undefined ? {} : { decision: facets.decision };

function passing(run: SubjectRun) {
  return run.steps.map((s) => ({
    step: s.index,
    op: s.op,
    decision: s.observed.decision,
  }));
}

function modelEntry(result: FaultResult, cases: readonly ReplayCase[]): Entry {
  const control = cases.find((c) => c.fault === result.fault) as ReplayCase;
  const safe = safeCaseFor(control, cases);
  const at = result.expected.step;
  const failing = control.steps.slice(0, at + 1).map((seen, index) => {
    const wanted = expectedOf(
      safe.steps[index] as ReplayCase["steps"][number],
      index === 0
        ? safe.initial
        : (safe.steps[index - 1] as ReplayCase["steps"][number]).state,
    );
    const got = expectedOf(
      seen,
      index === 0
        ? control.initial
        : (control.steps[index - 1] as ReplayCase["steps"][number]).state,
    );
    return index === at
      ? { step: index, op: seen.event.op, expected: wanted, observed: got }
      : {
          step: index,
          op: seen.event.op,
          expected: pick(wanted),
          observed: pick(got),
        };
  });
  return {
    fault: result.fault,
    layer: "model",
    case: control.name,
    reproduce: `bun tools/formal/check-hub-replay.ts --case ${control.name} --subject model`,
    failing,
    passing: safe.steps.map((s, step) => ({
      step,
      op: s.event.op,
      decision: expectedOf(
        s,
        step === 0 ? safe.initial : (safe.steps[step - 1] as typeof s).state,
      ).decision,
    })),
  };
}

function runEntry(result: FaultResult): Entry {
  const run = result.run as SubjectRun;
  const clean = result.clean as SubjectRun;
  const subject = result.layer;
  return {
    fault: result.fault,
    layer: result.layer,
    case: result.case,
    reproduce: `bun tools/formal/check-hub-replay.ts --case ${result.case} --subject ${subject} --fault ${result.fault}`,
    ...(result.mutation
      ? { mutation: result.mutation.map((m) => ({ ...m })) }
      : {}),
    failing: trimTrace(run, result.expected.step),
    passing: passing(clean),
  };
}

/** The archive the current tree and results produce. */
export function buildArchive(
  cases: readonly ReplayCase[],
  faults: readonly FaultResult[],
  runs: readonly SubjectRun[],
) {
  const order = ["model", "contract", "storage"];
  const entries = [...faults]
    .filter((f) => f.caught)
    .sort(
      (a, b) =>
        a.fault.localeCompare(b.fault) ||
        order.indexOf(a.layer) - order.indexOf(b.layer),
    )
    .map((f) => (f.layer === "model" ? modelEntry(f, cases) : runEntry(f)));
  return {
    $comment:
      "How far the contract stand-in and the real storage replay each case, and the failing trace of each seeded fault beside the passing replay of the same case. Regenerate with `bun tools/formal/check-hub-replay.ts --write`. A pass covers the stand-in and the storage, not the request handlers of the Hub.",
    casesSha256: casesDigest(cases),
    coverage: coverageByCase(runs),
    faults: entries,
  };
}

export const archiveText = (archive: unknown) =>
  `${JSON.stringify(archive, null, 2)}\n`;

export function archiveFile(root: string) {
  return Bun.file(join(root, ARCHIVE_PATH));
}

/** What is wrong with the archive on disk against the recomputed one. */
export async function archiveProblems(
  root: string,
  fresh: unknown,
): Promise<string[]> {
  const file = archiveFile(root);
  if (!(await file.exists()))
    return [
      `${ARCHIVE_PATH} is missing; run bun tools/formal/check-hub-replay.ts --write`,
    ];
  const current = await file.text();
  return current === archiveText(fresh)
    ? []
    : [
        `${ARCHIVE_PATH} is stale; run bun tools/formal/check-hub-replay.ts --write`,
      ];
}
