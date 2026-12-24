// Names a gates run's red jobs that a slow hosted runner explains, and re-runs
// such a run's failed jobs once.
//
//   bun scripts/slow-runner/run.ts --mode note  --run <id> --results <dir> [--out <file>]
//   bun scripts/slow-runner/run.ts --mode rerun --run <id> --results <dir> [--dry-run]
//
// `note` runs inside the red run (gates.yml, `slow runner note`), so its
// summary, notice and verdict file stay on that run's page. `rerun` runs from
// main after the run ended (rerun-slow-runner.yml). It classifies again from
// GitHub's own job listing and never takes the verdict of the run's own code;
// it reads the failure records as data alone. A pull request's code writes its
// own records, so it can at most win its author one re-run.
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, posix } from "node:path";
import { cli, strictOptions } from "../../lib/cli.ts";
import { ghProcess } from "../../modules/M10-environments-deploy/reference/external-preconditions/deadline.ts";
import { swallow } from "../../plugin/shared/errors.ts";
import { cell, code } from "../report-format.ts";
import {
  normalizePath,
  type SelectionAuditRecord,
  type TestFailure,
} from "../selection-audit/failure-record.ts";
import { isAuditRecord } from "../selection-audit/records.ts";
import { classifyRun, type JobVerdict, type RunVerdict } from "./classify.ts";
import { type GatesRun, type GatesRuns, githubRuns } from "./github.ts";

const USAGE =
  "usage: bun scripts/slow-runner/run.ts --mode <note|rerun> --run <id> --results <dir> [--out <file>] [--dry-run]";

/** The command line or its environment cannot be used. */
class UsageError extends Error {}

/** A test file's one spelling, or undefined for no path inside the repository. */
function repositoryPath(file: string): string | undefined {
  const path = posix.normalize(normalizePath(file));
  return path === "." || path.startsWith("/") || /^\.\.(?:\/|$)/.test(path)
    ? undefined
    : path;
}

/** The record with its paths in one spelling, or undefined when it does not name the one job all of it belongs to. */
function ownRecord(value: unknown): SelectionAuditRecord | undefined {
  if (!isAuditRecord(value) || typeof value.job !== "string" || !value.job)
    return undefined;
  const tests: TestFailure[] = [];
  for (const failure of value.tests ?? []) {
    const file = repositoryPath(failure.file);
    if (!file || (failure.job ?? value.job) !== value.job) return undefined;
    tests.push({ ...failure, file });
  }
  return { ...value, tests };
}

/**
 * Every failure record under `dir`, each artifact in a folder of its own;
 * undefined when one cannot be read or credited to one job, since it could be
 * any job's.
 */
export function readRecords(dir: string): SelectionAuditRecord[] | undefined {
  if (!existsSync(dir)) return [];
  const records: SelectionAuditRecord[] = [];
  const files = readdirSync(dir, { recursive: true, encoding: "utf8" });
  for (const file of files.filter((name) => name.endsWith(".json"))) {
    try {
      const record = ownRecord(
        JSON.parse(readFileSync(join(dir, file), "utf8")),
      );
      if (!record) return undefined;
      records.push(record);
    } catch (error) {
      swallow(error, `slow-runner: ${file} is unreadable`);
      return undefined;
    }
  }
  return records;
}

export function classifyGatesRun(
  runs: GatesRuns,
  run: number,
  results: string,
): RunVerdict | undefined {
  const jobs = runs.jobs(run);
  const records = readRecords(results);
  if (!jobs || !records) return undefined;
  return classifyRun({ jobs, records, median: runs.timesBefore(run) });
}

/** Why a finished run may not be re-run, or undefined when it may. */
export function refusal(runs: GatesRuns, id: number): string | undefined {
  const run = runs.run(id);
  if (!run || run.id !== id) return "the run could not be read";
  if (run.path !== ".github/workflows/gates.yml") return "it is no gates run";
  if (run.attempt !== 1) return "it was run again already";
  if (run.status !== "completed" || run.conclusion !== "failure")
    return "it did not end red";
  if (run.message.startsWith("chore(release)"))
    return "its commit is a release, whose checks a person settles";
  if (run.event === "push")
    return run.branch === "main" ? undefined : "it is no push to main";
  if (run.event !== "pull_request") return "nothing pushed or proposed it";
  return isMirror(run) ? "it only mirrors another run" : superseded(runs, run);
}

/** The start of a label event's run name, which run-name in gates.yml writes. */
const isMirror = (run: GatesRun) => run.title.startsWith("gates mirror (");

/**
 * Whether the run may be stale: a re-run of it would check a head the pull
 * request has left. The listing has to show the run itself, linked to one pull
 * request, and no newer run that is, or may be, that pull request's.
 */
function superseded(runs: GatesRuns, run: GatesRun): string | undefined {
  const [pull] = run.pulls;
  if (pull === undefined || run.pulls.length !== 1)
    return "GitHub links it to no single pull request";
  const listed = runs.branchRuns(run.branch);
  if (!listed?.some((other) => other.id === run.id))
    return "the branch's runs could not be read";
  const newer = listed.filter((o) => o.id > run.id && !isMirror(o));
  return newer.some(({ pulls }) => !pulls.length || pulls.includes(pull))
    ? "a newer run of its pull request exists"
    : undefined;
}

const minutes = (seconds: number | undefined) =>
  seconds === undefined ? "?" : `${(seconds / 60).toFixed(1)} min`;

const evidence = (job: JobVerdict) =>
  `${job.ratio} times its median, ${job.timeouts} timeouts in ${job.files} files, nothing else failed`;

/** The note a run with a slow runner's shard carries. */
export function noteMarkdown(verdict: RunVerdict): string {
  const rows = verdict.jobs.map((job) =>
    job.slowRunner
      ? `| ${cell(code(job.name))} | slow runner | ${minutes(job.seconds)} (median ${minutes(job.medianSeconds)}) | ${evidence(job)} |`
      : `| ${cell(code(job.name))} | not the runner | ${minutes(job.seconds)} | ${cell(job.reason ?? "")} |`,
  );
  return [
    "### Slow runner",
    "",
    verdict.rerun
      ? "Every red job here fits a slow hosted runner. Its failed jobs may run again once on fresh runners, unless it is a release or a newer run replaced it; a real slowdown stays red there."
      : "A red job here fits a slow hosted runner, but not every red job does, so nothing runs again by itself.",
    "",
    "| Job | Verdict | Time | Why |",
    "|---|---|---|---|",
    ...rows,
    "",
  ].join("\n");
}

function summarize(text: string): void {
  console.log(text);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) appendFileSync(summary, `${text}\n`);
}

const sayUnread = () =>
  console.log(
    "slow-runner: the run's jobs or failure records could not be read, so no job is put down to its runner",
  );

export function note(
  runs: GatesRuns,
  run: number,
  results: string,
  out?: string,
): number {
  const verdict = classifyGatesRun(runs, run, results);
  if (!verdict) {
    sayUnread();
    return 0;
  }
  const slow = verdict.jobs.filter((job) => job.slowRunner);
  if (!slow.length) {
    for (const job of verdict.jobs)
      console.log(`slow-runner: not ${code(job.name)}: ${job.reason}`);
    return 0;
  }
  summarize(noteMarkdown(verdict));
  for (const job of slow)
    console.log(
      `::notice title=Slow runner::${job.name} took ${evidence(job)}`,
    );
  if (out) {
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify({ run, ...verdict }, null, 2)}\n`);
  }
  return 0;
}

export function rerun(
  runs: GatesRuns,
  run: number,
  results: string,
  dryRun = false,
): number {
  const verdict = classifyGatesRun(runs, run, results);
  if (!verdict) sayUnread();
  if (!verdict?.rerun) {
    console.log(`slow-runner: run ${run} is not re-run`);
    return 0;
  }
  // Last, so that a re-run started or a commit pushed meanwhile is seen.
  const why = refusal(runs, run);
  if (why) {
    summarize(`Run ${run} fits a slow runner but is not re-run: ${why}.`);
    return 0;
  }
  if (!dryRun && !runs.rerunFailed(run)) {
    summarize(`GitHub refused to re-run the failed jobs of run ${run}.`);
    return 1;
  }
  summarize(
    `${dryRun ? "Dry run, nothing started: would re-run" : "Re-ran"} the failed jobs of run ${run} once.\n\n${noteMarkdown(verdict)}`,
  );
  return 0;
}

/** A run ID as a plain positive number, or a usage error. */
function runId(raw: string | undefined): number {
  const run = /^[1-9]\d{0,15}$/.test(raw ?? "") ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(run))
    throw new UsageError(`--run is no run ID\n${USAGE}`);
  return run;
}

function main(): number {
  const { values } = strictOptions(
    {
      options: {
        mode: { type: "string" },
        run: { type: "string" },
        results: { type: "string" },
        out: { type: "string" },
        "dry-run": { type: "boolean" },
      },
    },
    USAGE,
  );
  const repo = process.env.GITHUB_REPOSITORY ?? "";
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !values.results)
    throw new UsageError(
      `GITHUB_REPOSITORY and --results are required\n${USAGE}`,
    );
  const token = process.env.GH_TOKEN;
  const runs = githubRuns(repo, ghProcess(token ? { GH_TOKEN: token } : {}));
  const run = runId(values.run);
  if (values.mode === "note")
    return note(runs, run, values.results, values.out);
  if (values.mode === "rerun")
    return rerun(runs, run, values.results, values["dry-run"]);
  throw new UsageError(USAGE);
}

if (import.meta.main) cli(main);
