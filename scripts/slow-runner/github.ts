// What the slow-runner classifier reads of a gates run from GitHub, and its
// one write, the re-run. Every answer is checked before it is used; one that
// cannot be read is undefined, which the callers take as no slow runner.
import { isRecord } from "../../lib/record.ts";
import type { GhTransport } from "../../modules/M10-environments-deploy/reference/external-preconditions/deadline.ts";
import { swallow } from "../../plugin/shared/errors.ts";
import { parseRunJobList } from "../nightly/results.ts";
import { type JobTimes, medianSeconds, type RunJob } from "./classify.ts";

const REQUEST_MS = 30_000;
/** The recent green runs on main a job's usual time is read from. */
const SAMPLE_RUNS = 12;
const GATES_RUNS = "actions/workflows/gates.yml/runs";

/** One gates run, reduced to what decides whether it may be re-run. */
export interface GatesRun {
  id: number;
  path: string;
  event: string;
  status: string;
  conclusion: string | null;
  attempt: number;
  branch: string;
  title: string;
  message: string;
}

export interface GatesRuns {
  run(id: number): GatesRun | undefined;
  /** The jobs of a run's first attempt. */
  jobs(id: number): RunJob[] | undefined;
  times: JobTimes;
  /** The runs of a pull request's branch, newest first. */
  branchRuns(branch: string): GatesRun[] | undefined;
  rerunFailed(id: number): boolean;
}

const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;
const id = (value: unknown): number | undefined =>
  Number.isSafeInteger(value) && Number(value) > 0 ? Number(value) : undefined;

function parseRun(value: unknown): GatesRun | undefined {
  if (!isRecord(value)) return undefined;
  const run = {
    id: id(value.id),
    attempt: id(value.run_attempt),
    path: text(value.path),
    event: text(value.event),
    status: text(value.status),
    branch: text(value.head_branch),
    title: text(value.display_title),
    message: isRecord(value.head_commit)
      ? text(value.head_commit.message)
      : undefined,
  };
  if (Object.values(run).some((field) => field === undefined)) return undefined;
  return { ...(run as GatesRun), conclusion: text(value.conclusion) ?? null };
}

/** Seconds between two of GitHub's timestamps, when both can be read. */
function secondsBetween(start: unknown, end: unknown): number | undefined {
  if (typeof start !== "string" || typeof end !== "string") return undefined;
  try {
    const seconds = Temporal.Instant.from(end)
      .since(Temporal.Instant.from(start))
      .total("seconds");
    return seconds > 0 ? seconds : undefined;
  } catch (error) {
    swallow(error, "slow-runner: a job's times are no timestamps");
    return undefined;
  }
}

function toJob(job: Record<string, unknown>): RunJob {
  const steps = Array.isArray(job.steps) ? job.steps.filter(isRecord) : [];
  return {
    id: Number(job.id),
    name: String(job.name),
    completed: job.status === "completed",
    conclusion: text(job.conclusion),
    seconds: secondsBetween(job.started_at, job.completed_at),
    failedSteps: steps.filter((step) => step.conclusion === "failure").length,
  };
}

export function githubRuns(repo: string, gh: GhTransport): GatesRuns {
  const read = (path: string): string | undefined => {
    const answer = gh([`repos/${repo}/${path}`], REQUEST_MS);
    if (answer.ok) return answer.stdout;
    console.error(`slow-runner: could not read ${path}: ${answer.stderr}`);
    return undefined;
  };
  const json = (path: string): unknown => {
    const body = read(path);
    if (body === undefined) return undefined;
    try {
      return JSON.parse(body);
    } catch (error) {
      swallow(error, `slow-runner: ${path} was not JSON`);
      return undefined;
    }
  };
  const jobList = (path: string): RunJob[] | undefined => {
    const body = read(path);
    const listed = body === undefined ? undefined : parseRunJobList(body);
    return listed?.ok ? listed.jobs.map(toJob) : undefined;
  };
  const list = (query: string): GatesRun[] | undefined => {
    const value = json(`${GATES_RUNS}?${query}`);
    if (!isRecord(value) || !Array.isArray(value.workflow_runs))
      return undefined;
    const runs = value.workflow_runs.map(parseRun);
    return runs.every((run) => run !== undefined) ? runs : undefined;
  };
  let green: RunJob[] | undefined;
  const greenJobs = (): RunJob[] => {
    green ??= (
      list(`branch=main&event=push&status=success&per_page=${SAMPLE_RUNS}`) ??
      []
    )
      .flatMap(
        (run) =>
          jobList(`actions/runs/${run.id}/jobs?filter=latest&per_page=100`) ??
          [],
      )
      .filter((job) => job.conclusion === "success");
    return green;
  };
  return {
    run: (run) => parseRun(json(`actions/runs/${run}`)),
    jobs: (run) => jobList(`actions/runs/${run}/attempts/1/jobs?per_page=100`),
    times: (name) =>
      medianSeconds(
        greenJobs().flatMap((job) =>
          job.name === name && job.seconds !== undefined ? [job.seconds] : [],
        ),
      ),
    branchRuns: (branch) =>
      list(
        `branch=${encodeURIComponent(branch)}&event=pull_request&per_page=100`,
      ),
    rerunFailed(run) {
      const path = `repos/${repo}/actions/runs/${run}/rerun-failed-jobs`;
      const answer = gh(["--method", "POST", path], REQUEST_MS);
      if (!answer.ok)
        console.error(
          `slow-runner: the re-run was refused: ${answer.stderr.trim()}`,
        );
      return answer.ok;
    },
  };
}
