// Jig's test run: `bun test` under the machine-wide resource lock.
//
// Jig is worked in many worktrees of one clone at once (CONTRIBUTING.md
// § Parallel workspaces), and every `bun run gates` runs this suite. The suite
// spawns process trees by the hundred, so two or more runs at once on one
// machine thrash it: measured on a 16-core laptop with four worktrees' suites
// running, a load average of 190 with 0% idle, every fixture deadline
// expiring, and each run slower than all four would have been in sequence.
// The M12 resource lock
// (modules/M12-parallel-agent-ergonomics/reference/resource-lock/) is the
// practice Jig prescribes for exactly this; here Jig applies it to its own
// suite, so a run starts only while the machine has room for one more, and
// otherwise waits, saying what it waits on and who holds the lock.
//
// The reference script's environment applies (LOCK_NAME, LOCK_ROOT,
// LOCK_POLL, LOCK_SLOTS and the admission settings), with two defaults of
// this suite's own: LOCK_TIMEOUT is an hour rather than the reference's
// minute, because what a run waits for is another run of this suite, which
// takes minutes; and LOCK_RUN_COST, the load one run adds, grows with a
// scoped run's file count up to the suite's effective worker count (full
// suites keep the full worker count). The lock is bypassed in CI (CI=1 or CI=true), where a runner
// is already an isolated machine, and with RESOURCE_LOCK_BYPASS=1. Arguments
// are passed on to `bun test` after the fixed ones, so `bun run test
// ./website/` and the gate stage's `--path-ignore-patterns=…` work as they
// did.
// Every invocation writes a fresh JUnit report and runs M14's executed-test
// check, so every suite job and shard refuses a successful all-skipped run.
// On the nightly run, which names its known-failure baseline in the
// environment, the report is also classified against that baseline, and a run
// that failed on recorded tests alone passes (scripts/nightly/invocation.ts).
import { availableParallelism } from "node:os";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  opendirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { cli } from "../lib/cli.ts";
import { couldNotCheck } from "../lib/findings.ts";
import { withoutPassEnv } from "../lib/test-env.ts";
import { swallow } from "../plugin/shared/errors.ts";
import { main as withResourceLock } from "../plugin/shared/resource-lock.ts";
import { withoutLeakyGitEnv } from "../plugin/shared/guarded-git-spawn.ts";
import {
  checkReports,
  type Report,
  readReportInput,
} from "../modules/M14-testing-strategy/reference/tests-executed/check-tests-executed.ts";
import {
  BASELINE_ENV,
  capturedCommand,
  settle,
  withoutNightlyEnv,
} from "./nightly/invocation.ts";
import { readSummary } from "./nightly/classify.ts";
import { AUDIT_RESULTS_ENV } from "../tools/packages/audit-env.ts";
import {
  recordTestFailures,
  TEST_TIMEOUT_MS,
  withoutSelectionAuditEnv,
} from "./selection-audit/failure-record.ts";
import {
  checkTestDurations,
  keepMeasuredTimings,
  readTimings,
  shouldCheckDurations,
  withoutDurationEnv,
} from "./test-durations.ts";

/** A caller's argument this run cannot accept. */
class InputError extends Error {}

/** The fixed `bun test` arguments; the caller's extra ones follow them. */
export const TEST_ARGS = ["test", "--timeout", String(TEST_TIMEOUT_MS)];

/** How long one run waits for another worktree's run, in seconds. */
export const DEFAULT_LOCK_TIMEOUT = "3600";

/**
 * Optional per-file duration JSON path(s) (comma-separated) for balanced
 * sharding and scheduling. A sharded run refuses one it cannot read.
 */
export const TIMINGS_ENV = "JIG_TEST_TIMINGS";

/** Where to write how long each file of this run took, in the format of JIG_TEST_TIMINGS. */
export const MEASURED_TIMINGS_ENV = "JIG_TEST_MEASURED_TIMINGS";

/** Set to "1" alongside JIG_TEST_TIMINGS to write measured timings back to the first timings file. */
export const UPDATE_TIMINGS_ENV = "JIG_TEST_UPDATE_TIMINGS";

/** Optional path to copy the JUnit XML report to before the temp directory is removed. */
export const JUNIT_COPY_ENV = "JIG_TEST_JUNIT_COPY";

/** How many test files one run executes at once. */
export function workers(platform = process.platform): number {
  return platform === "win32" ? 1 : 4;
}

/**
 * Test files at which a scoped run takes its full worker lock share: the
 * share reaches the worker count at `max(FULL_COST_FILES, effectiveWorkers)`
 * files, so a host with more workers than this needs that many files.
 */
export const FULL_COST_FILES = 16;

/** A file name Bun discovers as a test. */
const TEST_FILE = /(?:\.(?:test|spec)|_(?:test|spec))\.(?:[cm]?[jt]s|[jt]sx)$/;

/**
 * `bun test` options whose next argument is their value. Options with an
 * optional value (`--bail[=n]`, `--parallel[=n]`) are absent: their value is
 * only ever attached with `=`, so the next argument is a separate option.
 */
const VALUE_OPTIONS = new Set([
  "-r",
  "-t",
  "--test-name-pattern",
  "--timeout",
  "--rerun-each",
  "--retry",
  "--reporter",
  "--reporter-outfile",
  "--reporter-junit-suites",
  "--coverage-reporter",
  "--coverage-dir",
  "--path-ignore-patterns",
  "--preload",
  "--tsconfig-override",
  "--define",
  "--loader",
  "--conditions",
  "--max-concurrency",
  "--parallel-delay",
  "--files-from",
  "--environment",
  "--globals",
  "--shard",
  "--seed",
  "--timings",
]);

/** One option `extra` carries, with its value when a following token is one. */
interface TestOption {
  name: string;
  value: string | undefined;
}

/**
 * `extra` split once into options and positional filters: a value-taking
 * option consumes its value, a bare `--parallel` consumes a numeric value, and
 * tokens after `--` are passthrough arguments.
 */
function parseTestArgs(extra: readonly string[]): {
  options: TestOption[];
  paths: string[];
} {
  const end = extra.indexOf("--");
  const tokens = end < 0 ? extra : extra.slice(0, end);
  const options: TestOption[] = [];
  const paths: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i] ?? "";
    if (token === "--parallel" && /^\d+$/.test(tokens[i + 1] ?? "")) {
      options.push({ name: token, value: tokens[++i] });
      continue;
    }
    if (VALUE_OPTIONS.has(token)) {
      options.push({ name: token, value: tokens[++i] });
      continue;
    }
    if (token.startsWith("-")) {
      const eq = token.indexOf("=");
      options.push(
        eq < 0
          ? { name: token, value: undefined }
          : { name: token.slice(0, eq), value: token.slice(eq + 1) },
      );
      continue;
    }
    paths.push(token);
  }
  return { options, paths };
}

const optionGiven = (options: readonly TestOption[], name: string): boolean =>
  options.some((option) => option.name === name);

/** The worker count `bun test` ends up with: the caller's own `--parallel`, else the default. */
export function effectiveWorkers(
  extra: readonly string[],
  platform = process.platform,
): number {
  let count = workers(platform);
  for (const option of parseTestArgs(extra).options) {
    if (option.name !== "--parallel") continue;
    // A bare `--parallel` asks for one worker per CPU core.
    const given = option.value ?? String(availableParallelism());
    if (/^\d+$/.test(given) && Number(given) > 0) count = Number(given);
  }
  return count;
}

/** The timing maps `env` names. */
const timingsPaths = (env: Record<string, string | undefined>): string[] =>
  (env[TIMINGS_ENV] ?? "")
    .split(",")
    .map((path) => path.trim())
    .filter(Boolean);

/**
 * Why a sharded run may not start: it was given a map it cannot read. The
 * other shards of its run are cut by that map, and Bun reads a missing one as
 * none, so this shard's files would no longer be the ones the others leave.
 */
export function unreadableTimings(
  extra: readonly string[],
  env: Record<string, string | undefined>,
): string | null {
  const { options } = parseTestArgs(extra);
  if (!optionGiven(options, "--shard")) return null;
  const given = options.filter(({ name }) => name === "--timings");
  const paths = given.length
    ? given.flatMap(({ value }) => value ?? [])
    : timingsPaths(env);
  for (const path of paths) {
    const read = readTimings(path);
    if ("problem" in read)
      return `the test timings at ${path} cannot be read (${read.problem}). The other shards of this run are cut by them, so running this one without could leave test files that no shard runs. Re-run all jobs of the workflow run, not only the failed ones.`;
  }
  return null;
}

/** `--timings` / `--update-timings` flags derived from `env` when not already set in `extra`. */
export function timingsArgs(
  extra: readonly string[],
  env: Record<string, string | undefined>,
): string[] {
  const { options } = parseTestArgs(extra);
  // Every shard would rewrite the timing input another shard reads, so an
  // explicit combination is refused rather than silently accepted.
  if (
    optionGiven(options, "--update-timings") &&
    optionGiven(options, "--shard")
  )
    throw new InputError(
      "bun run test refuses --update-timings with --shard: shards share the timing input",
    );
  const hasTimings = optionGiven(options, "--timings");
  const files = timingsPaths(env);
  const args: string[] = [];
  if (!hasTimings) for (const file of files) args.push(`--timings=${file}`);
  // A sharded run rewrites the timing input every invocation, so a later
  // shard would read one an earlier shard already changed: refuse the shared
  // in-place update instead.
  const update =
    env[UPDATE_TIMINGS_ENV] === "1" &&
    (hasTimings || files.length > 0) &&
    !optionGiven(options, "--update-timings") &&
    !optionGiven(options, "--shard");
  if (update) args.push("--update-timings");
  return args;
}

/** The command `bun run test [extra…]` runs under the lock. */
export function testCommand(
  extra: readonly string[],
  bun = process.execPath,
  platform = process.platform,
  env: Record<string, string | undefined> = {},
): string[] {
  const split = extra.indexOf("--");
  const options = split < 0 ? extra : extra.slice(0, split);
  const passthrough = split < 0 ? [] : extra.slice(split);
  return [
    bun,
    ...TEST_ARGS,
    `--parallel=${workers(platform)}`,
    ...timingsArgs(extra, env),
    ...options,
    ...passthrough,
  ];
}

/** Total shard count from `--shard=k/n` in `extra`, or 1 when unsharded. */
function shardTotal(options: readonly TestOption[]): number {
  for (const option of options) {
    if (option.name !== "--shard" || option.value === undefined) continue;
    const match = /^\d+\/([1-9]\d*)$/.exec(option.value);
    if (match) return Number(match[1]);
  }
  return 1;
}

function collectDirEntry(
  parent: string,
  entry: { name: string; isDirectory(): boolean; isFile(): boolean },
  pending: string[],
  seen: Set<string>,
): void {
  const full = join(parent, entry.name);
  if (entry.isDirectory()) pending.push(full);
  else if (entry.isFile() && TEST_FILE.test(entry.name)) seen.add(full);
}

function countDirTests(dir: string, seen: Set<string>, limit: number): void {
  const pending = [dir];
  while (pending.length > 0 && seen.size < limit) {
    const current = pending.pop() as string;
    const entries = opendirSync(current);
    try {
      for (
        let entry = entries.readSync();
        entry !== null && seen.size < limit;
        entry = entries.readSync()
      )
        collectDirEntry(current, entry, pending, seen);
    } finally {
      entries.closeSync();
    }
  }
}

/** Whether a filter names a path rather than a substring Bun matches anywhere. */
const pathFilter = (filter: string): boolean =>
  filter.includes("/") || filter.includes("\\") || filter.startsWith(".");

/**
 * Count test files targeted by explicit path filters up to `limit`, or `null`
 * for a full suite or a filter whose match count is unknown.
 */
function scopedFileCount(
  paths: readonly string[],
  cwd: string,
  limit: number,
): number | null {
  if (paths.length === 0) return null;
  // Bun treats only a path-like token as a path: a bare word matches every
  // test name or path that contains it, so a bare filter keeps the full
  // share even when a directory or file has that name.
  if (!paths.every(pathFilter)) return null;
  const seen = new Set<string>();
  for (const filter of paths) {
    const full = resolve(cwd, filter);
    try {
      const stat = statSync(full);
      if (stat.isFile()) seen.add(full);
      else if (stat.isDirectory()) countDirTests(full, seen, limit);
      else return null;
    } catch (error) {
      swallow(
        error,
        "test filter is not a readable path; fall back to full lock share",
      );
      return null;
    }
    if (seen.size >= limit) return seen.size;
  }
  return seen.size > 0 ? seen.size : null;
}

/**
 * The lock share one run claims: its full worker count for a full suite, or a
 * share growing with its scoped file count up to that ceiling.
 */
export function runCost(
  extra: readonly string[],
  platform = process.platform,
  cwd = process.cwd(),
  env: Record<string, string | undefined> = {},
): number {
  const { options, paths } = parseTestArgs(extra);
  const count = effectiveWorkers(extra, platform);
  const shards = shardTotal(options);
  // A sharded run that balances shards by recorded timings assigns files
  // unevenly, so its shard can hold more files than the average: keep the
  // full share rather than divide the count by the shard count.
  const timingBalanced =
    shards > 1 &&
    (optionGiven(options, "--timings") ||
      (env[TIMINGS_ENV]?.trim() ?? "") !== "");
  if (timingBalanced) return count;
  const limit = Math.max(FULL_COST_FILES, count) * shards;
  const files = scopedFileCount(paths, cwd, limit);
  if (files === null) return count;
  const effectiveFiles = Math.ceil(files / shards);
  return Math.min(
    count,
    effectiveFiles,
    (count * effectiveFiles) / FULL_COST_FILES,
  );
}

const inCi = (env: Record<string, string | undefined>): boolean =>
  env.CI === "1" || env.CI === "true";

/** Whether the lock bypasses admission, as it does in CI or when told to. */
const lockBypassed = (env: Record<string, string | undefined>): boolean =>
  inCi(env) || env.RESOURCE_LOCK_BYPASS === "1";

/** The lock's environment: the caller's, with this suite's default wait and run cost. */
export function lockEnv(
  env: NodeJS.ProcessEnv,
  platform = process.platform,
  extra: readonly string[] = [],
  cwd = process.cwd(),
): NodeJS.ProcessEnv {
  // A bypassed run takes no slot, so its file count would be walked for a
  // share nothing reads: keep the worker count instead.
  const cost = lockBypassed(env)
    ? effectiveWorkers(extra, platform)
    : runCost(extra, platform, cwd, env);
  const scrubbed = withoutSelectionAuditEnv(
    withoutLeakyGitEnv(
      withoutPassEnv(withoutDurationEnv(withoutNightlyEnv(env))),
    ),
  );
  // A test that starts a sharded run of its own must not cut it by this run's map.
  for (const name of [
    JUNIT_COPY_ENV,
    TIMINGS_ENV,
    UPDATE_TIMINGS_ENV,
    MEASURED_TIMINGS_ENV,
  ])
    delete scrubbed[name];
  return {
    // Scrub before Bun starts: its implicit child environment retains
    // startup values even after a test preload deletes process.env keys.
    ...scrubbed,
    // Bun's --parallel coordinator sets FORCE_COLOR=1 in workers when run on a
    // terminal unless NO_COLOR is set; default NO_COLOR so subprocess tests see
    // plain stdout/stderr instead of ANSI color escapes.
    NO_COLOR: env.NO_COLOR ?? "1",
    LOCK_TIMEOUT: env.LOCK_TIMEOUT || DEFAULT_LOCK_TIMEOUT,
    LOCK_RUN_COST: env.LOCK_RUN_COST || String(cost),
  };
}

/** `extra` split into options before `--` and passthrough arguments from it on. */
function splitArgs(extra: readonly string[]): {
  options: readonly string[];
  passthrough: readonly string[];
} {
  const split = extra.indexOf("--");
  return split < 0
    ? { options: extra, passthrough: [] }
    : { options: extra.slice(0, split), passthrough: extra.slice(split) };
}

/**
 * The selected test cases `parsed` skipped when it executed none, as their
 * count and the top-level suites that hold them, or null when the report ran
 * a case or skipped none.
 */
function allSkipped(
  parsed: Report,
): { skipped: number; suites: string[] } | null {
  if (parsed.executed || !parsed.skipped) return null;
  const suites = parsed.suites
    .filter((suite) => suite.depth === 0 && suite.skipped > 0)
    .map((suite) => suite.name);
  return suites.length ? { skipped: parsed.skipped, suites } : null;
}

/** Only explicit test files; name filters also report unselected cases as skipped. */
function localFileSelection(
  extra: readonly string[],
  nightly: boolean,
): boolean {
  const { options, paths } = parseTestArgs(extra);
  return (
    !nightly &&
    !inCi(process.env) &&
    paths.length > 0 &&
    paths.every((path) => TEST_FILE.test(path)) &&
    !["--shard", "--test-name-pattern", "-t"].some((name) =>
      optionGiven(options, name),
    )
  );
}

/**
 * The run's exit status: a failed suite or lock admission keeps its own
 * status, and a successful one still shows that it executed a test and, in
 * Linux CI, that no unbaselined file exceeded the duration cap. A targeted
 * run whose selected tests all skipped themselves leaves them to CI instead
 * of failing here; a full suite keeps refusing a run that executed nothing.
 */
function suiteStatus(
  status: number,
  report: string,
  nightly: boolean,
  targeted: boolean,
): number {
  const durations = shouldCheckDurations(
    process.env,
    process.platform,
    nightly,
  );
  if (status) {
    if (durations && existsSync(report))
      checkTestDurations({ reportPath: report });
    return status;
  }
  const input = readReportInput(report);
  const parsed = "report" in input ? input : null;
  const skipped = targeted && parsed ? allSkipped(parsed.report) : null;
  const checkDurations = () =>
    durations
      ? checkTestDurations({ reportPath: report, report: parsed?.junit })
      : 0;
  if (skipped) {
    const total = skipped.skipped;
    console.log(
      `tests-executed: targeted run: 0 of ${total} test case(s) executed (${total} skipped); left to CI: ${skipped.suites.join(" ")}`,
    );
    return checkDurations();
  }
  return checkReports([input]) || checkDurations();
}

/** The end of bun's output the capture script kept, or nothing when it never wrote it. */
function readTail(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    swallow(error, `${path} is unreadable; read as empty`);
    return "";
  }
}

if (import.meta.main)
  cli(async () => {
    const extra = process.argv.slice(2);
    const unreadable = unreadableTimings(extra, process.env);
    if (unreadable !== null) return couldNotCheck("test-timings", unreadable);
    // A fresh report per invocation cannot borrow another shard's results.
    // Keep it outside discovery and remove it even when the suite fails.
    const work = mkdtempSync(join(tmpdir(), "jig-test-report-"));
    const report = join(work, "junit.xml");
    const tail = join(work, "output-tail.txt");
    const nightly = Boolean(process.env[BASELINE_ENV]);
    try {
      const { options, passthrough } = splitArgs(extra);
      const command = testCommand(
        [
          ...options,
          "--reporter=junit",
          `--reporter-outfile=${report}`,
          ...passthrough,
        ],
        process.execPath,
        process.platform,
        process.env,
      );
      // The audit reads bun's closing summary too: a file that fails to load
      // is counted there and never appears in the JUnit report.
      const audited =
        !nightly && Boolean(process.env[AUDIT_RESULTS_ENV]?.trim());
      const ran = await withResourceLock(
        nightly || audited ? capturedCommand(command, tail) : command,
        lockEnv(process.env, process.platform, extra),
      );
      const status = nightly ? settle(ran, { report, tail }) : ran;
      if (!nightly && status !== 0)
        recordTestFailures(
          report,
          process.env,
          audited ? (readSummary(readTail(tail)) ?? null) : undefined,
          status,
        );
      return suiteStatus(
        status,
        report,
        nightly,
        localFileSelection(extra, nightly),
      );
    } finally {
      const copyTo = process.env[JUNIT_COPY_ENV]?.trim();
      if (copyTo && existsSync(report)) copyFileSync(report, copyTo);
      const timesTo = process.env[MEASURED_TIMINGS_ENV]?.trim();
      if (timesTo) keepMeasuredTimings(report, timesTo);
      rmSync(work, { recursive: true, force: true });
    }
  });
