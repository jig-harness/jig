// The joined gate: the same recorded cases replayed through the contract
// subject and the real storage, four facets compared at each step, every
// seeded fault proved caught, and the archive of failing traces kept fresh.
// A pass means test readiness only.

import { resolve } from "node:path";
import * as storageModule from "../../../packages/hub/src/storage/index.ts";
import { verifyHubContractCases } from "../../design/verify-hub-contract-cases.ts";
import { evidenceProblems } from "../generate-hub-replay.ts";
import { archiveProblems, buildArchive } from "./archive.ts";
import {
  canonicalJson,
  loadReplayCases,
  type ReplayCase,
  ReplayCaseError,
} from "./cases.ts";
import { type Facet, FACETS } from "./compare.ts";
import type { FieldGap, Projection } from "./fields.ts";
import { contractSubject } from "./contract-subject.ts";
import {
  type FaultResult,
  contractFaults,
  modelFaults,
  restoreFaults,
  STORAGE_FAULTS,
  storageFaults,
} from "./faults.ts";
import { MODEL_ONLY } from "./model-only.ts";
import { replayRevocation } from "./revocation.ts";
import { storageSubject } from "./storage-subject.ts";
import type { StorageModule } from "./storage-world.ts";
import {
  comparedSteps,
  type ReplaySubject,
  replayCase,
  type SubjectRun,
} from "./subject.ts";

export const READINESS_NOTICE =
  "test readiness only; effect operations were checked at the storage layer";

const GATE_STAGES = [
  "cases",
  "evidence",
  "contract-cases",
  "contract-replay",
  "storage-replay",
  "host-revocation",
  "faults",
  "archive",
] as const;

const KNOWN_STAGES = new Set<string>(GATE_STAGES);

const CASE_DEPENDENT_STAGES: readonly GateStage[] = [
  "contract-replay",
  "storage-replay",
  "faults",
  "archive",
];

export type GateStage = (typeof GATE_STAGES)[number];

export interface GateOptions {
  root?: string;
  /** Replace the recorded cases (tests). */
  cases?: ReplayCase[];
  storage?: StorageModule;
  /** Build the archive without comparing it with the one on disk. */
  writing?: boolean;
  /** Skip named stages. */
  skip?: readonly GateStage[];
  /** Run only these named stages (tests). When omitted, every stage runs. */
  stages?: readonly GateStage[];
  /** Precomputed replay runs when running the archive stage without replay stages (tests). */
  replayed?: readonly SubjectRun[];
  /** Precomputed fault results when running the archive stage without the faults stage (tests). */
  faults?: readonly FaultResult[];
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
  /** Fields a layer cannot show, left out of the comparison. */
  fieldGaps: ({ subject: string } & FieldGap)[];
  /** Records a layer keeps another way than the model. */
  projections: ({ subject: string } & Projection)[];
  /** Fields of the model's state no layer is compared on. */
  modelOnly: readonly { field: string; reason: string }[];
  /** Runs recorded by the replay stages (excluded from `--json` output). */
  runs: SubjectRun[];
  /** What formal/hub/replay-archive.json should hold. */
  archive: unknown;
  totalMs: number;
  firstFailureMs: number | null;
  ok: boolean;
}

export const rootOf = () => resolve(import.meta.dir, "..", "..", "..");

function describeDifference(run: SubjectRun) {
  return run.steps.flatMap((s) =>
    s.differences.map(
      (d) =>
        `${run.subject} ${d.case} step ${d.step} (${d.event}) ${d.facet}: expected ${canonicalJson(d.expected)} observed ${canonicalJson(d.observed)}`,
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

const aliasLines = (subject: ReplaySubject): GateReport["aliases"] =>
  Object.entries(subject.aliases).flatMap(([operation, entries]) =>
    (entries ?? []).map(({ from, to, when, reason }) => ({
      subject: subject.name,
      operation,
      from,
      to,
      conditional: when !== undefined,
      reason,
    })),
  );

const named =
  (subject: ReplaySubject) =>
  <T>(entry: T) => ({ subject: subject.name, ...entry });

/** A thrown error as a failure: its message, then where its root cause arose. */
function thrown(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  let root = error;
  while (root.cause instanceof Error) root = root.cause;
  return `${error.message}\n${root.stack ?? ""}`.trimEnd();
}

/** Run one stage. A throw is a failure of that stage, so the later stages and
    the report still run. */
async function timed(
  name: string,
  stages: StageResult[],
  run: () => Promise<string[]> | string[],
) {
  const started = performance.now();
  let failures: string[];
  try {
    failures = await run();
  } catch (error) {
    failures = [thrown(error)];
  }
  stages.push({ name, ms: Math.round(performance.now() - started), failures });
}

function assertKnownStages(
  option: "stages" | "skip",
  names: readonly string[] | undefined,
): void {
  if (!names) return;
  for (const name of names) {
    if (!KNOWN_STAGES.has(name))
      throw new ReplayCaseError(`Unknown gate stage in ${option}: ${name}`);
  }
}

function assertArchiveInputs(
  includes: (name: GateStage) => boolean,
  options: GateOptions,
): void {
  if (!includes("archive")) return;
  const missingReplays =
    !includes("contract-replay") || !includes("storage-replay");
  if (missingReplays && (!options.replayed || options.replayed.length === 0))
    throw new ReplayCaseError(
      "Archive stage requires replay stages or precomputed replayed runs",
    );
  if (!includes("faults") && (!options.faults || options.faults.length === 0))
    throw new ReplayCaseError(
      "Archive stage requires the faults stage or precomputed faults",
    );
}

function stageFilter(options: GateOptions): (name: GateStage) => boolean {
  assertKnownStages("stages", options.stages);
  assertKnownStages("skip", options.skip);
  const skip = new Set<string>(options.skip ?? []);
  const selected =
    options.stages === undefined ? undefined : new Set<string>(options.stages);
  const includes = (name: GateStage) =>
    !skip.has(name) && (selected === undefined || selected.has(name));
  if (!GATE_STAGES.some(includes))
    throw new ReplayCaseError("Gate stage selection leaves no stage to run");
  const missingCases = CASE_DEPENDENT_STAGES.filter(includes);
  if (!includes("cases") && missingCases.length > 0)
    throw new ReplayCaseError(
      `Gate stage selection requires cases before ${missingCases.join(", ")}`,
    );
  assertArchiveInputs(includes, options);
  return includes;
}

function initialList<T>(items: readonly T[] | undefined): T[] {
  return items ? [...items] : [];
}

export async function runGate(options: GateOptions = {}): Promise<GateReport> {
  const started = performance.now();
  const root = options.root ?? rootOf();
  const includes = stageFilter(options);
  const stages: StageResult[] = [];
  let all: ReplayCase[] = [];
  const replayed: SubjectRun[] = initialList(options.replayed);
  const coverage: SubjectCoverage[] = [];
  let faults: FaultResult[] = initialList(options.faults);
  const make = contractSubject(root);
  const contract = make([]);
  const storage = storageSubject(options.storage ?? storageModule);
  const stage = (name: GateStage, run: () => Promise<string[]> | string[]) =>
    includes(name) ? timed(name, stages, run) : Promise.resolve();

  await stage("cases", async () => {
    all = options.cases ?? (await loadReplayCases(root));
    return [];
  });
  const cases = all.filter(isSafe);
  await stage("evidence", () => evidenceProblems(root));
  await stage(
    "contract-cases",
    () => verifyHubContractCases({ root }).failures,
  );
  const subjects = [contract, storage];
  const replayStages: readonly [GateStage, ReplaySubject][] = [
    ["contract-replay", contract],
    ["storage-replay", storage],
  ];
  for (const [stageName, subject] of replayStages) {
    await stage(stageName, async () => {
      const runs = await replayAll(subject, cases);
      replayed.push(...runs);
      coverage.push(coverageOf(subject, runs));
      return replayFailures(subject, runs, cases);
    });
  }
  await stage("host-revocation", () => replayRevocation(root));
  await stage("faults", async () => {
    faults = [
      ...modelFaults(all),
      ...(await contractFaults(all, make)),
      ...(await storageFaults(root, all, storage)),
      ...(await restoreFaults(root, all, storage)),
    ];
    return [
      ...Object.keys(STORAGE_FAULTS)
        .filter((fault) => !all.some((c) => c.fault === fault))
        .map((fault) => `the cases hold no control that shows ${fault}`),
      ...faults
        .filter((f) => !f.caught)
        .map(
          (f) =>
            `fault ${f.fault} (${f.layer}) not caught on ${f.case}: ${f.reason}`,
        ),
    ];
  });
  let archive: unknown;
  await stage("archive", () => {
    archive = buildArchive(all, faults, replayed);
    return options.writing ? [] : archiveProblems(root, archive);
  });
  const failing = stages.filter((s) => s.failures.length > 0);
  return {
    stages,
    coverage,
    faults,
    aliases: subjects.flatMap(aliasLines),
    fieldGaps: subjects.flatMap((s) => s.fieldGaps.map(named(s))),
    projections: subjects.flatMap((s) => s.projections.map(named(s))),
    modelOnly: MODEL_ONLY,
    runs: replayed,
    archive,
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
