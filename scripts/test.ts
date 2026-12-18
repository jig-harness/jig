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
// takes minutes; and LOCK_RUN_COST, the load one run adds, is the suite's
// effective worker count. The lock is bypassed in CI (CI=1 or CI=true), where a runner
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
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cli } from "../lib/cli.ts";
import { main as withResourceLock } from "../plugin/shared/resource-lock.ts";
import { withoutLeakyGitEnv } from "../plugin/shared/guarded-git-spawn.ts";
import { checkTestsExecuted } from "../modules/M14-testing-strategy/reference/tests-executed/check-tests-executed.ts";
import {
  BASELINE_ENV,
  capturedCommand,
  settle,
  withoutNightlyEnv,
} from "./nightly/invocation.ts";
import {
  filterReadableTimings,
  inspectTimingsFile,
  writeTimingsAtomic,
} from "./test-timings.ts";
import {
  checkTestDurations,
  shouldCheckDurations,
  withoutDurationEnv,
} from "./test-durations.ts";

/** A caller's argument this run cannot accept. */
class InputError extends Error {}

/** The fixed `bun test` arguments; the caller's extra ones follow them. */
export const TEST_ARGS = ["test", "--timeout", "30000"];

/** How long one run waits for another worktree's run, in seconds. */
export const DEFAULT_LOCK_TIMEOUT = "3600";

/** Optional per-file duration JSON path(s) (comma-separated) for balanced sharding and scheduling. */
export const TIMINGS_ENV = "JIG_TEST_TIMINGS";

/** Set to "1" alongside JIG_TEST_TIMINGS to write measured timings back to the first timings file. */
export const UPDATE_TIMINGS_ENV = "JIG_TEST_UPDATE_TIMINGS";

/**
 * Optional output path for this invocation's measured per-file durations.
 * Safe with `--shard`: `scripts/test.ts` writes to a fresh file separate from
 * any shared `JIG_TEST_TIMINGS` input and publishes it only when the run passes.
 */
export const TIMINGS_OUT_ENV = "JIG_TEST_TIMINGS_OUT";

const TIMINGS_ENV_VARS = [TIMINGS_ENV, UPDATE_TIMINGS_ENV, TIMINGS_OUT_ENV];

/**
 * Whether `name` is one of the timing controls this runner reads, or a
 * variant of the shared input's name: a workflow step may set only the exact
 * variables its contract names.
 */
export function isTimingsEnv(name: string): boolean {
  return TIMINGS_ENV_VARS.includes(name) || name.startsWith(`${TIMINGS_ENV}_`);
}

/** The environment without the timing-capture variables, so nested fixture runs never inherit CI's paths. */
export function withoutTimingsEnv<T extends Record<string, string | undefined>>(
  env: T,
): T {
  const clean = { ...env };
  for (const name of TIMINGS_ENV_VARS) delete clean[name];
  return clean;
}

/** How many test files one run executes at once. */
export function workers(platform = process.platform): number {
  return platform === "win32" ? 1 : 4;
}

/**
 * `bun test` options whose next argument is their value. Options with an
 * optional value (`--bail[=n]`, `--parallel[=n]`) are absent: their value is
 * only ever attached with `=`, so the next argument is a separate option.
 */
const VALUE_OPTIONS = new Set([
  "-t",
  "--test-name-pattern",
  "--timeout",
  "--rerun-each",
  "--retry",
  "--reporter",
  "--reporter-outfile",
  "--coverage-reporter",
  "--coverage-dir",
  "--path-ignore-patterns",
  "--preload",
  "--tsconfig-override",
  "--define",
  "--loader",
  "--conditions",
  "--max-concurrency",
  "--shard",
  "--seed",
  "--timings",
]);

/** The worker count `bun test` ends up with: the caller's own `--parallel`, else the default. */
export function effectiveWorkers(
  extra: readonly string[],
  platform = process.platform,
): number {
  let count = workers(platform);
  // Options after `--` are passthrough arguments, and the token after a
  // value-taking option is its value, so neither is read as `--parallel`.
  const end = extra.indexOf("--");
  const options = end < 0 ? extra : extra.slice(0, end);
  options.forEach((arg, i) => {
    if (VALUE_OPTIONS.has(options[i - 1] ?? "")) return;
    // A bare `--parallel` asks for one worker per CPU core.
    const given =
      /^--parallel=(\d+)$/.exec(arg)?.[1] ??
      (arg === "--parallel"
        ? (/^\d+$/.exec(extra[i + 1] ?? "")?.[0] ??
          String(availableParallelism()))
        : undefined);
    if (given !== undefined && Number(given) > 0) count = Number(given);
  });
  return count;
}

/**
 * True when `options` carries `name` (`--name` or `--name=value`) as an option
 * of its own: a token consumed by a value-taking option is its value, not a flag.
 */
function optionGiven(options: readonly string[], name: string): boolean {
  return options.some(
    (arg, i) =>
      (arg === name || arg.startsWith(`${name}=`)) &&
      !VALUE_OPTIONS.has(options[i - 1] ?? ""),
  );
}

function splitTimingPaths(raw: string | undefined): string[] {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return [];
  return trimmed
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
}

function outTimingFlags(
  outFile: string,
  inputFiles: readonly string[],
  hasTimings: boolean,
): string[] {
  // Bun writes measured durations to the FIRST `--timings` file while still
  // reading every listed file for shard balancing, so putting the fresh
  // output path first keeps shared input maps strictly read-only.
  const extras = hasTimings
    ? []
    : inputFiles
        .filter((file) => file !== outFile)
        .map((file) => `--timings=${file}`);
  return [`--timings=${outFile}`, ...extras, "--update-timings"];
}

/** `--timings` / `--update-timings` flags derived from `env` when not already set in `extra`. */
export function timingsArgs(
  extra: readonly string[],
  env: Record<string, string | undefined>,
): string[] {
  const end = extra.indexOf("--");
  const options = end < 0 ? extra : extra.slice(0, end);
  const explicitUpdate = optionGiven(options, "--update-timings");
  const sharded = optionGiven(options, "--shard");
  // Every shard would rewrite the timing input another shard reads, so an
  // explicit combination is refused rather than silently accepted.
  if (explicitUpdate && sharded)
    throw new InputError(
      "bun run test refuses --update-timings with --shard: shards share the timing input",
    );
  const hasTimings = optionGiven(options, "--timings");
  const files = splitTimingPaths(env[TIMINGS_ENV]);
  const outFile = env[TIMINGS_OUT_ENV]?.trim() ?? "";
  if (outFile && !explicitUpdate)
    return outTimingFlags(outFile, files, hasTimings);
  const args = hasTimings ? [] : files.map((file) => `--timings=${file}`);
  // A sharded run rewrites the timing input every invocation, so a later
  // shard would read one an earlier shard already changed: refuse the shared
  // in-place update instead.
  const update =
    env[UPDATE_TIMINGS_ENV] === "1" &&
    (hasTimings || files.length > 0) &&
    !explicitUpdate &&
    !sharded;
  if (update) args.push("--update-timings");
  return args;
}

/**
 * Validate `JIG_TEST_TIMINGS` files before passing them to `bun test` (dropping
 * missing or corrupt maps so the run falls back to the default split) and route
 * `JIG_TEST_TIMINGS_OUT` through a fresh temporary file inside `workDir`.
 * Explicit `--timings` flags on the command line are the caller's own and pass
 * through unvalidated, so a malformed one still fails the run.
 */
export function prepareTimingsEnv(
  env: Record<string, string | undefined>,
  workDir: string,
  extra: readonly string[],
  warn: (message: string) => void = (message) => console.error(message),
): {
  env: Record<string, string | undefined>;
  tempOut?: string;
  destOut?: string;
} {
  const end = extra.indexOf("--");
  const options = end < 0 ? extra : extra.slice(0, end);
  const next: Record<string, string | undefined> = { ...env };
  const explicitUpdate = optionGiven(options, "--update-timings");
  const destOut = explicitUpdate
    ? undefined
    : env[TIMINGS_OUT_ENV]?.trim() || undefined;
  const inPlaceUpdate =
    !destOut &&
    !explicitUpdate &&
    env[UPDATE_TIMINGS_ENV] === "1" &&
    !optionGiven(options, "--shard");
  const paths = splitTimingPaths(env[TIMINGS_ENV]);
  if (paths.length) {
    const readable = filterReadableTimings(paths, {
      keepMissing: inPlaceUpdate,
      warn,
    });
    if (readable.length) next[TIMINGS_ENV] = readable.join(",");
    else delete next[TIMINGS_ENV];
  }
  if (!destOut) return { env: next };
  const tempOut = join(workDir, "timings-out.json");
  next[TIMINGS_OUT_ENV] = tempOut;
  return { env: next, tempOut, destOut };
}

function publishTimingsOut(
  tempOut: string,
  destOut: string,
  warn: (message: string) => void = (message) => console.error(message),
): void {
  const inspected = inspectTimingsFile(tempOut);
  if (!inspected.ok) {
    warn(`test timings: skipping invalid output (${inspected.reason})`);
    return;
  }
  try {
    writeTimingsAtomic(destOut, inspected.map);
  } catch (error: unknown) {
    warn(
      `test timings: failed to write ${destOut} (${error instanceof Error ? error.message : String(error)})`,
    );
  }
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

/** The lock's environment: the caller's, with this suite's default wait and run cost. */
export function lockEnv(
  env: NodeJS.ProcessEnv,
  platform = process.platform,
  extra: readonly string[] = [],
): NodeJS.ProcessEnv {
  return {
    // Scrub before Bun starts: its implicit child environment retains
    // startup values even after a test preload deletes process.env keys.
    ...withoutLeakyGitEnv(
      withoutDurationEnv(withoutNightlyEnv(withoutTimingsEnv(env))),
    ),
    LOCK_TIMEOUT: env.LOCK_TIMEOUT || DEFAULT_LOCK_TIMEOUT,
    LOCK_RUN_COST:
      env.LOCK_RUN_COST || String(effectiveWorkers(extra, platform)),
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
 * The run's exit status: a failed suite or lock admission keeps its own
 * status, and a successful one still shows that it executed a test and, in
 * Linux CI, that no unbaselined file exceeded the duration cap.
 */
function suiteStatus(status: number, report: string, nightly: boolean): number {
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
  return (
    checkTestsExecuted([report]) ||
    (durations ? checkTestDurations({ reportPath: report }) : 0)
  );
}

if (import.meta.main)
  cli(async () => {
    const extra = process.argv.slice(2);
    // A fresh report per invocation cannot borrow another shard's results.
    // Keep it outside discovery and remove it even when the suite fails.
    const work = mkdtempSync(join(tmpdir(), "jig-test-report-"));
    const report = join(work, "junit.xml");
    const tail = join(work, "output-tail.txt");
    const nightly = Boolean(process.env[BASELINE_ENV]);
    try {
      const { options, passthrough } = splitArgs(extra);
      const prepared = prepareTimingsEnv(process.env, work, extra);
      const command = testCommand(
        [
          ...options,
          "--reporter=junit",
          `--reporter-outfile=${report}`,
          ...passthrough,
        ],
        process.execPath,
        process.platform,
        prepared.env,
      );
      const ran = await withResourceLock(
        nightly ? capturedCommand(command, tail) : command,
        lockEnv(process.env, process.platform, extra),
      );
      const status = nightly ? settle(ran, { report, tail }) : ran;
      const exitCode = suiteStatus(status, report, nightly);
      if (exitCode === 0 && prepared.tempOut && prepared.destOut) {
        publishTimingsOut(prepared.tempOut, prepared.destOut);
      }
      return exitCode;
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
