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
  AUDIT_RESULTS_ENV,
  extractPackageFailures,
  type PackageTaskFailure,
  recordPackageFailures,
} from "../../tools/packages/audit-record.ts";
import { keyId } from "../../tools/packages/select.ts";
import { outcomes } from "../nightly/classify.ts";
import { readResults as readNightlyResults } from "../nightly/results.ts";

export {
  AUDIT_RESULTS_ENV,
  extractPackageFailures,
  type PackageTaskFailure,
  recordPackageFailures,
};

/** Upstream jobs whose failure left no failure records for the audit. */
export const FAILED_JOBS_ENV = "JIG_SELECTION_AUDIT_FAILED_JOBS";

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
  tests?: TestFailure[];
  packages?: PackageTaskFailure[];
}

/** Collected failures across all full-run artifacts. */
export interface AuditFailures {
  tests: TestFailure[];
  packages: PackageTaskFailure[];
  unreadable: string[];
}

type Env = Record<string, string | undefined>;

/** Strip the audit-results directory and failed-job names so nested test subprocesses never write into CI's folder or read CI's jobs. */
export function withoutSelectionAuditEnv<T extends Env>(env: T): T {
  const clean = { ...env };
  delete clean[AUDIT_RESULTS_ENV];
  delete clean[FAILED_JOBS_ENV];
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
 * Extract failing tests from a JUnit XML report and write them for the
 * selection audit. No-op when `JIG_SELECTION_AUDIT_RESULTS` is unset or empty.
 * Best-effort: never changes the caller's exit status.
 */
export function recordTestFailures(
  junitPath: string,
  env: Env = process.env,
): void {
  const dir = env[AUDIT_RESULTS_ENV]?.trim();
  if (!dir) return;
  try {
    const report = parseJunitReport(readFileSync(junitPath, "utf8"));
    const job = env.JIG_NIGHTLY_JOB || env.GITHUB_JOB || undefined;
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
    if (!tests.length) return;
    writeRecord(dir, "test-failures", {
      kind: "test-failures",
      ...(job ? { job } : {}),
      tests,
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

function isAuditRecord(value: unknown): value is SelectionAuditRecord {
  if (!isRecord(value)) return false;
  if (value.kind === "test-failures")
    return Array.isArray(value.tests) && value.tests.every(isTestFailure);
  if (value.kind === "package-failures")
    return (
      Array.isArray(value.packages) && value.packages.every(isPackageFailure)
    );
  return false;
}

function mergeAuditRecord(
  parsed: SelectionAuditRecord,
  testsByKey: Map<string, TestFailure>,
  pkgsByKey: Map<string, PackageTaskFailure>,
): void {
  for (const test of parsed.tests ?? []) {
    const file = normalizePath(test.file);
    const key = `${file}\0${test.name}`;
    const job = test.job ?? parsed.job;
    if (!testsByKey.has(key))
      testsByKey.set(key, {
        file,
        name: test.name,
        ...(job ? { job } : {}),
      });
  }
  for (const pkg of parsed.packages ?? []) {
    const key = keyId(pkg);
    if (!pkgsByKey.has(key)) pkgsByKey.set(key, pkg);
  }
}

function readAuditDir(
  dir: string,
  testsByKey: Map<string, TestFailure>,
  pkgsByKey: Map<string, PackageTaskFailure>,
  unreadable: string[],
): void {
  if (!existsSync(dir)) return;
  const files = readdirSync(dir)
    .filter((file) => file.endsWith(".json"))
    .sort();
  for (const name of files) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(dir, name), "utf8"));
      if (isAuditRecord(parsed))
        mergeAuditRecord(parsed, testsByKey, pkgsByKey);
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
export function readAuditFailures(dirs: {
  auditDir?: string;
  nightlyDir?: string;
}): AuditFailures {
  const testsByKey = new Map<string, TestFailure>();
  const pkgsByKey = new Map<string, PackageTaskFailure>();
  const unreadable: string[] = [];

  if (dirs.auditDir)
    readAuditDir(dirs.auditDir, testsByKey, pkgsByKey, unreadable);

  if (dirs.nightlyDir && existsSync(dirs.nightlyDir)) {
    const nightly = readNightlyResults(dirs.nightlyDir);
    unreadable.push(...nightly.unreadable);
    for (const result of nightly.results) {
      for (const failure of result.newFailures) {
        const file = normalizePath(failure.file);
        const key = `${file}\0${failure.name}`;
        if (!testsByKey.has(key))
          testsByKey.set(key, {
            file,
            name: failure.name,
            job: result.job,
          });
      }
    }
    const nested = join(dirs.nightlyDir, "selection-audit");
    if (existsSync(nested))
      readAuditDir(nested, testsByKey, pkgsByKey, unreadable);
  }

  return {
    tests: [...testsByKey.values()].sort(
      (a, b) => a.file.localeCompare(b.file) || a.name.localeCompare(b.name),
    ),
    packages: [...pkgsByKey.values()].sort((a, b) =>
      keyId(a).localeCompare(keyId(b)),
    ),
    unreadable,
  };
}
