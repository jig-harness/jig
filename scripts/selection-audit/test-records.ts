// Scope: the half of the selection audit's failure records that every test
// run loads (scripts/test.ts): the environment it strips from nested runs and
// the writer of a failed run's test records. Reading them back, and the
// package records, stay in records.ts, so a test run's startup does not load
// the package tool or the nightly results reader.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { swallow } from "../../plugin/shared/errors.ts";
import { parseJunitReport } from "../../plugin/shared/junit-report.ts";
import type { PackageTaskFailure } from "../../tools/packages/audit-record.ts";
import { outcomes, type Summary } from "../nightly/classify.ts";

/**
 * Directory where full runs record failures. The package tool declares the
 * same name (tools/packages/audit-record.ts), which stays independent of
 * scripts/; records.ts re-exports that one and a test keeps them equal.
 */
export const RESULTS_ENV = "JIG_SELECTION_AUDIT_RESULTS";

/** The producer a record is attributed to; the package tool declares it too. */
export const PRODUCER_ENV = "JIG_SELECTION_AUDIT_PRODUCER";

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

type Env = Record<string, string | undefined>;

/** Strip the audit-results directory and failed-job names so nested test subprocesses never write into CI's folder or read CI's jobs. */
export function withoutSelectionAuditEnv<T extends Env>(env: T): T {
  const clean = { ...env };
  delete clean[RESULTS_ENV];
  delete clean[FAILED_JOBS_ENV];
  delete clean[DOWNLOAD_ENV];
  delete clean[PRODUCER_ENV];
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
 * What the run's status, bun's closing summary and the JUnit report leave
 * unexplained: an exit other than bun's status for failing tests, errors
 * outside any test, and failures the report left out, which a test file that
 * failed to load produces. `failedCases` counts the report's failed cases as
 * bun counts them, duplicates of one name included. A caller that captured the
 * output passes the summary, or null when none was found, which cannot be shown
 * complete either; one that did not capture it passes nothing.
 */
function testRunGaps(
  failedCases: number,
  summary: Summary | null | undefined,
  status: number | undefined,
): string[] {
  const gaps: string[] = [];
  if (status !== undefined && status !== TEST_FAILURE_STATUS)
    gaps.push(
      `the suite exited ${status}, not ${TEST_FAILURE_STATUS}, the status of failing tests: it was stopped or crashed`,
    );
  else if (status !== undefined && failedCases === 0)
    gaps.push(
      `the suite exited ${status} but its report records no failing test`,
    );
  if (summary === undefined) return gaps;
  if (summary === null)
    return [...gaps, "bun's closing summary is missing from its output"];
  if (summary.error > 0)
    gaps.push(
      `bun reported ${summary.error} error(s) outside any test, such as a test file that failed to load`,
    );
  if (summary.fail !== failedCases)
    gaps.push(
      `bun counted ${summary.fail} failure(s) but the report lists ${failedCases}`,
    );
  return gaps;
}

/** Parser text as one literal code span: the report posts it, and input text must not render as Markdown. */
function literal(text: string): string {
  return `\`${text.replace(/\s+/g, " ").replaceAll("`", "'").trim()}\``;
}

/** The status bun exits with when tests fail; any other exit is never explained by the report's tests. */
const TEST_FAILURE_STATUS = 1;

/** The report's failed cases with the gaps its content leaves, or the gap of its being unreadable. */
function readReport(
  junitPath: string,
  job: string | undefined,
): { tests: TestFailure[]; failedCases: number; gaps: string[] } {
  try {
    const report = parseJunitReport(readFileSync(junitPath, "utf8"));
    return {
      tests: failedTests(report, job),
      failedCases: outcomes(report).filter((o) => o.result === "failed").length,
      gaps: [],
    };
  } catch (error) {
    swallow(error, "selection-audit: could not read the test report");
    return {
      tests: [],
      failedCases: 0,
      gaps: [
        `the test report could not be read: ${literal(error instanceof Error ? error.message : String(error))}`,
      ],
    };
  }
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
  status?: number,
): void {
  const dir = env[RESULTS_ENV]?.trim();
  if (!dir) return;
  try {
    const job =
      env[PRODUCER_ENV] || env.JIG_NIGHTLY_JOB || env.GITHUB_JOB || undefined;
    const read = readReport(junitPath, job);
    const gaps = [
      ...read.gaps,
      ...testRunGaps(read.failedCases, summary, status),
    ];
    if (!read.tests.length && !gaps.length) return;
    const step = env.GITHUB_ACTION || undefined;
    writeRecord(dir, "test-failures", {
      kind: "test-failures",
      ...(job ? { job } : {}),
      ...(step ? { step } : {}),
      tests: read.tests,
      ...(gaps.length ? { gaps } : {}),
    });
  } catch (error) {
    swallow(error, "selection-audit: could not record test failures");
  }
}
