// Scope: failure records written by full test and package runs when
// JIG_SELECTION_AUDIT_RESULTS is set, and read back by the selection audit.
// Writing runs only when a test or package check actually failed, so passing
// runs pay zero overhead and produce no artifacts.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../../lib/record.ts";
import { load as loadYaml } from "../../lib/vendor/js-yaml.mjs";
import { swallow } from "../../plugin/shared/errors.ts";
import { inlineCode } from "../../lib/inline-code.ts";
import {
  AUDIT_PRODUCER_ENV,
  AUDIT_RESULTS_ENV,
  extractPackageFailures,
  type PackageTaskFailure,
  recordPackageFailures,
} from "../../tools/packages/audit-record.ts";
import { keyId } from "../../tools/packages/select.ts";
import type { GhTransport } from "../../modules/M10-environments-deploy/reference/external-preconditions/deadline.ts";
import {
  DOWNLOAD_ENV,
  FAILED_JOBS_ENV,
  normalizePath,
  type SelectionAuditRecord,
  type TestFailure,
  withoutSelectionAuditEnv,
} from "./failure-record.ts";
import {
  parseRunJobList,
  readResults as readNightlyResults,
} from "../nightly/results.ts";

export {
  AUDIT_PRODUCER_ENV,
  AUDIT_RESULTS_ENV,
  DOWNLOAD_ENV,
  extractPackageFailures,
  FAILED_JOBS_ENV,
  normalizePath,
  type PackageTaskFailure,
  recordPackageFailures,
  type SelectionAuditRecord,
  type TestFailure,
  withoutSelectionAuditEnv,
};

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

/** Code-point ordering so sorted listings never depend on the host locale. */
const compareText = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0;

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

const isEnvelope = (value: Record<string, unknown>): boolean =>
  (value.step === undefined || typeof value.step === "string") &&
  (value.gaps === undefined || isTextList(value.gaps));

const isListOf = (
  list: unknown,
  isEntry: (item: unknown) => boolean,
): boolean => Array.isArray(list) && list.every(isEntry);

function isAuditRecord(value: unknown): value is SelectionAuditRecord {
  if (!isRecord(value) || !isEnvelope(value)) return false;
  if (value.kind === "test-failures")
    return isListOf(value.tests, isTestFailure);
  return (
    value.kind === "package-failures" &&
    isListOf(value.packages, isPackageFailure)
  );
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
    // A failure the nightly classifier could not explain (a test file that
    // failed to load, an abnormal exit) is evidence beyond the failures it
    // names: the named ones never account for the whole run.
    if (result.detail) {
      addProducer(producers, result.job);
      recordedGaps.add(`${result.job}: ${inlineCode(result.detail)}`);
    }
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
  /**
   * Failed producers whose listing holds no steps in the attempt read: they
   * never started, so no record of theirs can come from that attempt.
   */
  neverStarted?: string[];
}

const PASSING_CONCLUSIONS = new Set(["success", "skipped", "neutral"]);

/** The step a gates.yml producer job runs to upload its failure records. */
export const MAIN_PRODUCER_STEP = "Upload selection-audit failure records";

/** The step a nightly.yml producer job runs to keep its test results. */
export const NIGHTLY_PRODUCER_STEP =
  "Keep this job's test results for the report";

/** A concrete job name matches a configured template's literal ends. */
function jobNameMatcher(template: string): (name: string) => boolean {
  const first = template.indexOf("${{");
  if (first < 0) return (name) => name === template;
  const last = template.lastIndexOf("}}") + 2;
  const prefix = template.slice(0, first);
  const suffix = template.slice(last);
  return (name) =>
    name.length >= prefix.length + suffix.length &&
    name.startsWith(prefix) &&
    name.endsWith(suffix);
}

/**
 * Match the job names a workflow configures to run `producerStep`, or
 * undefined when the workflow cannot be read. A failed job whose step list
 * ends before its upload step is still a producer by its configured name.
 */
export function configuredProducerJob(
  workflowPath: string,
  producerStep: string,
): ((name: string) => boolean) | undefined {
  try {
    const workflow: unknown = loadYaml(readFileSync(workflowPath, "utf8"));
    if (!isRecord(workflow) || !isRecord(workflow.jobs)) return undefined;
    const matchers: Array<(name: string) => boolean> = [];
    for (const job of Object.values(workflow.jobs)) {
      if (!isRecord(job) || typeof job.name !== "string") continue;
      if (!Array.isArray(job.steps)) continue;
      if (
        job.steps.some((step) => isRecord(step) && step.name === producerStep)
      )
        matchers.push(jobNameMatcher(job.name));
    }
    return matchers.length
      ? (name) => matchers.some((matches) => matches(name))
      : undefined;
  } catch (error) {
    swallow(error, `${workflowPath} is unreadable; producer jobs are unknown`);
    return undefined;
  }
}

function isProducerJob(
  job: Record<string, unknown>,
  producerStep: string,
  configuredProducer?: (name: string) => boolean,
): boolean {
  if (!Array.isArray(job.steps)) return true;
  // A failed job with no steps never started (the runner was lost), so its
  // tests never ran: it is a producer that left no record, not an aggregate job.
  if (job.steps.length === 0) return true;
  if (job.steps.some((step) => isRecord(step) && step.name === producerStep))
    return true;
  // A listing that ends before the upload step still names a configured
  // producer by its configured job name. Without that configuration, treat
  // the job as a producer rather than drop a producer's missing records.
  return configuredProducer ? configuredProducer(String(job.name)) : true;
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

/** Whether a listed job completed unsuccessfully and, where the workflow names one, runs its record step. */
function isFailedProducer(
  job: Record<string, unknown>,
  producerStep: string | undefined,
  configuredProducer?: (name: string) => boolean,
): boolean {
  return (
    job.status === "completed" &&
    typeof job.conclusion === "string" &&
    !PASSING_CONCLUSIONS.has(job.conclusion) &&
    (producerStep === undefined ||
      isProducerJob(job, producerStep, configuredProducer))
  );
}

/**
 * Read the failed producer jobs of a workflow run from its job listing. Every
 * failed matrix leg is its own producer named by its job name, so a lost
 * artifact from one leg cannot be counted as verified by another leg's records.
 * Jobs that run the workflow's failure-record step are producers, and so are
 * jobs the workflow configures to run it when the listing's steps end before
 * it; an aggregate required job or reporting job fails without ever writing
 * records.
 */
export function failedProducersFromRun(
  repo: string,
  runId: string,
  attempt: string | undefined,
  api: GhTransport,
  deadlineMs = 30_000,
  producerStep?: string,
  configuredProducer?: (name: string) => boolean,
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
  const neverStarted = new Set<string>();
  for (const job of listed.jobs.filter((j) =>
    isFailedProducer(j, producerStep, configuredProducer),
  )) {
    const name = job.name as string;
    names.add(name);
    const steps = unsuccessfulSteps(job);
    if (steps !== undefined) failedSteps[name] = steps;
    if (Array.isArray(job.steps) && job.steps.length === 0)
      neverStarted.add(name);
  }
  return {
    names: [...names].sort(compareText),
    complete: true,
    ...(Object.keys(failedSteps).length ? { failedSteps } : {}),
    ...(neverStarted.size
      ? { neverStarted: [...neverStarted].sort(compareText) }
      : {}),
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
    if (failed.neverStarted?.includes(name)) {
      gaps.push(
        `failed job ${name} never started in this attempt, so a failure record under its name is from an earlier one`,
      );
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
