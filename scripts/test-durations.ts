// Single-file test duration reporting and enforcement from the JUnit report
// `scripts/test.ts` already writes.
//
// Every test file's duration is reported (slowest first). A file over 45 s
// emits a warning; a file over 90 s fails the run unless it is listed in
// `.config/slow-tests-baseline.yaml` with its owning issue. The baseline gains
// no entry for a file it did not already list, unless git recognises the file
// as a baselined one moved or a person's trailer accepts it (enforced by
// `scripts/check-slow-tests-baseline.ts`). A branch whose `.config/jig.yaml`
// sets `gates.single_file_test_cap: warn` (an integration branch, for example)
// reports a file over 90 s as a warning instead, and the run passes.
//
// In CI on Linux (non-nightly runs), `scripts/test.ts` runs this check
// automatically against the repository's `.config/slow-tests-baseline.yaml`.
// Setting `JIG_TEST_DURATION_CHECK=1` forces it on; `=0` turns it off.
// `JIG_TEST_DURATION_BASELINE` overrides the baseline path. Both variables are
// scrubbed before spawning `bun test`, so nested fixture tests never inherit
// CI's configuration.
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { cli } from "../lib/cli.ts";
import {
  couldNotCheck,
  type Finding,
  oneLine,
  reportFindings,
} from "../lib/findings.ts";
import { isRecord } from "../lib/record.ts";
import {
  isMapping,
  loadLayeredConfig,
  valueAt,
} from "../plugin/shared/config-layers.ts";
import { load as loadYaml } from "../plugin/shared/yaml.ts";
import {
  type JunitReport,
  type JunitSuite,
  parseJunitReport,
} from "../plugin/shared/junit-report.ts";

export const SLOW_TESTS_BASELINE_FILE = ".config/slow-tests-baseline.yaml";
export const WARN_THRESHOLD_SECONDS = 45;
export const FAIL_THRESHOLD_SECONDS = 90;

/** The `.config/jig.yaml` field that chooses what a file over the cap does. */
export const CAP_ACTION_FIELD = "gates.single_file_test_cap";
const CAP_ACTION_SECTION = "gates";

/** What a test file over the single-file cap does to the run. */
export type CapAction = "fail" | "warn";
export const CAP_ACTIONS: readonly CapAction[] = ["fail", "warn"];
export const DEFAULT_CAP_ACTION: CapAction = "fail";

export const DURATION_CHECK_ENV = "JIG_TEST_DURATION_CHECK";
export const DURATION_BASELINE_ENV = "JIG_TEST_DURATION_BASELINE";
const DURATION_ENV_VARS = [DURATION_CHECK_ENV, DURATION_BASELINE_ENV];

const RULE = "test-duration";
const REPO_ROOT = resolve(import.meta.dir, "..");

type Env = Record<string, string | undefined>;

/** The environment without the duration-check variables, for child test processes. */
export function withoutDurationEnv<T extends Env>(env: T): T {
  const clean = { ...env };
  for (const name of DURATION_ENV_VARS) delete clean[name];
  return clean;
}

/** Whether `scripts/test.ts` should check file durations for this invocation. */
export function shouldCheckDurations(
  env: Env,
  platform: string = process.platform,
  nightly = false,
): boolean {
  const explicit = env[DURATION_CHECK_ENV];
  if (explicit === "1") return true;
  if (explicit === "0") return false;
  const ci = env.CI === "true" || env.CI === "1";
  return ci && platform === "linux" && !nightly;
}

/** One baselined slow test file, with the issue that owns splitting it. */
export interface SlowTestEntry {
  path: string;
  issue: string;
  reason: string;
}

/** A problem with `.config/slow-tests-baseline.yaml`'s shape or values. */
export interface SlowTestProblem {
  where: string;
  problem: string;
}

const ENTRY_KEYS = new Set(["path", "issue", "reason"]);

function validRepoPath(path: string): boolean {
  if (!path || path.startsWith("/") || path.includes("\\")) return false;
  if (/^[A-Za-z]:/.test(path)) return false;
  return !path
    .split("/")
    .some((part) => part === "" || part === "." || part === "..");
}

/** Normalize a JUnit file or suite path to a root-relative forward-slash path. */
export function normalizeTestPath(raw: string, cwd?: string): string {
  const clean = raw.replaceAll("\\", "/").replace(/^\.\//, "");
  if (!cwd) return clean;
  const resolvedCwd = resolve(cwd);
  const insideRepo =
    resolvedCwd === REPO_ROOT || resolvedCwd.startsWith(`${REPO_ROOT}${sep}`);
  const root = insideRepo ? REPO_ROOT : resolvedCwd;
  return relative(root, resolve(resolvedCwd, clean)).replaceAll("\\", "/");
}

const validPathField = (value: unknown): value is string =>
  typeof value === "string" && validRepoPath(value);

const validIssueField = (value: unknown): value is string =>
  typeof value === "string" && /^#[1-9][0-9]*$/.test(value);

const validReasonField = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

/** Every problem with one baseline entry's fields, in field order. */
function entryProblems(
  item: Record<string, unknown>,
  where: string,
): SlowTestProblem[] {
  const problems: SlowTestProblem[] = [];
  for (const key of Object.keys(item))
    if (!ENTRY_KEYS.has(key))
      problems.push({ where, problem: `unknown field ${JSON.stringify(key)}` });
  if (!validPathField(item.path))
    problems.push({
      where,
      problem: "path must be a repo-relative path with forward slashes",
    });
  if (!validIssueField(item.issue))
    problems.push({
      where,
      problem: 'issue must be the owning issue as "#<number>"',
    });
  if (!validReasonField(item.reason))
    problems.push({ where, problem: "reason must say why the file is slow" });
  return problems;
}

function parseEntry(
  item: unknown,
  where: string,
  seen: Set<string>,
): { entry?: SlowTestEntry; problems: SlowTestProblem[] } {
  if (!isRecord(item))
    return { problems: [{ where, problem: "each entry must be a mapping" }] };
  const problems = entryProblems(item, where);
  if (problems.length) return { problems };
  const path = item.path as string;
  if (seen.has(path))
    return {
      problems: [{ where, problem: `${JSON.stringify(path)} is listed twice` }],
    };
  seen.add(path);
  return {
    entry: {
      path,
      issue: item.issue as string,
      reason: (item.reason as string).trim(),
    },
    problems: [],
  };
}

function parseBaselineDocument(
  raw: string,
): { files: unknown[] } | { problem: SlowTestProblem } {
  let parsed: unknown;
  try {
    parsed = loadYaml(raw);
  } catch (error) {
    return {
      problem: {
        where: "baseline",
        problem: error instanceof Error ? error.message : String(error),
      },
    };
  }
  if (!isRecord(parsed))
    return {
      problem: {
        where: "baseline",
        problem:
          "the baseline must hold `version: 1` and a `files` list, and nothing else",
      },
    };
  const keys = Object.keys(parsed);
  if (
    parsed.version !== 1 ||
    !Array.isArray(parsed.files) ||
    keys.some((key) => key !== "version" && key !== "files")
  )
    return {
      problem: {
        where: "baseline",
        problem:
          "the baseline must hold `version: 1` and a `files` list, and nothing else",
      },
    };
  return { files: parsed.files };
}

/**
 * Parse and validate `.config/slow-tests-baseline.yaml`.
 * Every entry names a repo-relative file path, its owning issue (`#<number>`),
 * and a non-empty reason; no path may appear twice.
 */
export function readSlowTestsBaseline(raw: string): {
  entries: SlowTestEntry[];
  problems: SlowTestProblem[];
} {
  const doc = parseBaselineDocument(raw);
  if ("problem" in doc) return { entries: [], problems: [doc.problem] };
  const entries: SlowTestEntry[] = [];
  const problems: SlowTestProblem[] = [];
  const seen = new Set<string>();
  doc.files.forEach((item: unknown, index: number) => {
    const parsed = parseEntry(item, `files[${index}]`, seen);
    if (parsed.entry) entries.push(parsed.entry);
    problems.push(...parsed.problems);
  });
  return { entries, problems };
}

/** One test file's measured duration in seconds. */
export interface FileDuration {
  file: string;
  seconds: number;
  executed: number;
}

/** Extract per-file durations from a parsed JUnit report. */
export function extractFileDurations(
  report: JunitReport,
  cwd?: string,
): { files: FileDuration[] } | { problem: string } {
  const files: FileDuration[] = [];
  const seen = new Set<string>();
  let current: JunitSuite | undefined;
  for (const suite of report.suites) {
    if (suite.depth !== 0) {
      // A nested suite is a describe block inside the file suite that holds it.
      if (
        suite.file !== undefined &&
        current?.file !== undefined &&
        normalizeTestPath(suite.file, cwd) !==
          normalizeTestPath(current.file, cwd)
      )
        return {
          problem: `nested suite ${suite.name} names file ${suite.file}, not ${current.file}`,
        };
      continue;
    }
    current = suite;
    if (suite.file === undefined)
      return {
        problem: `suite ${suite.name} has no file attribute in the JUnit report`,
      };
    const file = normalizeTestPath(suite.file, cwd);
    if (seen.has(file))
      return {
        problem: `suite ${file} appears more than once in the JUnit report`,
      };
    seen.add(file);
    if (suite.time === undefined)
      return {
        problem: `suite ${file} has no duration attribute in the JUnit report`,
      };
    files.push({ file, seconds: suite.time, executed: suite.executed });
  }
  if (files.length === 0)
    return { problem: "the JUnit report holds no test file suites" };
  return { files };
}

/** Repo-relative test files, each with the milliseconds it took. */
export type Timings = ReadonlyMap<string, number>;

const isTime = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

/** The map at `path`, in the format of Bun's `--timings`, or why it cannot be read. */
export function readTimings(
  path: string,
): { timings: Timings } | { problem: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return { problem: error instanceof Error ? error.message : String(error) };
  }
  if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.files))
    return { problem: 'it is not { "version": 1, "files": { … } }' };
  const timings = new Map<string, number>();
  for (const [file, time] of Object.entries(parsed.files)) {
    if (!validRepoPath(file))
      return { problem: `"${file}" is no path in the repository` };
    if (!isTime(time)) return { problem: `${file} has no time` };
    timings.set(file, time);
  }
  return { timings };
}

export function writeTimings(path: string, timings: Timings): void {
  const files = Object.fromEntries(
    [...timings].sort(([a], [b]) => (a < b ? -1 : 1)),
  );
  writeFileSync(path, `${JSON.stringify({ version: 1, files }, null, 1)}\n`);
}

/**
 * Write the time of each file in the JUnit report at `report` to `path`. The
 * times are for later runs, so a failure is said and leaves this run as it is.
 */
export function keepMeasuredTimings(report: string, path: string): void {
  let problem: string | undefined;
  try {
    const read = extractFileDurations(
      parseJunitReport(readFileSync(report, "utf8")),
    );
    if ("problem" in read) problem = read.problem;
    else {
      const timings = read.files.map(
        ({ file, seconds }) => [file, Math.round(seconds * 1000)] as const,
      );
      writeTimings(path, new Map(timings));
    }
  } catch (error) {
    problem = error instanceof Error ? error.message : String(error);
  }
  if (problem !== undefined)
    console.error(`test-timings: this run's times are not kept: ${problem}`);
}

export interface DurationEvaluation {
  /** Every file sorted slowest-first. */
  sorted: FileDuration[];
  /** Files over the warning threshold and at or under the fail cap. */
  warned: FileDuration[];
  /** Files over the fail cap that are listed in the baseline. */
  baselined: { file: FileDuration; entry: SlowTestEntry }[];
  /** Files over the fail cap that are NOT listed in the baseline and fail the run. */
  failed: FileDuration[];
  /** Files over the fail cap that are NOT listed in the baseline, on a branch where the cap warns. */
  overCap: FileDuration[];
  status: 0 | 1;
}

export interface DurationThresholds {
  warn?: number | undefined;
  fail?: number | undefined;
  /** What an unbaselined file over the cap does; default `fail`. */
  onCap?: CapAction | undefined;
}

/** Classify every test file's duration against thresholds and the baseline. */
export function evaluateFileDurations(
  files: readonly FileDuration[],
  baseline: readonly SlowTestEntry[],
  thresholds: DurationThresholds = {},
): DurationEvaluation {
  const warn = thresholds.warn ?? WARN_THRESHOLD_SECONDS;
  const fail = thresholds.fail ?? FAIL_THRESHOLD_SECONDS;
  const warnOnly = thresholds.onCap === "warn";
  const byPath = new Map(baseline.map((entry) => [entry.path, entry]));
  const sorted = [...files].sort(
    (a, b) =>
      b.seconds - a.seconds || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0),
  );
  const warned: FileDuration[] = [];
  const baselined: { file: FileDuration; entry: SlowTestEntry }[] = [];
  const failedFiles: FileDuration[] = [];
  const overCap: FileDuration[] = [];
  for (const item of sorted) {
    if (item.seconds > fail) {
      const entry = byPath.get(item.file);
      if (entry) baselined.push({ file: item, entry });
      else (warnOnly ? overCap : failedFiles).push(item);
    } else if (item.seconds > warn) {
      warned.push(item);
    }
  }
  return {
    sorted,
    warned,
    baselined,
    failed: failedFiles,
    overCap,
    status: failedFiles.length > 0 ? 1 : 0,
  };
}

function warningAnnotation(file: string, message: string): string {
  const esc = (s: string) =>
    oneLine(s).replace(
      /[%:,]/g,
      (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`,
    );
  const msg = oneLine(message).replaceAll("%", "%25");
  return `::warning file=${esc(file)},title=slow test file::${msg}`;
}

/** Print every file's duration, slowest first, in the report group. */
function printDurationGroup(
  sorted: readonly FileDuration[],
  actions: boolean,
): void {
  console.log(
    actions
      ? `::group::test file durations (${sorted.length} files)`
      : `test-durations: ${sorted.length} test file(s)`,
  );
  for (const item of sorted)
    console.log(
      `  ${item.seconds.toFixed(2).padStart(7)}s  ${oneLine(item.file)}`,
    );
  if (actions) console.log("::endgroup::");
}

/** Print each warning, and its Actions annotation when the job reads them. */
function printDurationWarnings(
  warned: readonly FileDuration[],
  actions: boolean,
  warn: number,
  fail: number,
): void {
  for (const item of warned) {
    const message = `${item.file} took ${item.seconds.toFixed(1)}s (> ${warn}s warning threshold; cap is ${fail}s)`;
    console.error(`test-durations: warning: ${oneLine(message)}`);
    if (actions) console.log(warningAnnotation(item.file, message));
  }
}

/** Print each file over a cap that only warns on this branch. */
function printDurationOverCap(
  overCap: readonly FileDuration[],
  actions: boolean,
  fail: number,
): void {
  for (const item of overCap) {
    const message = `${item.file} took ${item.seconds.toFixed(1)}s (> ${fail}s single-file cap; ${CAP_ACTION_FIELD} resolves to warn here, so the run passes; with it unset or fail this file fails the run)`;
    console.error(`test-durations: warning: ${oneLine(message)}`);
    if (actions) console.log(warningAnnotation(item.file, message));
  }
}

/** Print each baselined file's note. */
function printDurationBaselined(
  baselined: DurationEvaluation["baselined"],
  fail: number,
): void {
  for (const { file, entry } of baselined)
    console.log(
      `test-durations: baselined: ${oneLine(file.file)} took ${file.seconds.toFixed(1)}s (> ${fail}s cap; tracked in ${entry.issue})`,
    );
}

/** Report each file over the cap and the closing summary. */
function printDurationFailures(
  failedFiles: readonly FileDuration[],
  warned: number,
  baselined: number,
  env: Env,
  warn: number,
  fail: number,
): void {
  if (!failedFiles.length) return;
  const findings: Finding[] = failedFiles.map((item) => ({
    rule: RULE,
    file: oneLine(item.file),
    problem: `took ${item.seconds.toFixed(1)}s, exceeding the ${fail}s single-file cap`,
    remedy: `split ${oneLine(item.file)} into smaller files that each finish in ${warn}s or less`,
  }));
  reportFindings(findings, env);
  console.error(
    `${RULE}: ${failedFiles.length} test file(s) exceeded the ${fail}s cap (${warned} warning(s), ${baselined} baselined)`,
  );
}

/** Format and emit duration report, warnings, baselined notes, and failure findings. */
export function printDurationReport(
  evaluation: DurationEvaluation,
  env: Env = process.env,
  thresholds: DurationThresholds = {},
): void {
  const warn = thresholds.warn ?? WARN_THRESHOLD_SECONDS;
  const fail = thresholds.fail ?? FAIL_THRESHOLD_SECONDS;
  const actions = env.GITHUB_ACTIONS === "true";
  const { sorted, warned, baselined, failed: failedFiles } = evaluation;
  printDurationGroup(sorted, actions);
  printDurationWarnings(warned, actions, warn, fail);
  printDurationOverCap(evaluation.overCap, actions, fail);
  printDurationBaselined(baselined, fail);
  printDurationFailures(
    failedFiles,
    warned.length,
    baselined.length,
    env,
    warn,
    fail,
  );
}

export interface CheckDurationsOptions {
  reportPath: string;
  /** The report at `reportPath`, already parsed; read from it when absent. */
  report?: JunitReport | undefined;
  baselinePath?: string | undefined;
  cwd?: string | undefined;
  env?: Env | undefined;
  warnSeconds?: number | undefined;
  failSeconds?: number | undefined;
  /** What a file over the cap does; read from `.config/jig.yaml` when absent. */
  onCap?: CapAction | undefined;
}

/**
 * The directory whose `.config/jig.yaml` chooses the cap's action for `cwd`:
 * this repository's root when `cwd` is inside it (the same root the baseline
 * and the report paths use), else `cwd`.
 */
function configRoot(cwd: string): string {
  return cwd === REPO_ROOT || cwd.startsWith(`${REPO_ROOT}${sep}`)
    ? REPO_ROOT
    : cwd;
}

/** What a file over the cap does: the configured `gates.single_file_test_cap`, else `fail`. */
export function readCapAction(
  cwd: string,
  env: Env,
): { action: CapAction } | { error: string } {
  let values: Record<string, unknown>;
  try {
    values = loadLayeredConfig(configRoot(cwd), env).values;
  } catch (error) {
    return {
      error: `could not read ${CAP_ACTION_FIELD}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  // An absent or null section leaves the field unset, as the audit treats
  // it; any other non-mapping section cannot hold the field.
  const section = values[CAP_ACTION_SECTION];
  if (section !== undefined && section !== null && !isMapping(section)) {
    return {
      error: `${CAP_ACTION_SECTION} must be a mapping to read ${CAP_ACTION_FIELD} (found ${JSON.stringify(section)})`,
    };
  }
  const value = valueAt(values, CAP_ACTION_FIELD);
  if (value === undefined) return { action: DEFAULT_CAP_ACTION };
  const action = CAP_ACTIONS.find((candidate) => candidate === value);
  return action
    ? { action }
    : {
        error: `${CAP_ACTION_FIELD} must be one of ${CAP_ACTIONS.join(", ")} (found ${JSON.stringify(value)})`,
      };
}

/** Resolve which baseline path to read for `cwd`, or null when outside the repo with no local baseline. */
function resolveBaselinePath(
  options: CheckDurationsOptions,
): { path: string; required: boolean } | null {
  const env = options.env ?? process.env;
  const explicit = options.baselinePath ?? env[DURATION_BASELINE_ENV];
  if (explicit) return { path: explicit, required: true };
  const cwd = resolve(options.cwd ?? process.cwd());
  if (cwd === REPO_ROOT || cwd.startsWith(`${REPO_ROOT}${sep}`))
    return { path: join(REPO_ROOT, SLOW_TESTS_BASELINE_FILE), required: true };
  const defaultPath = join(cwd, SLOW_TESTS_BASELINE_FILE);
  return existsSync(defaultPath)
    ? { path: defaultPath, required: false }
    : null;
}

function readReportDurations(
  reportPath: string,
  cwd?: string,
  parsed?: JunitReport,
): { files: FileDuration[] } | { error: string } {
  if (parsed) return extractedDurations(reportPath, parsed, cwd);
  const stat = statSync(reportPath, { throwIfNoEntry: false });
  if (!stat?.isFile()) return { error: `report ${reportPath} is not a file` };
  let report: JunitReport;
  try {
    report = parseJunitReport(readFileSync(reportPath, "utf8"));
  } catch (error) {
    return {
      error: `${reportPath}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  return extractedDurations(reportPath, report, cwd);
}

function extractedDurations(
  reportPath: string,
  report: JunitReport,
  cwd?: string,
): { files: FileDuration[] } | { error: string } {
  const extracted = extractFileDurations(report, cwd);
  return "problem" in extracted
    ? { error: `${reportPath}: ${extracted.problem}` }
    : extracted;
}

function loadBaselineForCheck(
  options: CheckDurationsOptions,
): { entries: SlowTestEntry[] } | { findings: Finding[] } | { error: string } {
  const target = resolveBaselinePath(options);
  if (target === null) return { entries: [] };
  let raw: string;
  try {
    raw = readFileSync(target.path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!target.required && code === "ENOENT") return { entries: [] };
    return {
      error: `${target.path}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const { entries, problems } = readSlowTestsBaseline(raw);
  if (!problems.length) return { entries };
  return {
    findings: problems.map(({ where, problem }) => ({
      rule: RULE,
      file: target.path,
      problem: `${where}: ${problem}`,
      remedy: `follow the format ${SLOW_TESTS_BASELINE_FILE}'s header describes`,
    })),
  };
}

/**
 * Check per-file durations in a JUnit report against thresholds and the baseline.
 * Exit 0 when every file passes (including warned and baselined files), 1 when
 * an unbaselined file exceeds the cap or the baseline has schema problems, and
 * 2 when the report or baseline cannot be read.
 */
export function checkTestDurations(options: CheckDurationsOptions): number {
  const env = options.env ?? process.env;
  const cwd = resolve(options.cwd ?? process.cwd());
  const loaded = readReportDurations(options.reportPath, cwd, options.report);
  if ("error" in loaded) return couldNotCheck(RULE, loaded.error, env);

  const baseline = loadBaselineForCheck({ ...options, cwd });
  if ("error" in baseline) return couldNotCheck(RULE, baseline.error, env);
  if ("findings" in baseline) {
    reportFindings(baseline.findings, env);
    return 1;
  }

  const cap = options.onCap
    ? { action: options.onCap }
    : readCapAction(cwd, env);
  if ("error" in cap) return couldNotCheck(RULE, cap.error, env);

  const thresholds = {
    warn: options.warnSeconds,
    fail: options.failSeconds,
    onCap: cap.action,
  };
  const evaluation = evaluateFileDurations(
    loaded.files,
    baseline.entries,
    thresholds,
  );
  printDurationReport(evaluation, env, thresholds);
  return evaluation.status;
}

if (import.meta.main)
  cli(() => {
    const [reportPath, baselinePath] = process.argv.slice(2);
    if (!reportPath)
      return couldNotCheck(
        RULE,
        "usage: test-durations.ts <junit.xml> [baseline.yaml]",
      );
    return checkTestDurations({ reportPath, baselinePath });
  });
