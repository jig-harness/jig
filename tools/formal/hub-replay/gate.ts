// The joined gate: the same recorded cases replayed through the contract
// subject and the real storage, four facets compared at each step, every
// seeded fault proved caught, and the archive of failing traces kept fresh.
// A pass means test readiness only: no Hub request handler exists yet.

import { resolve } from "node:path";
import * as storageModule from "../../../packages/hub/src/storage/index.ts";
import { verifyHubContractCases } from "../../design/verify-hub-contract-cases.ts";
import { evidenceProblems } from "../generate-hub-replay.ts";
import { ARCHIVE_PATH, archiveProblems, buildArchive } from "./archive.ts";
import { type ReplayCase, loadReplayCases } from "./cases.ts";
import { type Facet, FACETS } from "./compare.ts";
import { contractSubject, CONTRACT_ALIASES } from "./contract-subject.ts";
import {
  type FaultResult,
  contractFaults,
  modelFaults,
  storageFaults,
} from "./faults.ts";
import { STORAGE_ALIASES, storageSubject } from "./storage-subject.ts";
import type { StorageModule } from "./storage-world.ts";
import {
  comparedSteps,
  type ReplaySubject,
  replayCase,
  type SubjectRun,
} from "./subject.ts";

export const READINESS_NOTICE =
  "test readiness only; no Hub handler was exercised";

export interface GateOptions {
  root?: string;
  /** Replace the recorded cases (tests). */
  cases?: ReplayCase[];
  storage?: StorageModule;
  /** Skip a stage by name (tests). */
  skip?: readonly string[];
}

export interface StageResult {
  name: string;
  ms: number;
  failures: string[];
}

export interface OwedLine {
  issue: number;
  operations: string[];
  cases: number;
}

export interface SubjectCoverage {
  subject: string;
  full: number;
  partial: number;
  boundary: number;
  /** Steps replayed in which at least one facet was compared. */
  stepsCompared: number;
  stepsReplayed: number;
  stepsTotal: number;
  owed: OwedLine[];
  unobserved: Record<Facet, number>;
  boundaries: string[];
  slowestCase: { case: string; ms: number } | null;
}

export interface GateReport {
  stages: StageResult[];
  coverage: SubjectCoverage[];
  faults: FaultResult[];
  aliases: {
    subject: string;
    operation: string;
    from: string;
    to: string;
    /** Holds only in the model state the reason names. */
    conditional: boolean;
    reason: string;
  }[];
  totalMs: number;
  firstFailureMs: number | null;
  ok: boolean;
}

export const rootOf = () => resolve(import.meta.dir, "..", "..", "..");

function describeDifference(run: SubjectRun) {
  return run.steps.flatMap((s) =>
    s.differences.map(
      (d) =>
        `${run.subject} ${d.case} step ${d.step} (${d.event}) ${d.facet}: expected ${JSON.stringify(d.expected)} observed ${JSON.stringify(d.observed)}`,
    ),
  );
}

async function replayAll(subject: ReplaySubject, cases: readonly ReplayCase[]) {
  const runs: (SubjectRun & { ms: number })[] = [];
  for (const c of cases) {
    const started = performance.now();
    const run = await replayCase(subject, c);
    runs.push({ ...run, ms: performance.now() - started });
  }
  return runs;
}

const isSafe = (c: ReplayCase) => c.fault === "none";

function coverageOf(
  subject: ReplaySubject,
  runs: (SubjectRun & { ms: number })[],
): SubjectCoverage {
  const owed = new Map<number, { ops: Set<string>; cases: number }>();
  const unobserved = Object.fromEntries(FACETS.map((f) => [f, 0])) as Record<
    Facet,
    number
  >;
  for (const run of runs) {
    for (const step of run.steps)
      for (const f of step.unobserved) unobserved[f] += 1;
    if (run.stopsAt) {
      const line = owed.get(run.stopsAt.issue) ?? {
        ops: new Set<string>(),
        cases: 0,
      };
      line.ops.add(run.stopsAt.operation);
      line.cases += 1;
      owed.set(run.stopsAt.issue, line);
    }
  }
  const slowest = [...runs].sort((a, b) => b.ms - a.ms)[0];
  return {
    subject: subject.name,
    full: runs.filter((r) => r.status === "full").length,
    partial: runs.filter((r) => r.status === "partial").length,
    boundary: runs.filter((r) => r.status === "boundary").length,
    stepsCompared: runs.reduce((n, r) => n + comparedSteps(r), 0),
    stepsReplayed: runs.reduce((n, r) => n + r.replayed, 0),
    stepsTotal: runs.reduce((n, r) => n + r.total, 0),
    owed: [...owed.entries()]
      .sort(([a], [b]) => a - b)
      .map(([issue, v]) => ({
        issue,
        operations: [...v.ops].sort(),
        cases: v.cases,
      })),
    unobserved,
    boundaries: runs
      .filter((r) => r.boundary)
      .map((r) => `${r.case}: ${r.boundary?.name}`),
    slowestCase: slowest
      ? { case: slowest.case, ms: Math.round(slowest.ms) }
      : null,
  };
}

/** Every answered operation must be exercised by at least one replayed step. */
export function unexercised(
  subject: ReplaySubject,
  runs: readonly SubjectRun[],
): string[] {
  const seen = new Set(runs.flatMap((r) => r.steps.map((s) => s.op)));
  return Object.entries(subject.operations)
    .filter(([op, rule]) => rule.mode === "answered" && !seen.has(op as never))
    .map(
      ([op]) =>
        `${subject.name}: the answered operation ${op} is exercised by no replayed step`,
    );
}

function replayFailures(
  subject: ReplaySubject,
  runs: (SubjectRun & { ms: number })[],
  cases: readonly ReplayCase[],
) {
  const failures = runs.flatMap((r) => [
    ...r.problems,
    ...describeDifference(r),
  ]);
  if (cases.length === 0) failures.push(`${subject.name}: no cases to replay`);
  if (failures.length === 0) failures.push(...unexercised(subject, runs));
  return failures;
}

function aliasLines(): GateReport["aliases"] {
  const tables = { storage: STORAGE_ALIASES, contract: CONTRACT_ALIASES };
  return Object.entries(tables).flatMap(([subject, table]) =>
    Object.entries(table).flatMap(([operation, entries]) =>
      (entries ?? []).map(({ from, to, when, reason }) => ({
        subject,
        operation,
        from,
        to,
        conditional: when !== undefined,
        reason,
      })),
    ),
  );
}

async function timed(
  name: string,
  stages: StageResult[],
  run: () => Promise<string[]> | string[],
) {
  const started = performance.now();
  const failures = await run();
  stages.push({ name, ms: Math.round(performance.now() - started), failures });
}

export async function runGate(options: GateOptions = {}): Promise<GateReport> {
  const started = performance.now();
  const root = options.root ?? rootOf();
  const skip = new Set(options.skip ?? []);
  const stages: StageResult[] = [];
  const all = options.cases ?? (await loadReplayCases(root));
  const cases = all.filter(isSafe);
  const coverage: SubjectCoverage[] = [];
  let faults: FaultResult[] = [];
  const make = contractSubject(root);
  const contract = make([]);
  const storage = storageSubject(options.storage ?? storageModule);
  const stage = (name: string, run: () => Promise<string[]> | string[]) =>
    skip.has(name) ? Promise.resolve() : timed(name, stages, run);

  await stage("evidence", () => evidenceProblems(root));
  await stage(
    "contract-cases",
    () => verifyHubContractCases({ root }).failures,
  );
  for (const subject of [contract, storage]) {
    await stage(`${subject.name}-replay`, async () => {
      const runs = await replayAll(subject, cases);
      coverage.push(coverageOf(subject, runs));
      return replayFailures(subject, runs, cases);
    });
  }
  await stage("faults", async () => {
    faults = [
      ...modelFaults(all),
      ...(await contractFaults(all, make)),
      ...(await storageFaults(root, all, storage)),
    ];
    return faults
      .filter((f) => !f.caught)
      .map(
        (f) =>
          `fault ${f.fault} (${f.layer}) not caught on ${f.case}: ${f.reason}`,
      );
  });
  await stage("archive", async () =>
    archiveProblems(root, buildArchive(all, faults)),
  );
  const failing = stages.filter((s) => s.failures.length > 0);
  return {
    stages,
    coverage,
    faults,
    aliases: aliasLines(),
    totalMs: Math.round(performance.now() - started),
    firstFailureMs: failing.length > 0 ? firstFailureAt(stages) : null,
    ok: failing.length === 0,
  };
}

function firstFailureAt(stages: StageResult[]): number {
  let elapsed = 0;
  for (const s of stages) {
    elapsed += s.ms;
    if (s.failures.length > 0) return elapsed;
  }
  return elapsed;
}

export { ARCHIVE_PATH };
