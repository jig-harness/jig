// Which red jobs of a gates run went red because their hosted runner was
// slow. A slow runner turns a whole shard red at once: many tests in unrelated
// files reach their limits, nothing else fails, and the shard takes about
// twice its usual time. All three must hold, so a flaky test, a wrong result
// and a shard at its normal speed stay red. Every value that cannot be read
// counts against the verdict.
import type { SelectionAuditRecord } from "../selection-audit/failure-record.ts";

/**
 * A slow runner's timeouts are in at least this many distinct test files, or
 * in two files with at least {@link MIN_TIMEOUTS_IN_TWO_FILES} between them.
 * One file never counts, since it can hang by itself.
 */
export const MIN_TIMEOUT_FILES = 3;
export const MIN_TIMEOUTS_IN_TWO_FILES = 5;
/** A slow runner's job takes at least this many times the median of its name. */
export const MIN_RATIO = 1.8;
/** A median of fewer green runs than this is no measure of a job's usual time. */
export const MIN_SAMPLES = 5;

/** The note's own job in gates.yml. */
export const NOTE_JOB = "slow runner note";
/** Jobs that only report or record what others found, so their result adds no failure. */
const REPORTING_JOBS = new Set([
  "gates",
  "selection audit",
  "refresh test timings",
  NOTE_JOB,
]);

/**
 * The jobs whose every failure is in their test records, each with its one
 * step that runs one `bun run test`. The checks, packages and formal-proofs
 * jobs also fail for reasons no test record shows (a finding, a shard
 * deadline, a proof), so a red one is never put down to its runner.
 */
export const TEST_JOBS: readonly { name: RegExp; step: string }[] = [
  {
    name: /^gates \(linux, tests [1-9]\d?\/[1-9]\d?\)$/,
    step: "Run gate set",
  },
  {
    name: /^drive-pr suite \(linux, [1-9]\d?\/[1-9]\d?\)$/,
    step: "Run this shard of the drive-pr suite",
  },
  { name: /^procedures suite \(linux\)$/, step: "Run the procedures suite" },
];

/** One job of the run, as GitHub's job listing gives it. */
export interface RunJob {
  id: number;
  name: string;
  completed: boolean;
  conclusion: string | undefined;
  /** From its start to its end; undefined when the listing gives no such time. */
  seconds: number | undefined;
  /**
   * The steps that neither passed nor were skipped, one without a readable
   * outcome included; undefined when the listing gives no steps.
   */
  badSteps: readonly string[] | undefined;
}

/** The median length in seconds of the green jobs of one name, when known. */
export type JobTimes = (name: string) => number | undefined;

export interface JobVerdict {
  id: number;
  name: string;
  slowRunner: boolean;
  /** Why the job is not a slow runner's; absent when it is. */
  reason?: string;
  seconds?: number;
  medianSeconds?: number;
  ratio?: number;
  timeouts?: number;
  files?: number;
}

export interface RunVerdict {
  /** Every red job is a slow runner's, there is one, and no job is unfinished. */
  rerun: boolean;
  /** The red jobs, those that only report left out. */
  jobs: JobVerdict[];
}

const GREEN = new Set(["success", "skipped", "neutral"]);

/** The middle of `values`, or undefined for fewer than {@link MIN_SAMPLES}. */
export function medianSeconds(values: readonly number[]): number | undefined {
  if (values.length < MIN_SAMPLES) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const upper = sorted[Math.floor(sorted.length / 2)] ?? Number.NaN;
  const lower = sorted[Math.ceil(sorted.length / 2) - 1] ?? Number.NaN;
  return (lower + upper) / 2;
}

/** The job's timeouts, or why its records show another failure or none. */
function timeoutsOf(
  job: RunJob,
  records: readonly SelectionAuditRecord[],
): { timeouts: number; files: number } | string {
  const own = records.filter((record) => record.job === job.name);
  if (!own.length) return "it left no failure record";
  if (own.some((r) => r.kind !== "test-failures" || r.gaps?.length))
    return "it failed beyond the tests it recorded";
  const tests = own.flatMap((record) => record.tests ?? []);
  if (tests.some((t) => t.timedOut !== true))
    return "a test failed for another reason than a timeout";
  return {
    timeouts: new Set(tests.map((t) => `${t.file}\0${t.name}`)).size,
    files: new Set(tests.map((t) => t.file)).size,
  };
}

/** Whether timeouts spread as a slow runner's do. */
const spread = ({ timeouts, files }: { timeouts: number; files: number }) =>
  files >= MIN_TIMEOUT_FILES ||
  (files === 2 && timeouts >= MIN_TIMEOUTS_IN_TWO_FILES);

function judge(
  job: RunJob,
  records: readonly SelectionAuditRecord[],
  median: JobTimes,
): JobVerdict {
  const not = (reason: string, seen: Partial<JobVerdict> = {}): JobVerdict => ({
    id: job.id,
    name: job.name,
    slowRunner: false,
    reason,
    ...seen,
  });
  const suite = TEST_JOBS.find(({ name }) => name.test(job.name));
  if (!suite) return not("its failures are not all in test records");
  if (
    job.conclusion !== "failure" ||
    job.badSteps?.length !== 1 ||
    job.badSteps[0] !== suite.step
  )
    return not("another step than its tests failed");
  const found = timeoutsOf(job, records);
  if (typeof found === "string") return not(found);
  if (!spread(found))
    return not(
      `${found.timeouts} timeout(s) in ${found.files} file(s), too few for a slow runner`,
      found,
    );
  const usual = median(job.name);
  if (!usual || !Number.isFinite(usual) || job.seconds === undefined)
    return not("its usual time or its own is unknown", found);
  const timed = {
    ...found,
    seconds: job.seconds,
    medianSeconds: usual,
    ratio: Math.round((job.seconds / usual) * 100) / 100,
  };
  if (job.seconds < MIN_RATIO * usual)
    return not(`it took ${timed.ratio} times its median`, timed);
  return { id: job.id, name: job.name, slowRunner: true, ...timed };
}

export function classifyRun(run: {
  jobs: readonly RunJob[];
  records: readonly SelectionAuditRecord[];
  median: JobTimes;
}): RunVerdict {
  const counted = run.jobs.filter((job) => !REPORTING_JOBS.has(job.name));
  const jobs = counted
    .filter((job) => job.completed && !GREEN.has(job.conclusion ?? ""))
    .map((job) => judge(job, run.records, run.median));
  return {
    rerun:
      jobs.length > 0 &&
      jobs.every((job) => job.slowRunner) &&
      counted.every((job) => job.completed),
    jobs,
  };
}
