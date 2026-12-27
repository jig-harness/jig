// What the slow-runner classifier reads of a gates run from GitHub, and its
// one write, the re-run. Every answer is checked before it is used; one that
// cannot be read is undefined, which the callers take as no slow runner.
import { isRecord } from "../../lib/record.ts";
import type { GhTransport } from "../../modules/M10-environments-deploy/reference/external-preconditions/deadline.ts";
import { swallow } from "../../plugin/shared/errors.ts";
import { parseRunJobList } from "../nightly/results.ts";
import { type JobTimes, medianSeconds, type RunJob } from "./classify.ts";

const REQUEST_MS = 30_000;
/**
 * How many green runs on main a job's usual time is read from: the last ones
 * before the run judged. A merge can move tests between shards, so later runs
 * under the same names may hold other work.
 */
const SAMPLE_RUNS = 12;
const GATES_RUNS = "actions/workflows/gates.yml/runs";
/** What is read of each listed run: a page of whole ones is larger than a child process's output may be. */
const RUN_FIELDS =
  "{workflow_runs: [.workflow_runs[] | {id, path, event, status, conclusion, run_attempt, head_branch, display_title, head_commit: {message: .head_commit.message}, pull_requests: [.pull_requests[] | {number}]}]}";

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
  /** The pull requests GitHub links the run to: none for a fork's. */
  pulls: number[];
}

export interface GatesRuns {
  run(id: number): GatesRun | undefined;
  /** The jobs of a run's first attempt. */
  jobs(id: number): RunJob[] | undefined;
  /** The usual times of jobs before the run `id`. */
  timesBefore(id: number): JobTimes;
  /** The runs of a pull request's branch, newest first. */
  branchRuns(branch: string): GatesRun[] | undefined;
  rerunFailed(id: number): boolean;
}

const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;
const id = (value: unknown): number | undefined =>
  Number.isSafeInteger(value) && Number(value) > 0 ? Number(value) : undefined;

function pullNumbers(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const numbers = value.map((pull) =>
    isRecord(pull) ? id(pull.number) : undefined,
  );
  return numbers.every((number) => number !== undefined) ? numbers : undefined;
}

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
    pulls: pullNumbers(value.pull_requests),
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
  return {
    id: Number(job.id),
    name: String(job.name),
    completed: job.status === "completed",
    conclusion: text(job.conclusion),
    seconds: secondsBetween(job.started_at, job.completed_at),
    badSteps: Array.isArray(job.steps)
      ? job.steps
          .filter(isRecord)
          .filter(
            ({ conclusion }) =>
              conclusion !== "success" && conclusion !== "skipped",
          )
          .map((step) => String(step.name))
      : undefined,
  };
}

export function githubRuns(repo: string, gh: GhTransport): GatesRuns {
  const read = (path: string, fields: string[] = []): string | undefined => {
    const answer = gh([...fields, `repos/${repo}/${path}`], REQUEST_MS);
    if (answer.ok) return answer.stdout;
    console.error(`slow-runner: could not read ${path}: ${answer.stderr}`);
    return undefined;
  };
  const json = (path: string, fields?: string[]): unknown => {
    const body = read(path, fields);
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
    const value = json(`${GATES_RUNS}?${query}`, ["--jq", RUN_FIELDS]);
    if (!isRecord(value) || !Array.isArray(value.workflow_runs))
      return undefined;
    const runs = value.workflow_runs.map(parseRun);
    return runs.every((run) => run !== undefined) ? runs : undefined;
  };
  // One listing that cannot be read leaves no usual time: the runs that could
  // be read may be the shorter ones.
  const greenBefore = (id: number): RunJob[] | undefined => {
    const lists = list("branch=main&event=push&status=success&per_page=100")
      ?.filter((run) => run.id < id)
      .sort((a, b) => b.id - a.id)
      .slice(0, SAMPLE_RUNS)
      .map((run) =>
        jobList(`actions/runs/${run.id}/jobs?filter=latest&per_page=100`),
      );
    return lists?.every((jobs) => jobs !== undefined)
      ? lists.flat().filter((job) => job.conclusion === "success")
      : undefined;
  };
  return {
    run: (run) => parseRun(json(`actions/runs/${run}`)),
    jobs: (run) => jobList(`actions/runs/${run}/attempts/1/jobs?per_page=100`),
    timesBefore(run) {
      let green: { jobs: RunJob[] | undefined } | undefined;
      return (name) => {
        green ??= { jobs: greenBefore(run) };
        const same = (green.jobs ?? []).filter((job) => job.name === name);
        return medianSeconds(
          same.flatMap(({ seconds }) =>
            seconds === undefined ? [] : [seconds],
          ),
        );
      };
    },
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
