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
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { cli } from "../lib/cli.ts";
import { swallow } from "../plugin/shared/errors.ts";
import { main as withResourceLock } from "../plugin/shared/resource-lock.ts";
import { withoutLeakyGitEnv } from "../plugin/shared/guarded-git-spawn.ts";
import { checkTestsExecuted } from "../modules/M14-testing-strategy/reference/tests-executed/check-tests-executed.ts";
import {
  BASELINE_ENV,
  capturedCommand,
  settle,
  withoutNightlyEnv,
} from "./nightly/invocation.ts";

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

/** How many test files one run executes at once. */
export function workers(platform = process.platform): number {
  return platform === "win32" ? 1 : 4;
}

/** Test files at or above which a scoped run takes its full worker lock share. */
export const FULL_COST_FILES = 16;

/** A file name Bun discovers as a test. */
const TEST_FILE = /(?:\.(?:test|spec)|_(?:test|spec))\.(?:[cm]?[jt]s|[jt]sx)$/;

/** Directories skipped when counting test files under a scoped directory. */
const IGNORED_DIRS = new Set([
  ".context",
  ".git",
  "dist",
  "fixture",
  "fixtures",
  "node_modules",
  "seeds",
]);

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

/** `--timings` / `--update-timings` flags derived from `env` when not already set in `extra`. */
export function timingsArgs(
  extra: readonly string[],
  env: Record<string, string | undefined>,
): string[] {
  const end = extra.indexOf("--");
  const options = end < 0 ? extra : extra.slice(0, end);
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
  const raw = env[TIMINGS_ENV]?.trim() ?? "";
  const files = raw
    ? raw
        .split(",")
        .map((p) => p.trim())
        .filter(Boolean)
    : [];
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

/** Positional path filters in `extra`, skipping flags and their values. */
function positionalPaths(extra: readonly string[]): string[] {
  const end = extra.indexOf("--");
  const options = end < 0 ? extra : extra.slice(0, end);
  const paths: string[] = [];
  for (let i = 0; i < options.length; i++) {
    const arg = options[i] ?? "";
    const prev = options[i - 1] ?? "";
    if (VALUE_OPTIONS.has(prev)) continue;
    if (prev === "--parallel" && /^\d+$/.test(arg)) continue;
    if (arg.startsWith("-")) continue;
    paths.push(arg);
  }
  return paths;
}

function parseShardCount(arg: string, next: string | undefined): number | null {
  if (arg.startsWith("--shard=")) {
    const match = /^--shard=\d+\/([1-9]\d*)$/.exec(arg);
    return match ? Number(match[1]) : null;
  }
  if (arg !== "--shard") return null;
  const match = /^\d+\/([1-9]\d*)$/.exec(next ?? "");
  return match ? Number(match[1]) : null;
}

/** Total shard count from `--shard=k/n` in `extra`, or 1 when unsharded. */
function shardTotal(extra: readonly string[]): number {
  const end = extra.indexOf("--");
  const options = end < 0 ? extra : extra.slice(0, end);
  for (let i = 0; i < options.length; i++) {
    if (VALUE_OPTIONS.has(options[i - 1] ?? "")) continue;
    const total = parseShardCount(options[i] ?? "", options[i + 1]);
    if (total !== null) return total;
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
  if (entry.isDirectory()) {
    if (!IGNORED_DIRS.has(entry.name)) pending.push(full);
    return;
  }
  if (entry.isFile() && TEST_FILE.test(entry.name)) seen.add(full);
}

function countDirTests(dir: string, seen: Set<string>, limit: number): void {
  const pending = [dir];
  while (pending.length > 0 && seen.size < limit) {
    const current = pending.pop() as string;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (seen.size >= limit) return;
      collectDirEntry(current, entry, pending, seen);
    }
  }
}

/**
 * Count test files targeted by explicit path filters up to `limit`, or `null`
 * for a full suite or a non-path filter whose match count is unknown.
 */
function scopedFileCount(
  extra: readonly string[],
  cwd: string,
  limit: number,
): number | null {
  const filters = positionalPaths(extra);
  if (filters.length === 0) return null;
  const seen = new Set<string>();
  for (const filter of filters) {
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
): number {
  const count = effectiveWorkers(extra, platform);
  const shards = shardTotal(extra);
  const limit = Math.max(FULL_COST_FILES, count) * shards;
  const files = scopedFileCount(extra, cwd, limit);
  if (files === null) return count;
  const effectiveFiles = Math.ceil(files / shards);
  return Math.min(
    count,
    effectiveFiles,
    (count * effectiveFiles) / FULL_COST_FILES,
  );
}

/** The lock's environment: the caller's, with this suite's default wait and run cost. */
export function lockEnv(
  env: NodeJS.ProcessEnv,
  platform = process.platform,
  extra: readonly string[] = [],
  cwd = process.cwd(),
): NodeJS.ProcessEnv {
  return {
    // Scrub before Bun starts: its implicit child environment retains
    // startup values even after a test preload deletes process.env keys.
    ...withoutLeakyGitEnv(withoutNightlyEnv(env)),
    LOCK_TIMEOUT: env.LOCK_TIMEOUT || DEFAULT_LOCK_TIMEOUT,
    LOCK_RUN_COST: env.LOCK_RUN_COST || String(runCost(extra, platform, cwd)),
  };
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
      const split = extra.indexOf("--");
      const options = split < 0 ? extra : extra.slice(0, split);
      const passthrough = split < 0 ? [] : extra.slice(split);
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
      const ran = await withResourceLock(
        nightly ? capturedCommand(command, tail) : command,
        lockEnv(process.env, process.platform, extra),
      );
      const status = nightly ? settle(ran, { report, tail }) : ran;
      // A failed suite or lock admission must keep its own status. A suite
      // that exits successfully still has to show that it executed a test.
      return status || checkTestsExecuted([report]);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
