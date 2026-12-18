// Single-file test duration reporting and enforcement from the JUnit report
// `scripts/test.ts` already writes.
//
// Every test file's duration is reported (slowest first). A file over 45 s
// emits a warning; a file over 90 s fails the run unless it is listed in
// `.config/slow-tests-baseline.yaml` with its owning issue. The baseline can
// only shrink (enforced by `scripts/check-slow-tests-baseline.ts`).
//
// In CI on Linux (non-nightly runs), `scripts/test.ts` runs this check
// automatically against the repository's `.config/slow-tests-baseline.yaml`.
// Setting `JIG_TEST_DURATION_CHECK=1` forces it on; `=0` turns it off.
// `JIG_TEST_DURATION_BASELINE` overrides the baseline path. Both variables are
// scrubbed before spawning `bun test`, so nested fixture tests never inherit
// CI's configuration.
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { cli } from "../lib/cli.ts";
import {
  couldNotCheck,
  type Finding,
  reportFindings,
} from "../lib/findings.ts";
import { isRecord } from "../lib/record.ts";
import { load as loadYaml } from "../lib/vendor/js-yaml.mjs";
import {
  type JunitReport,
  parseJunitReport,
} from "../plugin/shared/junit-report.ts";

export const SLOW_TESTS_BASELINE_FILE = ".config/slow-tests-baseline.yaml";
export const WARN_THRESHOLD_SECONDS = 45;
export const FAIL_THRESHOLD_SECONDS = 90;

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

/** Normalize a JUnit file or suite path to a repo-relative forward-slash path. */
export function normalizeTestPath(raw: string, cwd?: string): string {
  const clean = raw.replaceAll("\\", "/").replace(/^\.\//, "");
  if (!cwd) return clean;
  const resolvedCwd = resolve(cwd);
  if (!resolvedCwd.startsWith(`${REPO_ROOT}${sep}`)) return clean;
  return relative(REPO_ROOT, resolve(resolvedCwd, clean)).replaceAll("\\", "/");
}

function parseEntry(
  item: unknown,
  where: string,
  seen: Set<string>,
): { entry?: SlowTestEntry; problems: SlowTestProblem[] } {
  if (!isRecord(item))
    return { problems: [{ where, problem: "each entry must be a mapping" }] };
  const problems: SlowTestProblem[] = [];
  for (const key of Object.keys(item))
    if (!ENTRY_KEYS.has(key))
      problems.push({ where, problem: `unknown field ${JSON.stringify(key)}` });
  if (typeof item.path !== "string" || !validRepoPath(item.path))
    problems.push({
      where,
      problem: "path must be a repo-relative path with forward slashes",
    });
  if (typeof item.issue !== "string" || !/^#[1-9][0-9]*$/.test(item.issue))
    problems.push({
      where,
      problem: 'issue must be the owning issue as "#<number>"',
    });
  if (typeof item.reason !== "string" || !item.reason.trim())
    problems.push({ where, problem: "reason must say why the file is slow" });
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
  for (let index = 0; index < report.suites.length; index++) {
    const suite = report.suites[index];
    if (suite?.depth !== 0) continue;
    const file = normalizeTestPath(suite.file || suite.name, cwd);
    let seconds = suite.time;
    if (seconds === undefined) {
      const ownCases = report.cases.filter((c) => c.suites[0] === index);
      if (ownCases.length > 0 && ownCases.every((c) => c.time !== undefined)) {
        seconds = ownCases.reduce((sum, c) => sum + (c.time ?? 0), 0);
      } else {
        return {
          problem: `suite ${file} has no duration attribute in the JUnit report`,
        };
      }
    }
    files.push({ file, seconds, executed: suite.executed });
  }
  return { files };
}

export interface DurationEvaluation {
  /** Every file sorted slowest-first. */
  sorted: FileDuration[];
  /** Files over the warning threshold and at or under the fail cap. */
  warned: FileDuration[];
  /** Files over the fail cap that are listed in the baseline. */
  baselined: { file: FileDuration; entry: SlowTestEntry }[];
  /** Files over the fail cap that are NOT listed in the baseline. */
  failed: FileDuration[];
  status: 0 | 1;
}

export interface DurationThresholds {
  warn?: number | undefined;
  fail?: number | undefined;
}

/** Classify every test file's duration against thresholds and the baseline. */
export function evaluateFileDurations(
  files: readonly FileDuration[],
  baseline: readonly SlowTestEntry[],
  thresholds: DurationThresholds = {},
): DurationEvaluation {
  const warn = thresholds.warn ?? WARN_THRESHOLD_SECONDS;
  const fail = thresholds.fail ?? FAIL_THRESHOLD_SECONDS;
  const byPath = new Map(baseline.map((entry) => [entry.path, entry]));
  const sorted = [...files].sort(
    (a, b) => b.seconds - a.seconds || a.file.localeCompare(b.file),
  );
  const warned: FileDuration[] = [];
  const baselined: { file: FileDuration; entry: SlowTestEntry }[] = [];
  const failedFiles: FileDuration[] = [];
  for (const item of sorted) {
    if (item.seconds > fail) {
      const entry = byPath.get(item.file);
      if (entry) baselined.push({ file: item, entry });
      else failedFiles.push(item);
    } else if (item.seconds > warn) {
      warned.push(item);
    }
  }
  return {
    sorted,
    warned,
    baselined,
    failed: failedFiles,
    status: failedFiles.length > 0 ? 1 : 0,
  };
}

function warningAnnotation(file: string, message: string): string {
  const esc = (s: string) =>
    s.replace(
      /[%:\r\n,]/g,
      (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`,
    );
  const msg = message
    .replaceAll("%", "%25")
    .replaceAll("\r", "%0D")
    .replaceAll("\n", "%0A");
  return `::warning file=${esc(file)},title=slow test file::${msg}`;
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

  console.log(
    actions
      ? `::group::test file durations (${sorted.length} files)`
      : `test-durations: ${sorted.length} test file(s)`,
  );
  for (const item of sorted)
    console.log(`  ${item.seconds.toFixed(2).padStart(7)}s  ${item.file}`);
  if (actions) console.log("::endgroup::");

  for (const item of warned) {
    const message = `${item.file} took ${item.seconds.toFixed(1)}s (> ${warn}s warning threshold; cap is ${fail}s)`;
    console.error(`test-durations: warning: ${message}`);
    if (actions) console.log(warningAnnotation(item.file, message));
  }

  for (const { file, entry } of baselined)
    console.log(
      `test-durations: baselined: ${file.file} took ${file.seconds.toFixed(1)}s (> ${fail}s cap; tracked in ${entry.issue})`,
    );

  if (!failedFiles.length) return;
  const findings: Finding[] = failedFiles.map((item) => ({
    rule: RULE,
    file: item.file,
    problem: `took ${item.seconds.toFixed(1)}s, exceeding the ${fail}s single-file cap`,
    remedy: `split ${item.file} into smaller files that each finish in ${warn}s or less`,
  }));
  reportFindings(findings, env);
  console.error(
    `${RULE}: ${failedFiles.length} test file(s) exceeded the ${fail}s cap (${warned.length} warning(s), ${baselined.length} baselined)`,
  );
}

export interface CheckDurationsOptions {
  reportPath: string;
  baselinePath?: string | undefined;
  cwd?: string | undefined;
  env?: Env | undefined;
  warnSeconds?: number | undefined;
  failSeconds?: number | undefined;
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
): { files: FileDuration[] } | { error: string } {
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
  const loaded = readReportDurations(options.reportPath, options.cwd);
  if ("error" in loaded) return couldNotCheck(RULE, loaded.error, env);

  const baseline = loadBaselineForCheck(options);
  if ("error" in baseline) return couldNotCheck(RULE, baseline.error, env);
  if ("findings" in baseline) {
    reportFindings(baseline.findings, env);
    return 1;
  }

  const evaluation = evaluateFileDurations(loaded.files, baseline.entries, {
    warn: options.warnSeconds,
    fail: options.failSeconds,
  });
  printDurationReport(evaluation, env, {
    warn: options.warnSeconds,
    fail: options.failSeconds,
  });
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
