// Scope: running the pinned Turborepo: the command line and environment (no
// remote cache, no telemetry, no update notice, no daemon, the platform in
// the cache key), the dry run that says which tasks it would run, the output
// lines that say which of them hit the cache, and the run summary file that
// says how each task ended.
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../../lib/record.ts";
import { swallow } from "../../plugin/shared/errors.ts";
import { TURBO_JSON } from "./boundaries.ts";
import { runRooted } from "./child.ts";
import type { EvidenceKey } from "./select.ts";

/** Turborepo could not plan the run or gave an answer the check cannot read. */
export class TurboError extends Error {
  override name = "TurboError";
}

/** The tasks the check runs, in the order turbo is given them. */
export const RUN_TASKS = [
  "generate",
  "typecheck",
  "build",
  "install-test",
  "replay",
];

/** The flag that points turbo at the configuration under packages/. */
const ROOT = `--root-turbo-json=${TURBO_JSON}`;

/** The turbo launcher the repository's install holds. */
export function turboCommand(root: string): string[] {
  return [
    process.execPath,
    join(root, "node_modules", "turbo", "bin", "turbo"),
  ];
}

/**
 * The environment for turbo: the caller's, less every variable turbo reads
 * to reach a remote cache, plus the switches that keep it local and quiet and
 * the platform the cache key must hold.
 */
export function turboEnv(
  base: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(base))
    if (value !== undefined && !/^(TURBO_|VERCEL_)/.test(name))
      env[name] = value;
  return {
    ...env,
    TURBO_TELEMETRY_DISABLED: "1",
    DO_NOT_TRACK: "1",
    TURBO_NO_UPDATE_NOTIFIER: "1",
    // The platform and the Bun running the tasks: the build and the tests run on it.
    JIG_PACKAGES_PLATFORM: `${process.platform}-${process.arch}-bun${Bun.version}`,
  };
}

function filters(packages: string[] | undefined): string[] {
  return (packages ?? []).map((name) => `--filter=${name}`);
}

/** A task turbo plans to run, with the task ids it depends on. */
export interface PlannedTask extends EvidenceKey {
  dependencies: string[];
}

/** The tasks turbo would run for these packages (all of them when undefined). */
export async function plannedTasks(
  root: string,
  packages: string[] | undefined,
): Promise<PlannedTask[]> {
  const done = await runRooted(
    [
      ...turboCommand(root),
      "run",
      ...RUN_TASKS,
      ROOT,
      "--dry=json",
      ...filters(packages),
    ],
    { cwd: root, env: turboEnv() },
  );
  const plan = parsePlan(done);
  return planTasks(plan);
}

function parsePlan(done: Awaited<ReturnType<typeof runRooted>>): unknown {
  if (done.timedOut)
    throw new TurboError(
      `turbo could not plan the run (did not finish within its time limit)`,
    );
  if (!done.reported)
    throw new TurboError(
      `turbo could not plan the run (no status, or output not read to its end): ${done.stderr.trim()}`,
    );
  if (done.code !== 0)
    throw new TurboError(
      `turbo could not plan the run (exited ${done.code}): ${done.stderr.trim()}`,
    );
  try {
    return JSON.parse(done.stdout);
  } catch (error) {
    throw new TurboError(
      `turbo's dry run is not JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function planTasks(plan: unknown): PlannedTask[] {
  if (!isRecord(plan) || !Array.isArray(plan.tasks))
    throw new TurboError("turbo's dry run has no task list");
  return plan.tasks.flatMap((t: unknown) =>
    isRecord(t) &&
    typeof t.package === "string" &&
    typeof t.task === "string" &&
    t.command !== "<NONEXISTENT>"
      ? [
          {
            package: t.package,
            task: t.task,
            dependencies: Array.isArray(t.dependencies)
              ? t.dependencies.filter((d) => typeof d === "string")
              : [],
          },
        ]
      : [],
  );
}

/** What a run did: turbo's exit status and, per task, whether its result came from the cache. */
export interface RunResult {
  status: number;
  /** `HIT`, `MISS` or `BYPASS` by `package#task`, as turbo's log lines say. */
  cache: Record<string, string>;
  /** What turbo printed (stdout then stderr). */
  output: string;
  /**
   * What each task that ran did, from the run summary turbo wrote for this
   * run; undefined when the summary was not asked for or could not be read.
   */
  executions?: TaskExecution[] | undefined;
}

/** A task turbo's run summary lists: turbo started it, however it ended. */
export interface TaskExecution extends EvidenceKey {
  /** Whether it exited non-zero or reported an error; undefined when the summary does not say. */
  failed: boolean | undefined;
}

/** Where turbo writes a run's summary when asked to. */
const summaryDirectory = (root: string): string => join(root, ".turbo", "runs");

function summaryFiles(root: string): string[] {
  const directory = summaryDirectory(root);
  if (!existsSync(directory)) return [];
  try {
    return readdirSync(directory).filter((name) => name.endsWith(".json"));
  } catch (error) {
    swallow(error, "turbo's run summaries cannot be listed");
    return [];
  }
}

/** How a summary's execution entry ended; undefined when it shows no result. */
function executionFailed(execution: unknown): boolean | undefined {
  if (!isRecord(execution)) return undefined;
  const { exitCode, error } = execution;
  const reported = error !== undefined && error !== null && error !== "";
  // An error in a shape turbo does not write is no result, whatever the code.
  if (reported) return typeof error === "string" ? true : undefined;
  return Number.isInteger(exitCode) ? exitCode !== 0 : undefined;
}

/**
 * The executions a run summary lists, or undefined when any entry names no
 * task: an unnamed one could be the very task that is missing.
 */
export function parseExecutions(summary: unknown): TaskExecution[] | undefined {
  if (!isRecord(summary) || !Array.isArray(summary.tasks)) return undefined;
  const executions: TaskExecution[] = [];
  for (const task of summary.tasks as unknown[]) {
    if (
      !isRecord(task) ||
      typeof task.package !== "string" ||
      typeof task.task !== "string"
    )
      return undefined;
    executions.push({
      package: task.package,
      task: task.task,
      failed: executionFailed(task.execution),
    });
  }
  return executions;
}

/**
 * The executions in the one run summary this run wrote (a file not among
 * `before`), which is then removed. No new file, several, or one that cannot
 * be read gives undefined: what the tasks did is then unknown.
 */
function readExecutions(
  root: string,
  before: ReadonlySet<string>,
): TaskExecution[] | undefined {
  const fresh = summaryFiles(root).filter((name) => !before.has(name));
  if (fresh.length !== 1) return undefined;
  const file = join(summaryDirectory(root), fresh[0] ?? "");
  try {
    return parseExecutions(JSON.parse(readFileSync(file, "utf8")));
  } catch (error) {
    swallow(
      error,
      "turbo's run summary is unreadable; what its tasks did is unknown",
    );
    return undefined;
  } finally {
    rmSync(file, { force: true });
  }
}

/** The cache line of each task in turbo's output (ANSI sequences stripped). */
export function parseCache(output: string): Record<string, string> {
  const statuses: Record<string, string> = {};
  for (const m of Bun.stripANSI(output).matchAll(
    /^(@?[\w./-]+):([\w-]+): cache (hit|miss|bypass)\b/gm,
  ))
    statuses[`${m[1]}#${m[2]}`] = (m[3] ?? "").toUpperCase();
  return statuses;
}

/**
 * The arguments of the run. `--continue` keeps a failing task from stopping
 * unrelated packages, so one failure does not report them as missing.
 */
export function runArguments(
  packages: string[] | undefined,
  options: { summarize?: boolean } = {},
): string[] {
  return [
    "run",
    ...RUN_TASKS,
    ROOT,
    "--continue",
    ...(options.summarize ? ["--summarize"] : []),
    ...filters(packages),
  ];
}

/**
 * Run the tasks for these packages (all when undefined). With `summarize`,
 * turbo also writes its run summary, which is read for `executions`.
 */
export async function runTasks(
  root: string,
  packages: string[] | undefined,
  options: { quiet?: boolean; summarize?: boolean } = {},
): Promise<RunResult> {
  const before = new Set(options.summarize ? summaryFiles(root) : []);
  const done = await runRooted(
    [...turboCommand(root), ...runArguments(packages, options)],
    { cwd: root, env: turboEnv() },
  );
  if (!options.quiet) process.stdout.write(done.output);
  // A run turbo did not finish (a signal, a timeout) has no status to report.
  if (done.timedOut)
    throw new TurboError(
      `turbo did not finish within its time limit: ${done.output.trim()}`,
    );
  if (!done.reported)
    throw new TurboError(
      `turbo ended without a status, or its output was not read to its end: ${done.output.trim()}`,
    );
  return {
    status: done.code,
    cache: parseCache(done.output),
    output: done.output,
    ...(options.summarize ? { executions: readExecutions(root, before) } : {}),
  };
}
