// Scope: failure records written by full test and package runs when
// JIG_SELECTION_AUDIT_RESULTS is set, and read back by the selection audit.
// Writing runs only when a test or package check actually failed, so passing
// runs pay zero overhead and produce no artifacts.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { isRecord } from "../../lib/record.ts";
import { swallow } from "../../plugin/shared/errors.ts";
import { parseJunitReport } from "../../plugin/shared/junit-report.ts";
import {
  AUDIT_PRODUCER_ENV,
  AUDIT_RESULTS_ENV,
  extractPackageFailures,
  type PackageTaskFailure,
  recordPackageFailures,
} from "../../tools/packages/audit-record.ts";
import { keyId } from "../../tools/packages/select.ts";
import type { GhTransport } from "../../modules/M10-environments-deploy/reference/external-preconditions/deadline.ts";
import { outcomes, type Summary } from "../nightly/classify.ts";
import {
  parseRunJobList,
  readResults as readNightlyResults,
} from "../nightly/results.ts";

export {
  AUDIT_PRODUCER_ENV,
  AUDIT_RESULTS_ENV,
  extractPackageFailures,
  type PackageTaskFailure,
  recordPackageFailures,
};

/** Explicit override listing failed producer (job) names, for local runs. */
export const FAILED_JOBS_ENV = "JIG_SELECTION_AUDIT_FAILED_JOBS";

/** The workflow's failure-record download outcome (`actions/download-artifact`). */
export const DOWNLOAD_ENV = "JIG_SELECTION_AUDIT_DOWNLOAD";

/** One failing test observed in a full run. */
export interface TestFailure {
  file: string;
  name: string;
  job?: string;
}

/** JSON payload written by a failing test or package invocation. */
export interface SelectionAuditRecord {
  kind: "test-failures" | "package-failures";
  job?: string;
  /** The workflow step that wrote the record (`GITHUB_ACTION`), when known. */
  step?: string;
  tests?: TestFailure[];
  packages?: PackageTaskFailure[];
  /**
   * Failures the producer saw but could not name as a test or package task
   * (a test file that failed to load, a package finding it could not parse):
   * evidence the full run failed beyond the entries listed.
   */
  gaps?: string[];
}

/** Collected failures across all full-run artifacts. */
export interface AuditFailures {
  tests: TestFailure[];
  packages: PackageTaskFailure[];
  unreadable: string[];
  /** Job names that supplied at least one readable failure record. */
  producers: string[];
  /**
   * For each producer whose records name their step, how many distinct steps
   * of that job wrote one; a producer without step-named records is absent.
   */
  producerSteps?: Record<string, number>;
  /** Failures the producers recorded without being able to name them; each keeps the evidence incomplete. */
  recordedGaps: string[];
}

type Env = Record<string, string | undefined>;

/** Code-point ordering so sorted listings never depend on the host locale. */
const compareText = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0;

/** Strip the audit-results directory and failed-job names so nested test subprocesses never write into CI's folder or read CI's jobs. */
export function withoutSelectionAuditEnv<T extends Env>(env: T): T {
  const clean = { ...env };
  delete clean[AUDIT_RESULTS_ENV];
  delete clean[FAILED_JOBS_ENV];
  delete clean[DOWNLOAD_ENV];
  delete clean[AUDIT_PRODUCER_ENV];
  return clean;
}

/** Normalize a repository-relative test path (forward slashes, no leading `./`). */
export function normalizePath(path: string): string {
  return path.replaceAll("\\", "/").replace(/^\.\//, "");
}

function writeRecord(
  dir: string,
  prefix: string,
  record: SelectionAuditRecord,
): void {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${prefix}-${crypto.randomUUID()}.json`);
  writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
}

/**
 * What bun's closing summary counts beyond the failing cases the JUnit report
 * lists: errors outside any test, and failures the report left out, both of
 * which a test file that failed to load produces. A caller that captured the
 * output passes the summary, or null when none was found, which cannot be shown
 * complete either; one that did not capture it passes nothing.
 */
function testRunGaps(
  listed: number,
  summary: Summary | null | undefined,
): string[] {
  if (summary === undefined) return [];
  if (summary === null)
    return ["bun's closing summary is missing from its output"];
  const gaps: string[] = [];
  if (summary.error > 0)
    gaps.push(
      `bun reported ${summary.error} error(s) outside any test, such as a test file that failed to load`,
    );
  if (summary.fail > listed)
    gaps.push(
      `bun counted ${summary.fail} failure(s) but the report lists ${listed}`,
    );
  return gaps;
}

/** The distinct failing tests of a parsed JUnit report, each attributed to `job`. */
function failedTests(
  report: ReturnType<typeof parseJunitReport>,
  job: string | undefined,
): TestFailure[] {
  const seen = new Set<string>();
  const tests: TestFailure[] = [];
  for (const outcome of outcomes(report)) {
    if (outcome.result !== "failed") continue;
    const file = normalizePath(outcome.file);
    const key = `${file}\0${outcome.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    tests.push({ file, name: outcome.name, ...(job ? { job } : {}) });
  }
  return tests;
}

/**
 * Extract failing tests from a JUnit XML report and write them for the
 * selection audit. No-op when `JIG_SELECTION_AUDIT_RESULTS` is unset or empty.
 * Best-effort: never changes the caller's exit status.
 */
export function recordTestFailures(
  junitPath: string,
  env: Env = process.env,
  summary?: Summary | null,
): void {
  const dir = env[AUDIT_RESULTS_ENV]?.trim();
  if (!dir) return;
  try {
    const report = parseJunitReport(readFileSync(junitPath, "utf8"));
    const job =
      env[AUDIT_PRODUCER_ENV] ||
      env.JIG_NIGHTLY_JOB ||
      env.GITHUB_JOB ||
      undefined;
    const tests = failedTests(report, job);
    const gaps = testRunGaps(tests.length, summary);
    if (!tests.length && !gaps.length) return;
    const step = env.GITHUB_ACTION || undefined;
    writeRecord(dir, "test-failures", {
      kind: "test-failures",
      ...(job ? { job } : {}),
      ...(step ? { step } : {}),
      tests,
      ...(gaps.length ? { gaps } : {}),
    });
  } catch (error) {
    swallow(error, "selection-audit: could not record test failures");
  }
}

const isTestFailure = (value: unknown): value is TestFailure =>
  isRecord(value) &&
  typeof value.file === "string" &&
  typeof value.name === "string" &&
  (value.job === undefined || typeof value.job === "string");

const isPackageFailure = (value: unknown): value is PackageTaskFailure =>
  isRecord(value) &&
  typeof value.package === "string" &&
  typeof value.task === "string" &&
  typeof value.rule === "string" &&
  typeof value.problem === "string";

const isTextList = (value: unknown): boolean =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

function isAuditRecord(value: unknown): value is SelectionAuditRecord {
  if (!isRecord(value)) return false;
  if (value.step !== undefined && typeof value.step !== "string") return false;
  if (value.gaps !== undefined && !isTextList(value.gaps)) return false;
  if (value.kind === "test-failures")
    return Array.isArray(value.tests) && value.tests.every(isTestFailure);
  if (value.kind === "package-failures")
    return (
      Array.isArray(value.packages) && value.packages.every(isPackageFailure)
    );
  return false;
}

/** Producer jobs seen in readable records, and the steps of each that wrote one. */
interface Producers {
  jobs: Set<string>;
  steps: Map<string, Set<string>>;
}

function addProducer(
  producers: Producers,
  job: string | undefined,
  step?: string,
): void {
  if (!job) return;
  producers.jobs.add(job);
  if (!step) return;
  const steps = producers.steps.get(job) ?? new Set<string>();
  steps.add(step);
  producers.steps.set(job, steps);
}

function mergeTests(
  parsed: SelectionAuditRecord,
  testsByKey: Map<string, TestFailure>,
  producers: Producers,
): void {
  for (const test of parsed.tests ?? []) {
    const file = normalizePath(test.file);
    const key = `${file}\0${test.name}`;
    const job = test.job ?? parsed.job;
    addProducer(producers, job, parsed.step);
    if (testsByKey.has(key)) continue;
    testsByKey.set(key, { file, name: test.name, ...(job ? { job } : {}) });
  }
}

function mergePackages(
  parsed: SelectionAuditRecord,
  pkgsByKey: Map<string, PackageTaskFailure>,
): void {
  for (const pkg of parsed.packages ?? []) {
    const key = keyId(pkg);
    if (!pkgsByKey.has(key)) pkgsByKey.set(key, pkg);
  }
}

/** A record's unnameable failures, credited to the job that wrote them. */
function mergeGaps(
  parsed: SelectionAuditRecord,
  producers: Producers,
  recordedGaps: Set<string>,
): void {
  if (!parsed.gaps?.length) return;
  addProducer(producers, parsed.job, parsed.step);
  for (const gap of parsed.gaps)
    recordedGaps.add(parsed.job ? `${parsed.job}: ${gap}` : gap);
}

function mergeAuditRecord(
  parsed: SelectionAuditRecord,
  testsByKey: Map<string, TestFailure>,
  pkgsByKey: Map<string, PackageTaskFailure>,
  producers: Producers,
  recordedGaps: Set<string>,
): void {
  mergeGaps(parsed, producers, recordedGaps);
  // A record's kind decides which list it carries: a test record's stray
  // `packages` (or the reverse) would credit the envelope job as a producer
  // beside the job each test names.
  if (parsed.kind === "test-failures") {
    if ((parsed.tests?.length ?? 0) > 0)
      mergeTests(parsed, testsByKey, producers);
    return;
  }
  if ((parsed.packages?.length ?? 0) === 0) return;
  addProducer(producers, parsed.job, parsed.step);
  mergePackages(parsed, pkgsByKey);
}

function readAuditDir(
  dir: string,
  testsByKey: Map<string, TestFailure>,
  pkgsByKey: Map<string, PackageTaskFailure>,
  unreadable: string[],
  producers: Producers,
  recordedGaps: Set<string>,
): void {
  if (!existsSync(dir)) return;
  const files = readdirSync(dir)
    .filter((file) => file.endsWith(".json"))
    .sort(compareText);
  for (const name of files) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(dir, name), "utf8"));
      if (isAuditRecord(parsed))
        mergeAuditRecord(
          parsed,
          testsByKey,
          pkgsByKey,
          producers,
          recordedGaps,
        );
      else unreadable.push(name);
    } catch {
      unreadable.push(name);
    }
  }
}

/**
 * Read deduplicated test and package failures from a selection-audit directory
 * and/or a nightly-results directory (taking only unrecorded `newFailures`
 * from nightly results, plus any `selection-audit/` subdirectory inside it).
 */
function readNightlyFailures(
  dir: string,
  testsByKey: Map<string, TestFailure>,
  pkgsByKey: Map<string, PackageTaskFailure>,
  unreadable: string[],
  producers: Producers,
  recordedGaps: Set<string>,
): void {
  const nightly = readNightlyResults(dir);
  unreadable.push(...nightly.unreadable);
  for (const result of nightly.results) {
    if (result.newFailures.length > 0) addProducer(producers, result.job);
    for (const failure of result.newFailures) {
      const file = normalizePath(failure.file);
      const key = `${file}\0${failure.name}`;
      if (!testsByKey.has(key))
        testsByKey.set(key, { file, name: failure.name, job: result.job });
    }
  }
  const nested = join(dir, "selection-audit");
  if (existsSync(nested))
    readAuditDir(
      nested,
      testsByKey,
      pkgsByKey,
      unreadable,
      producers,
      recordedGaps,
    );
}

export function readAuditFailures(dirs: {
  auditDir?: string;
  nightlyDir?: string;
}): AuditFailures {
  const testsByKey = new Map<string, TestFailure>();
  const pkgsByKey = new Map<string, PackageTaskFailure>();
  const unreadable: string[] = [];
  const producers: Producers = { jobs: new Set(), steps: new Map() };
  const recordedGaps = new Set<string>();

  if (dirs.auditDir)
    readAuditDir(
      dirs.auditDir,
      testsByKey,
      pkgsByKey,
      unreadable,
      producers,
      recordedGaps,
    );
  if (dirs.nightlyDir && existsSync(dirs.nightlyDir))
    readNightlyFailures(
      dirs.nightlyDir,
      testsByKey,
      pkgsByKey,
      unreadable,
      producers,
      recordedGaps,
    );

  return {
    tests: [...testsByKey.values()].sort(
      (a, b) => compareText(a.file, b.file) || compareText(a.name, b.name),
    ),
    packages: [...pkgsByKey.values()].sort((a, b) =>
      compareText(keyId(a), keyId(b)),
    ),
    unreadable,
    producers: [...producers.jobs].sort(compareText),
    producerSteps: Object.fromEntries(
      [...producers.steps].map(([job, steps]) => [job, steps.size]),
    ),
    recordedGaps: [...recordedGaps].sort(compareText),
  };
}

/** A run's failed jobs (matrix legs included) as its job listing gives them. */
export interface FailedProducers {
  names: string[];
  /** False when the run's failed jobs could not be determined; `names` is then empty. */
  complete: boolean;
  reason?: string;
  /**
   * For each failed producer whose steps the listing gave, how many of its
   * steps ended unsuccessfully: each must have left its own failure record.
   */
  failedSteps?: Record<string, number>;
}

const PASSING_CONCLUSIONS = new Set(["success", "skipped", "neutral"]);

/** The step a gates.yml producer job runs to upload its failure records. */
export const MAIN_PRODUCER_STEP = "Upload selection-audit failure records";

/** The step a nightly.yml producer job runs to keep its test results. */
export const NIGHTLY_PRODUCER_STEP =
  "Keep this job's test results for the report";

function isProducerJob(
  job: Record<string, unknown>,
  producerStep: string,
): boolean {
  if (!Array.isArray(job.steps)) return true;
  // A failed job with no steps never started (the runner was lost), so its
  // tests never ran: it is a producer that left no record, not an aggregate job.
  if (job.steps.length === 0) return true;
  return job.steps.some((step) => isRecord(step) && step.name === producerStep);
}

/** How many of a listed job's steps ended unsuccessfully, when it lists them. */
function unsuccessfulSteps(job: Record<string, unknown>): number | undefined {
  if (!Array.isArray(job.steps)) return undefined;
  return job.steps.filter(
    (step) =>
      isRecord(step) &&
      typeof step.conclusion === "string" &&
      !PASSING_CONCLUSIONS.has(step.conclusion),
  ).length;
}

/**
 * Read the failed producer jobs of a workflow run from its job listing. Every
 * failed matrix leg is its own producer named by its job name, so a lost
 * artifact from one leg cannot be counted as verified by another leg's records.
 * Only jobs that run the workflow's failure-record step are producers; an
 * aggregate required job or reporting job fails without ever writing records.
 */
export function failedProducersFromRun(
  repo: string,
  runId: string,
  attempt: string | undefined,
  api: GhTransport,
  deadlineMs = 30_000,
  producerStep?: string,
): FailedProducers {
  const path = attempt
    ? `repos/${repo}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`
    : `repos/${repo}/actions/runs/${runId}/jobs?per_page=100`;
  const res = api([path], deadlineMs);
  if (!res.ok)
    return {
      names: [],
      complete: false,
      reason: `the run's jobs could not be listed: ${res.stderr.trim() || "no detail"}`,
    };
  const listed = parseRunJobList(res.stdout);
  if (!listed.ok) return { names: [], complete: false, reason: listed.reason };
  const names = new Set<string>();
  const failedSteps: Record<string, number> = {};
  for (const job of listed.jobs) {
    if (
      job.status === "completed" &&
      typeof job.conclusion === "string" &&
      !PASSING_CONCLUSIONS.has(job.conclusion) &&
      (producerStep === undefined || isProducerJob(job, producerStep))
    ) {
      const name = job.name as string;
      names.add(name);
      const steps = unsuccessfulSteps(job);
      if (steps !== undefined) failedSteps[name] = steps;
    }
  }
  return {
    names: [...names].sort(compareText),
    complete: true,
    ...(Object.keys(failedSteps).length ? { failedSteps } : {}),
  };
}

/**
 * Why a run's failure records do not cover its failed producers: a failed job
 * with no readable record, or one that ran more than one recording step (the
 * checks leg runs the gate set and the website's tests) whose failed steps
 * outnumber the steps that left a record, or a failure a producer recorded
 * without being able to name it. Empty when the evidence is complete.
 */
export function producerEvidenceGaps(
  failures: AuditFailures,
  failed: FailedProducers,
  context = "",
): string[] {
  const gaps = failures.recordedGaps.map(
    (gap) => `${context}failure the records could not name: ${gap}`,
  );
  if (!failed.complete)
    return [
      ...gaps,
      `${context}failed jobs could not be determined: ${failed.reason ?? "unavailable"}`,
    ];
  for (const name of failed.names) {
    if (!failures.producers.includes(name)) {
      gaps.push(`failed job ${name} produced no failure records`);
      continue;
    }
    const recorded = failures.producerSteps?.[name];
    const failedSteps = failed.failedSteps?.[name];
    if (
      recorded !== undefined &&
      failedSteps !== undefined &&
      failedSteps > recorded
    )
      gaps.push(
        `failed job ${name} had ${failedSteps} failed step(s) but failure records from ${recorded}`,
      );
  }
  return gaps;
}
