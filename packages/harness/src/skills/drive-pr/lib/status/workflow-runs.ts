/**
 * The workflow runs behind a head's check runs. A check run reports one job;
 * cancelled checks are an absence of evidence: never a failure to repair and
 * never a pass. Every other unsuccessful job remains a failure, even in a
 * cancelled run, until a later completed run replaces that run.
 *
 * The check suite id links the two: every job of a run carries it, and the
 * jobs on a head's check-run list are the run's jobs, so reading them costs no
 * call per run. No reading here looks at a run's event: a head can carry
 * `pull_request` and `workflow_dispatch` runs of one workflow side by side.
 */

import { swallow } from "../../../../../../../plugin/shared/errors.ts";
import {
  failed,
  ok,
  type Outcome,
} from "../../../../../../../plugin/shared/outcome.ts";
import { forgeReadClass, type ForgeReadCode } from "../forge-read.ts";
import { type PagedRead, slurpPages } from "../paged-read.ts";
import { parseMs } from "../../../../../../../plugin/shared/time.ts";

export const PASSING_CONCLUSIONS = new Set(["success", "neutral", "skipped"]);

/**
 * A conclusion that reports what the code did. Everything else leaves the
 * question open: `skipped` says nothing ran, `cancelled` that it stopped, and
 * `startup_failure`, `action_required` and `stale` that it never got going.
 */
export const RESULT_CONCLUSIONS: ReadonlySet<string> = new Set([
  "success",
  "failure",
  "neutral",
  "timed_out",
]);

export interface WorkflowRun {
  id: number;
  workflowId: number;
  status: string;
  conclusion: string | null;
  checkSuiteId: number;
  /** When the run was created; a re-run replays the event of this moment. */
  createdAt: string;
  /** When its latest attempt started; a re-run moves this, not `createdAt`. */
  startedAt: string;
  /** Which attempt this is; a re-run raises it. */
  attempt: number;
  /** When the run last changed; for a completed run, about when it ended. */
  updatedAt?: string;
  /** The event that started it (`pull_request`, `push`, ...), when the forge names one. */
  event?: string;
}

/** What a check run has to say for its run to be read. */
export interface JobEvidence {
  /** A newer attempt's check id, when available. */
  id?: number;
  /** Check-run start, in either reader's field spelling. */
  started?: string | null;
  startedAt?: string | null;
  /** The check's name; absent when the reading does not need it. */
  name?: string;
  status: string;
  conclusion: string | null;
  /** The check suite of the run it belongs to; absent when it names none. */
  suiteId?: number | null;
}

/**
 * A failed run a repair pass is told about. `createdAt` says whether the CI
 * hold's label was on when it was created, which a re-run would replay.
 */
export interface FailedRun {
  /** Failing job names belonging to this run, linked through its check suite. */
  jobNames?: string[];
  id: number;
  createdAt: string;
  /** The run's own conclusion; `cancelled` says the run stopped before it finished. */
  conclusion?: string | null;
}

function parseWorkflowRun(raw: unknown): WorkflowRun | null {
  if (typeof raw !== "object" || raw === null) return null;
  const run = raw as Record<string, unknown>;
  const { id, workflow_id: workflowId, status, conclusion } = run;
  const { check_suite_id: checkSuiteId, created_at: createdAt } = run;
  if (
    typeof id !== "number" ||
    typeof workflowId !== "number" ||
    typeof status !== "string" ||
    (conclusion !== null && typeof conclusion !== "string") ||
    typeof checkSuiteId !== "number" ||
    typeof createdAt !== "string"
  )
    return null;
  const startedAt =
    typeof run.run_started_at === "string" ? run.run_started_at : createdAt;
  return {
    id,
    workflowId,
    status,
    conclusion,
    checkSuiteId,
    createdAt,
    startedAt,
    attempt: typeof run.run_attempt === "number" ? run.run_attempt : 1,
    ...(typeof run.updated_at === "string"
      ? { updatedAt: run.updated_at }
      : {}),
    ...(typeof run.event === "string" ? { event: run.event } : {}),
  };
}

/**
 * Every workflow run on `sha`, or how the read failed. `fresh` unless the
 * caller only observes (`paged-read.ts`): a CI-green proof, a hold release and
 * a re-run of cancelled jobs act on what GitHub says now.
 */
export async function readWorkflowRuns(
  owner: string,
  repo: string,
  sha: string,
  read: PagedRead = "fresh",
): Promise<Outcome<WorkflowRun[], ForgeReadCode>> {
  const r = await slurpPages(
    `repos/${owner}/${repo}/actions/runs?head_sha=${sha}&per_page=100`,
    read,
  );
  if (r.code !== 0)
    return failed(
      forgeReadClass(r),
      `gh api actions/runs exited ${r.code}: ${(r.stderrTail || r.stderr).trim().slice(-500)}`,
    );
  const malformed = failed(
    "malformed",
    "the workflow runs have an invalid shape",
  );
  try {
    const pages: unknown = JSON.parse(r.stdout);
    if (!Array.isArray(pages)) return malformed;
    const runs: WorkflowRun[] = [];
    for (const page of pages) {
      const list = (page as { workflow_runs?: unknown } | null)?.workflow_runs;
      if (!Array.isArray(list)) return malformed;
      for (const raw of list) {
        const run = parseWorkflowRun(raw);
        if (run === null) return malformed;
        runs.push(run);
      }
    }
    return ok(runs);
  } catch (err) {
    swallow(err, "the workflow runs are not JSON: read as unreadable");
    return failed("malformed", "the workflow runs are not JSON");
  }
}

/** Every workflow run on `sha`, or `null` when they cannot be read. */
export async function workflowRunsFor(
  owner: string,
  repo: string,
  sha: string,
  read: PagedRead = "fresh",
): Promise<WorkflowRun[] | null> {
  const runs = await readWorkflowRuns(owner, repo, sha, read);
  return runs.ok ? runs.value : null;
}

/**
 * The workflow runs a reading of `jobs` needs. Only a job that completed and
 * did not pass has anything to explain, so a healthy head spends no call on
 * them. `null` when they cannot be read: every reading below then treats the
 * check runs on their own, which keeps a cancelled check unknown and a failed
 * one failing.
 */
export async function workflowRunsBehind(
  owner: string,
  repo: string,
  sha: string,
  jobs: readonly JobEvidence[],
  read: PagedRead = "fresh",
): Promise<WorkflowRun[] | null> {
  const toExplain = jobs.some(
    (job) =>
      job.status === "completed" &&
      job.conclusion !== null &&
      !PASSING_CONCLUSIONS.has(job.conclusion),
  );
  return toExplain ? workflowRunsFor(owner, repo, sha, read) : [];
}

/** Options that narrow when a successful successor's skip may retire a cancelled job. */
export interface WithoutSupersededOptions {
  /**
   * Whether a successful successor's skip may replace a cancelled job. Default
   * `true`; pass `false` to inspect cancellations before skips can retire them.
   */
  allowSkipReplacement?: boolean;
  /**
   * Cancelled check-run ids that a successor's skip must not retire (e.g.
   * timed-out jobs or checks whose timeout annotations could not be read).
   */
  keepOnSkip?: ReadonlySet<number>;
  /**
   * Cancelled check-suite ids that a successor's skip must not retire (e.g.
   * runs cancelled after a standing recovery request).
   */
  keepSuitesOnSkip?: ReadonlySet<number>;
}

/**
 * Jobs belonging to `run`'s latest attempt. On attempt 1 every job in the check
 * suite belongs to the run; on a re-run (`attempt > 1`), GitHub retains earlier
 * attempts' check runs in the same suite, so only checks started at or after
 * the latest attempt's `startedAt` belong to it.
 */
function attemptJobsOf(
  run: WorkflowRun,
  jobs: readonly JobEvidence[],
): JobEvidence[] {
  const ofSuite = jobs.filter((other) => other.suiteId === run.checkSuiteId);
  if (run.attempt <= 1) return ofSuite;
  const floor = parseMs(run.startedAt);
  if (!Number.isFinite(floor)) return [];
  return ofSuite.filter((other) => {
    const started = parseMs(other.started ?? other.startedAt ?? "");
    return Number.isFinite(started) && started >= floor;
  });
}

/** Whether the run's latest attempt completed with a job that ran. */
function hasResult(run: WorkflowRun, jobs: readonly JobEvidence[]): boolean {
  return (
    concludedWithResult(run) &&
    attemptJobsOf(run, jobs).some(hasCompletedResult)
  );
}

function concludedWithResult(run: WorkflowRun): boolean {
  return (
    run.status === "completed" &&
    run.conclusion !== null &&
    RESULT_CONCLUSIONS.has(run.conclusion)
  );
}

/**
 * A result an earlier attempt left in the run's check suite, carried by a
 * partial re-run that did not repeat the job. It speaks about a cancelled run
 * only when its job started no earlier than that run (`since`).
 */
function isCarriedResult(job: JobEvidence, since: number): boolean {
  return (
    hasCompletedResult(job) &&
    parseMs(job.started ?? job.startedAt ?? "") >= since
  );
}

function hasCompletedResult(job: JobEvidence): boolean {
  return (
    job.status === "completed" &&
    job.conclusion !== null &&
    RESULT_CONCLUSIONS.has(job.conclusion)
  );
}

/** The runs that can answer a cancelled job, and when its own run started. */
interface Successors {
  /** The cancelled job's own run. */
  of: WorkflowRun;
  runs: readonly WorkflowRun[];
  /** A result carried from an earlier attempt counts from this time on. */
  since: number;
}

/**
 * The cancelled runs another run has replaced: a run of the same workflow on
 * this head, started no earlier, has completed with a result of its own.
 *
 * Started no earlier, because a passing run from BEFORE the cancellation says
 * nothing about it: that is the head of a CI hold, whose held run cancels
 * itself so that the required check blocks the merge beside the opening run's
 * green. Compared by start time rather than run id, because a concurrency
 * group can cancel the higher id in favour of a lower one started in the same
 * second, and the times have one-second precision. And the replacing run must
 * show a job that ran: a run that skipped everything, or never started any,
 * has not looked at the code. For a re-run that job is one of its latest
 * attempt, or one carried from an earlier attempt that itself started no
 * earlier than the cancelled run.
 */
function replacedSuites(
  jobs: readonly JobEvidence[],
  workflowRuns: readonly WorkflowRun[],
): Map<number, Successors> {
  const replaced = new Map<number, Successors>();
  for (const run of workflowRuns) {
    if (run.status !== "completed" || run.conclusion !== "cancelled") continue;
    const started = parseMs(run.startedAt);
    const successors = workflowRuns.filter(
      (other) =>
        other.id !== run.id &&
        other.workflowId === run.workflowId &&
        parseMs(other.startedAt) >= started &&
        (hasResult(other, jobs) ||
          (concludedWithResult(other) &&
            jobs.some(
              (job) =>
                job.suiteId === other.checkSuiteId &&
                isCarriedResult(job, started),
            ))),
    );
    if (successors.length > 0)
      replaced.set(run.checkSuiteId, {
        of: run,
        runs: successors,
        since: started,
      });
  }
  return replaced;
}

function keepsCancellationOnSkip(
  job: JobEvidence,
  opts: WithoutSupersededOptions | undefined,
): boolean {
  return (
    opts?.allowSkipReplacement === false ||
    (job.id !== undefined && opts?.keepOnSkip?.has(job.id) === true) ||
    (typeof job.suiteId === "number" &&
      opts?.keepSuitesOnSkip?.has(job.suiteId) === true)
  );
}

/**
 * Whether a replaced run's job stays as evidence. It goes when a successor
 * reports its name with a result, when a successful successor skips a
 * cancelled job (by exact name, or by expanding an unexpanded matrix template
 * whose literal parts match every skipped leg), or when no successor reports
 * the name at all, nor any name of its matrix (a check the later run does not
 * have). For a re-run successor (`attempt > 1`), a skip counts only from the
 * latest attempt; a result carried from an earlier attempt counts when its job
 * started no earlier than the cancelled run. Any other retained report still
 * marks the job as belonging to the workflow, so a partial re-run that omitted
 * it does not retire another run's cancellation. Skips, and a re-run's results,
 * must cover every same-named leg the cancelled run is known to have. A
 * successor that reports the name without a result (it skipped) answers nothing
 * for a failed job, when the successor run did not complete successfully (it
 * failed, was cancelled or never got going), or when `opts` holds the check out
 * of skip replacement, so the job stays unless another successor did supply a
 * result. A successor that reports a plain name only under prefix-extending
 * names (`tests (1/2)` or `tests (integration)` for `tests`) answers it only
 * when every one of them has a result: without an unexpanded template, a
 * separate job whose name merely extends this one's reads as a leg, so the
 * ambiguity keeps the check rather than passing it. Jobs that passed never
 * stay.
 */
function answeredBySkip(
  job: JobEvidence,
  successors: Successors,
  jobs: readonly JobEvidence[],
  opts?: WithoutSupersededOptions,
): boolean {
  const name = job.name;
  if (name === undefined) return false;
  if (job.conclusion !== null && PASSING_CONCLUSIONS.has(job.conclusion))
    return false;
  const skipAllowed =
    job.conclusion === "cancelled" && !keepsCancellationOnSkip(job, opts);
  // Judged within each successor: one successor's skipped report must not hide
  // the completed legs another successor ran.
  const legs = knownLegs(job, jobs, successors.of);
  let reported = false;
  for (const successor of successors.runs) {
    const reports = successorReports(
      successor,
      jobs,
      name,
      successor.checkSuiteId === job.suiteId,
    );
    if (reports === null) continue;
    reported = true;
    const canSkipReplace =
      skipAllowed &&
      successor.conclusion === "success" &&
      hasResult(successor, jobs);
    if (
      reportsAnswer(job, reports, canSkipReplace) &&
      coversEveryLeg(reports, legs, successors.since, successor)
    )
      return false;
  }
  return reported;
}

/** What one successor reports about a cancelled job's name, by attempt. */
interface SuccessorReports {
  latest: JobEvidence[];
  earlier: JobEvidence[];
  /** The reports carry the job's own name, not a leg's. */
  exact: boolean;
}

/** `null` when the successor does not report the name at all. */
function successorReports(
  successor: WorkflowRun,
  jobs: readonly JobEvidence[],
  name: string,
  sameRun: boolean,
): SuccessorReports | null {
  const attempt = attemptJobsOf(successor, jobs);
  const inAttempt = new Set(attempt);
  const retained = jobs.filter(
    (job) => job.suiteId === successor.checkSuiteId && !inAttempt.has(job),
  );
  const prefix = `${matrixTemplate(name)} (`;
  const matchers = [
    (job: JobEvidence) => job.name === name,
    (job: JobEvidence) => job.name?.startsWith(prefix) === true,
  ];
  for (const [index, matches] of matchers.entries()) {
    const latest = attempt.filter(matches);
    const earlier = retained.filter(matches);
    // A run's own retained reports include the job being judged, so only its
    // latest attempt can report the name.
    if (latest.length > 0 || (!sameRun && earlier.length > 0))
      return { latest, earlier, exact: index === 0 };
  }
  return null;
}

/** Whether each report of the latest attempt is a result or an allowed skip. */
function reportsAnswer(
  job: JobEvidence,
  { latest, exact }: SuccessorReports,
  canSkipReplace: boolean,
): boolean {
  return latest.every(
    (report) =>
      hasCompletedResult(report) ||
      (canSkipReplace && isSkipOf(job, report, exact)),
  );
}

/**
 * Whether the reports cover the cancelled job's `legs` and every report an
 * earlier attempt left. Check runs carry no leg identity, so legs that share a
 * name are told apart only by their number within one attempt: two attempts'
 * reports can be of one leg. A first attempt lists every leg it has, so its
 * results need no count; a partial re-run can leave some out.
 */
function coversEveryLeg(
  { latest, earlier }: SuccessorReports,
  legs: number,
  since: number,
  successor: WorkflowRun,
): boolean {
  const skips = !latest.every(hasCompletedResult);
  const repeated = new Set(latest.map((report) => report.name));
  const carried = earlier.filter(
    (report) =>
      isCarriedResult(report, since) &&
      // A repeated name leaves open which leg was repeated. Only a run that
      // succeeded shows that no leg was left without a pass.
      (!repeated.has(report.name) ||
        (successor.conclusion === "success" &&
          PASSING_CONCLUSIONS.has(report.conclusion ?? ""))),
  );
  const names = new Set(earlier.map((report) => report.name));
  const listed = skips ? latest.length : legsListed(latest, earlier);
  if ((skips || successor.attempt > 1) && listed < legs) return false;
  return [...names].every((name) => {
    const named = (report: JobEvidence) => report.name === name;
    return coversRetained(
      latest.filter(named),
      earlier.filter(named).length,
      carried.filter(named).length,
    );
  });
}

function isSkipOf(
  job: JobEvidence,
  report: JobEvidence,
  exact: boolean,
): boolean {
  return (
    report.status === "completed" &&
    report.conclusion === "skipped" &&
    (exact || matchesTemplate(job.name ?? "", report.name ?? ""))
  );
}

/**
 * How many legs with the job's name its own run is known to have. The larger
 * of its latest attempt and what earlier ones left counts, since a partial
 * re-run repeats only some of them.
 */
function knownLegs(
  job: JobEvidence,
  jobs: readonly JobEvidence[],
  run: WorkflowRun,
): number {
  const legs = jobs.filter(
    (other) => other.suiteId === job.suiteId && other.name === job.name,
  );
  const latest = attemptJobsOf(run, legs).length;
  return Math.max(latest, legs.length - latest);
}

/** For each name, the larger number of legs either side lists, added up. */
function legsListed(
  latest: readonly JobEvidence[],
  earlier: readonly JobEvidence[],
): number {
  const names = new Set([...latest, ...earlier].map((report) => report.name));
  let legs = 0;
  for (const name of names) {
    const named = (report: JobEvidence) => report.name === name;
    legs += Math.max(latest.filter(named).length, earlier.filter(named).length);
  }
  return legs;
}

/**
 * Whether one name's reports in the latest attempt cover those retained from
 * earlier attempts. A carried result answers for its own leg, but not beside a
 * skip of its name.
 */
function coversRetained(
  latest: readonly JobEvidence[],
  retained: number,
  carried: number,
): boolean {
  const owed = latest.every(hasCompletedResult) ? retained - carried : retained;
  return latest.length >= owed;
}

/**
 * Whether `candidate` matches an unexpanded GitHub Actions name template's
 * literal parts (outside `${{ … }}` expressions) in order. Returns `false`
 * when `template` contains no complete `${{ … }}` expression.
 */
function matchesTemplate(template: string, candidate: string): boolean {
  const parts: string[] = [];
  let start = 0;
  for (
    let i = template.indexOf("${{");
    i !== -1;
    i = template.indexOf("${{", start)
  ) {
    const end = expressionEnd(template, i + 3);
    if (end === -1) return false;
    parts.push(template.slice(start, i));
    start = end + 2;
  }
  if (parts.length === 0) return false;
  parts.push(template.slice(start));
  const head = parts[0] as string;
  const tail = parts[parts.length - 1] as string;
  if (
    candidate.length < head.length + tail.length ||
    !candidate.startsWith(head) ||
    !candidate.endsWith(tail)
  )
    return false;
  let cursor = head.length;
  const limit = candidate.length - tail.length;
  for (let i = 1; i < parts.length - 1; i++) {
    const middle = parts[i] as string;
    const found = candidate.indexOf(middle, cursor);
    if (found === -1 || found + middle.length > limit) return false;
    cursor = found + middle.length;
  }
  return true;
}

/**
 * The name a job's matrix legs extend with ` (<leg>)`: the job's own name, or,
 * for a template cancelled before its matrix expanded, that name less its
 * last parenthesised suffix, the one still holding a `${{ … }}` expression.
 */
function matrixTemplate(name: string): string {
  const leg = lastLegStart(name);
  return leg !== -1 && name.slice(leg).includes("${{")
    ? name.slice(0, leg)
    : name;
}

/**
 * The last top-level ` (` outside every `${{ … }}` expression, or -1: a
 * parenthesis nested inside a suffix does not start a new one, so the suffix
 * enclosing a nested literal group is the one found.
 */
function lastLegStart(name: string): number {
  let last = -1;
  let depth = 0;
  for (let i = 0; i < name.length; i++) {
    if (name.startsWith("${{", i)) {
      const end = expressionEnd(name, i + 3);
      if (end === -1) break;
      i = end + 1;
    } else if (name[i] === "(") {
      if (depth === 0 && name[i - 1] === " ") last = i - 1;
      depth++;
    } else if (name[i] === ")") depth = Math.max(0, depth - 1);
  }
  return last;
}

/** The first expression terminator outside a GitHub-expression string literal. */
function expressionEnd(name: string, from: number): number {
  let quoted = false;
  for (let i = from; i < name.length; i++) {
    if (name[i] === "'") {
      if (quoted && name[i + 1] === "'") {
        i++;
      } else {
        quoted = !quoted;
      }
    } else if (!quoted && name.startsWith("}}", i)) {
      return i;
    }
  }
  return -1;
}

/**
 * `jobs` less those of a cancelled run another run has replaced, whatever the
 * name: a run cancelled before its matrix expanded leaves a check named after
 * the unexpanded template, which no later run ever reports under that name.
 * An unsuccessful job stays when the replacing runs report its name only as
 * skipped, unless the job was cancelled and a successful replacing run skipped
 * it by design.
 */
export function withoutSuperseded<T extends JobEvidence>(
  jobs: readonly T[],
  workflowRuns: readonly WorkflowRun[] | null,
  opts?: WithoutSupersededOptions,
): T[] {
  if (workflowRuns === null) return [...jobs];
  const current = jobs.filter(
    (job) => !replacedAttempt(job, jobs, workflowRuns, opts),
  );
  const replaced = replacedSuites(current, workflowRuns);
  return current.filter((job) => {
    if (job.suiteId === undefined || job.suiteId === null) return true;
    const successors = replaced.get(job.suiteId);
    return (
      successors === undefined || answeredBySkip(job, successors, current, opts)
    );
  });
}

/**
 * The completed `cancelled` jobs in `jobs` that would be retired only because a
 * successful successor skipped them (or their unexpanded matrix template).
 */
export function skipRetiredCancelledJobs<T extends JobEvidence>(
  jobs: readonly T[],
  workflowRuns: readonly WorkflowRun[] | null,
): T[] {
  if (workflowRuns === null) return [];
  const withoutSkips = withoutSuperseded(jobs, workflowRuns, {
    allowSkipReplacement: false,
  });
  const withSkips = new Set(withoutSuperseded(jobs, workflowRuns));
  return withoutSkips.filter(
    (job) =>
      job.status === "completed" &&
      job.conclusion === "cancelled" &&
      !withSkips.has(job),
  );
}

/** A completed later attempt can expand a matrix without retaining its template name. */
function replacedAttempt(
  job: JobEvidence,
  jobs: readonly JobEvidence[],
  runs: readonly WorkflowRun[],
  opts?: WithoutSupersededOptions,
): boolean {
  if (job.conclusion !== "cancelled") return false;
  const run = runs.find((run) => run.checkSuiteId === job.suiteId);
  if (
    run === undefined ||
    run.attempt <= 1 ||
    run.status !== "completed" ||
    run.conclusion === null ||
    !RESULT_CONCLUSIONS.has(run.conclusion)
  )
    return false;
  const floor = parseMs(run.startedAt);
  const started = parseMs(job.started ?? job.startedAt ?? "");
  if (!Number.isFinite(started) || !Number.isFinite(floor) || started >= floor)
    return false;
  // Its own earlier results count whenever they started.
  const own = { of: run, runs: [run], since: Number.NEGATIVE_INFINITY };
  return hasResult(run, jobs) && !answeredBySkip(job, own, jobs, opts);
}

/**
 * `jobs` less the unsuccessful ones of a run being re-run: the re-run replaces
 * them, so until it completes they witness nothing.
 */
export function withoutRerunning<T extends JobEvidence>(
  jobs: readonly T[],
  workflowRuns: readonly WorkflowRun[] | null,
): T[] {
  const rerunning = rerunningSuites(workflowRuns);
  return jobs.filter(
    (job) =>
      job.suiteId === undefined ||
      job.suiteId === null ||
      !rerunning.has(job.suiteId) ||
      (job.conclusion !== null && PASSING_CONCLUSIONS.has(job.conclusion)),
  );
}

/**
 * A run being re-run still owes every unsuccessful job's result until it
 * completes. Another run's success cannot discharge that obligation: run
 * timestamps do not date jobs retained from an earlier attempt.
 */
export function rerunAwaitsResult(
  jobs: readonly JobEvidence[],
  workflowRuns: readonly WorkflowRun[] | null,
): boolean {
  return unreplacedRerunJobs(jobs, workflowRuns).length > 0;
}

/** The unsuccessful jobs whose own workflow run is still being re-run. */
export function unreplacedRerunJobs<T extends JobEvidence>(
  jobs: readonly T[],
  workflowRuns: readonly WorkflowRun[] | null,
): T[] {
  const kept = new Set(withoutRerunning(jobs, workflowRuns));
  return jobs.filter((job) => !kept.has(job));
}

/**
 * The check suites of the runs being re-run. A job of one that did not pass may
 * be the previous attempt's, about to be replaced, so it is waited for: a pass
 * that just re-ran the run must not read as having changed nothing.
 */
export function rerunningSuites(
  workflowRuns: readonly WorkflowRun[] | null,
): Set<number> {
  return new Set(
    (workflowRuns ?? [])
      .filter((run) => run.status !== "completed" && run.attempt > 1)
      .map((run) => run.checkSuiteId),
  );
}

/**
 * The workflow runs the failing `jobs` belong to, once each, oldest first.
 * `null` when the runs could not be read; a job from a check that is not a
 * workflow's has no run to name.
 */
export function failedRunsOf(
  jobs: readonly JobEvidence[],
  workflowRuns: readonly WorkflowRun[] | null,
): FailedRun[] | null {
  if (workflowRuns === null) return null;
  const suites = new Set(jobs.map((job) => job.suiteId));
  return workflowRuns
    .filter((run) => suites.has(run.checkSuiteId))
    .sort((a, b) => a.id - b.id)
    .map((run) => ({
      id: run.id,
      createdAt: run.createdAt,
      conclusion: run.conclusion,
      jobNames: jobs
        .filter((job) => job.suiteId === run.checkSuiteId)
        .map((job) => job.name ?? ""),
    }));
}
