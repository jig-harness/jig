// Scope: CLI entrypoint for the CI selection audit on push to main and on the
// nightly run (including the weekly replay of recent merged pull requests).
// Reports only — never weakens or skips a gate.
//
// Usage:
//   bun scripts/selection-audit/audit.ts --mode main [--results <dir>] [--base <ref>] [--head <ref>] [--failed-job <name>] [--no-issue]
//   bun scripts/selection-audit/audit.ts --mode nightly [--nightly-results <dir>] [--results <dir>] [--since-hours <n>] [--window-base <ref>] [--weekly-replay | --no-weekly-replay] [--replay-count <n>] [--no-issue]
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { cli, strictOptions } from "../../lib/cli.ts";
import { isRecord } from "../../lib/record.ts";
import { swallow } from "../../plugin/shared/errors.ts";
import {
  type GhTransport,
  ghProcess,
} from "../../modules/M10-environments-deploy/reference/external-preconditions/deadline.ts";
import { currentMs } from "../../plugin/shared/time.ts";
import {
  type AuditComparison,
  type CommitSelection,
  commitSubject,
  compareSelection,
  compareText,
  pathExistsAtRevision,
  REPO_ROOT,
  resolveCommit,
  selectionForCommit,
  windowCommits,
} from "./compare.ts";
import {
  type AuditFailures,
  configuredProducerJob,
  DOWNLOAD_ENV,
  FAILED_JOBS_ENV,
  type FailedProducers,
  failedProducersFromRun,
  MAIN_PRODUCER_STEP,
  NIGHTLY_PRODUCER_STEP,
  producerEvidenceGaps,
  readAuditFailures,
} from "./records.ts";
import {
  type FullRunFetcher,
  githubFullRunFetcher,
  producerJobsAtRevision,
  replayCommits,
  selectReplayCommits,
  type WeeklyReplayResult,
} from "./replay.ts";
import { type AuditReport, buildAuditReport } from "./report.ts";
import { parseRunJobList } from "../nightly/results.ts";
import { cell, code } from "../report-format.ts";
import {
  githubSelectionTracking,
  reconcileSelectionMissIssue,
  type SelectionTrackingPort,
  type SelectionTrackingResult,
} from "./tracking.ts";

const USAGE =
  "usage: bun scripts/selection-audit/audit.ts --mode <main|nightly> [--results <dir>] [--nightly-results <dir>] [--base <ref>] [--head <ref>] [--since-hours <n>] [--window-base <ref>] [--failed-job <name>] [--weekly-replay] [--no-weekly-replay] [--replay-count <n>] [--no-issue]";

/** Explicit failed producer names for local runs, and the download outcome. */
export { DOWNLOAD_ENV, FAILED_JOBS_ENV };

export class SelectionAuditError extends Error {}

export interface AuditRunOptions {
  root?: string;
  mode: "main" | "nightly";
  resultsDir?: string;
  nightlyResultsDir?: string;
  base?: string;
  head?: string;
  sinceHours?: number;
  weeklyReplay?: boolean;
  replayCount?: number;
  noIssue?: boolean;
  nowMs?: number;
  /** Upstream jobs that failed for this run (names, deduplicated). */
  failedJobs?: readonly string[];
  /** Commit before the nightly window starts (exclusive), from the previous nightly run. */
  windowBase?: string;
  /** Reads the previous nightly run's verified checkpoint head, when available. */
  previousNightlyHeadFetcher?: () => string | undefined;
  env?: Record<string, string | undefined>;
  trackingPort?: SelectionTrackingPort;
  fullRunFetcher?: FullRunFetcher;
}

export interface AuditRunOutput {
  hasMiss: boolean;
  /** Failed jobs produced no failure records, so the audit could not tell. */
  unverified?: boolean;
  skipped?: string;
  elapsedMs: number;
  reportText: string;
  trackingAction?: "created" | "commented" | "unchanged";
  trackingIssueId?: string;
  /** Native type or priority updates that failed on the tracking issue just created. */
  trackingWarnings?: string[];
  status: number;
}

/** Whether a nightly run should include the weekly replay (Sundays UTC: ISO dayOfWeek 7). */
export function isWeeklyReplayDay(nowMs: number = currentMs()): boolean {
  return (
    Temporal.Instant.fromEpochMilliseconds(
      Math.trunc(nowMs),
    ).toZonedDateTimeISO("UTC").dayOfWeek === 7
  );
}

const escapeData = (text: string) =>
  text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");

function normalizeFailedJobs(raw: readonly string[]): string[] {
  return [...new Set(raw.map((name) => name.trim()).filter(Boolean))].sort(
    compareText,
  );
}

function parseFailedJobsEnv(raw: string | undefined): string[] {
  return raw ? normalizeFailedJobs(raw.split(/\s+/)) : [];
}

/** The step name of the nightly's selection audit in `nightly.yml`. */
export const NIGHTLY_AUDIT_STEP = "Audit narrowed selection";

/** The previous nightly checkpoint: a completed audit with complete evidence. */
export interface NightlyCheckpoint {
  /**
   * Head of the most recent completed nightly run whose audit completed with
   * complete evidence, or of the newest run from before the audit existed
   * (every commit after it is unaudited, so it bounds the window).
   */
  head?: string;
  /** False when the previous runs could not be read, so no boundary can be trusted. */
  complete: boolean;
  reason?: string;
}

/**
 * How a completed nightly run's audit ended: `predates` is a run from before
 * the audit existed, so no audit could ever have covered its range.
 */
type AuditStepState = "verified" | "unverified" | "predates" | "error";

/** The audit's own script: a run whose revision lacks it cannot have audited. */
const AUDIT_SCRIPT_PATH = "scripts/selection-audit/audit.ts";

/**
 * Whether the audit script does not exist at `sha`, so the run began before
 * the audit did, however a workflow would invoke it. A revision that cannot
 * be read, or one the read could not finish within `timeoutMs`, is never
 * taken for one: the walk then keeps looking, and no unaudited range is left
 * out.
 */
export type PredatesAudit = (sha: string, timeoutMs: number) => boolean;

/** The check against the history of `root`, the checkout the audit window reads. */
export const gitPredatesAudit =
  (root: string): PredatesAudit =>
  (sha, timeoutMs) =>
    pathExistsAtRevision(root, sha, AUDIT_SCRIPT_PATH, timeoutMs) === false;

/**
 * Whether a job lists the audit step. Anything that is not a well-formed step
 * list is `unreadable`, never absence: unknown data is no evidence that no
 * audit ran.
 */
function auditStepListing(job: unknown): "present" | "absent" | "unreadable" {
  if (!isRecord(job) || !Array.isArray(job.steps)) return "unreadable";
  let present = false;
  for (const step of job.steps) {
    if (!isRecord(step) || typeof step.name !== "string") return "unreadable";
    if (step.name.startsWith(NIGHTLY_AUDIT_STEP)) present = true;
  }
  return present ? "present" : "absent";
}

const stepSucceeded = (job: unknown, prefix: string): boolean => {
  if (!isRecord(job) || !Array.isArray(job.steps)) return false;
  return job.steps.some(
    (step) =>
      isRecord(step) &&
      typeof step.name === "string" &&
      step.name.startsWith(prefix) &&
      step.conclusion === "success",
  );
};

/** How a completed nightly run's audit ended (verified means complete evidence). */
function runAuditVerified(
  reader: CheckpointReader,
  run: CompletedNightlyRun,
  deadlineMs: number,
): AuditStepState {
  const res = reader.api(
    [`repos/${reader.repo}/actions/runs/${run.id}/jobs?per_page=100`],
    deadlineMs,
  );
  if (!res.ok) return "error";
  const listed = parseRunJobList(res.stdout);
  if (!listed.ok) return "error";
  if (listed.jobs.some((job) => stepSucceeded(job, NIGHTLY_AUDIT_STEP)))
    return "verified";
  // A run with no audit step listed is either one that never reached its
  // report job (cancelled) or one from before the audit existed; only the
  // history at its head tells them apart.
  const listings = listed.jobs.map(auditStepListing);
  if (listings.includes("unreadable")) return "error";
  if (listings.includes("present")) return "unverified";
  const predates = reader.predatesAudit(run.head_sha, reader.left());
  // A read that outlived the deadline proves nothing.
  if (reader.left() < 1) return "error";
  return predates ? "predates" : "unverified";
}

type CompletedNightlyRun = { id: number; head_sha: string };

/** What reading previous nightly runs needs. */
interface CheckpointReader {
  repo: string;
  api: GhTransport;
  predatesAudit: PredatesAudit;
  left: () => number;
}

function isCompletedNightlyRun(run: unknown): run is CompletedNightlyRun {
  return (
    isRecord(run) &&
    typeof run.id === "number" &&
    typeof run.head_sha === "string" &&
    run.status === "completed"
  );
}

/** Runs read per page, and the most pages the checkpoint lookup reads. */
const NIGHTLY_RUN_PAGE_SIZE = 100;
const NIGHTLY_RUN_PAGES = 5;

interface PreviousNightlyRuns {
  runs: unknown[];
  total?: number;
}

/** The previous nightly runs on one page, or why they could not be read. */
function previousNightlyRuns(
  repo: string,
  api: GhTransport,
  deadlineMs: number,
  page: number,
): PreviousNightlyRuns | string {
  const res = api(
    [
      `repos/${repo}/actions/workflows/nightly.yml/runs?branch=main&status=completed&per_page=${NIGHTLY_RUN_PAGE_SIZE}&page=${page}`,
    ],
    deadlineMs,
  );
  if (!res.ok)
    return `the previous nightly runs could not be read: ${res.stderr.trim() || "no detail"}`;
  let value: unknown;
  try {
    value = JSON.parse(res.stdout);
  } catch (error) {
    swallow(error, "selection-audit: malformed JSON from GitHub API");
    return "the previous nightly runs were not JSON";
  }
  if (!isRecord(value) || !Array.isArray(value.workflow_runs))
    return "the previous nightly runs were malformed";
  return {
    runs: value.workflow_runs,
    ...(typeof value.total_count === "number"
      ? { total: value.total_count }
      : {}),
  };
}

/** The numeric current run id, when it names one. */
function currentNightlyRunId(
  currentRunId: string | undefined,
): number | undefined {
  return currentRunId !== undefined && /^[0-9]+$/.test(currentRunId)
    ? Number(currentRunId)
    : undefined;
}

/**
 * The checkpoint among one page of runs, or undefined to read the next page.
 * A run from before the audit existed ends the walk and is the checkpoint:
 * the audit has no history before it, and every commit after it is
 * unaudited. Without that anchor the first nights after rollout would read
 * every older run and never finish.
 */
function checkpointInNightlyRuns(
  reader: CheckpointReader,
  runs: readonly unknown[],
  currentId: number | undefined,
): NightlyCheckpoint | undefined {
  const { left } = reader;
  for (const run of runs) {
    if (!isCompletedNightlyRun(run))
      return { complete: false, reason: "a nightly run entry was malformed" };
    if (currentId !== undefined && run.id >= currentId) continue;
    if (left() < 1)
      return {
        complete: false,
        reason: `the audit outcome of nightly run ${run.id} could not be read within the deadline`,
      };
    const state = runAuditVerified(reader, run, left());
    if (state === "error")
      return {
        complete: false,
        reason: `the audit outcome of nightly run ${run.id} could not be read`,
      };
    if (state === "verified") return { head: run.head_sha, complete: true };
    // Every commit after the newest pre-audit run is unaudited, whether the
    // runs since then never ran, were cancelled or failed their audit.
    if (state === "predates") return { head: run.head_sha, complete: true };
  }
  return undefined;
}

/**
 * What the end of one listed page says about the walk: a complete or an
 * incomplete result when the listing stops here, `undefined` to read on.
 */
function nightlyListingEnd(
  listed: PreviousNightlyRuns,
  page: number,
): NightlyCheckpoint | undefined {
  const read = (page - 1) * NIGHTLY_RUN_PAGE_SIZE + listed.runs.length;
  const shortPage = listed.runs.length < NIGHTLY_RUN_PAGE_SIZE;
  const counted = listed.total !== undefined;
  const fewer = counted && read < (listed.total as number);
  if (fewer && shortPage)
    return {
      complete: false,
      reason: `the previous nightly runs ended at ${read} of ${listed.total}`,
    };
  if (shortPage || (counted && !fewer)) return { complete: true };
  if (page === NIGHTLY_RUN_PAGES)
    return {
      complete: false,
      reason: `the previous nightly runs beyond ${read} were not read`,
    };
  return undefined;
}

/**
 * The previous nightly run's head on main that recorded a completed audit
 * with complete evidence. A cancelled run (no report job), an unverified
 * audit, a run newer than the current run (an older run rerun after a newer
 * nightly completed), or a partial listing never becomes the checkpoint: the
 * walk skips back to the last verified run so no unaudited range is excluded.
 * The walk ends at the first run from before the audit existed, whose head
 * is the checkpoint (see `PredatesAudit`).
 */
export function previousNightlyHead(
  repo: string,
  currentRunId: string | undefined,
  api: GhTransport,
  deadlineMs = 30_000,
  predatesAudit: PredatesAudit = gitPredatesAudit(REPO_ROOT),
): NightlyCheckpoint {
  const due = performance.now() + deadlineMs;
  const left = () => Math.max(0, Math.floor(due - performance.now()));
  const reader: CheckpointReader = { repo, api, predatesAudit, left };
  const currentId = currentNightlyRunId(currentRunId);
  for (let page = 1; page <= NIGHTLY_RUN_PAGES; page++) {
    if (left() < 1)
      return {
        complete: false,
        reason:
          "the previous nightly runs could not be checked within the deadline",
      };
    const listed = previousNightlyRuns(repo, api, left(), page);
    if (typeof listed === "string") return { complete: false, reason: listed };
    const found = checkpointInNightlyRuns(reader, listed.runs, currentId);
    if (found !== undefined) return found;
    const ended = nightlyListingEnd(listed, page);
    if (ended !== undefined) return ended;
  }
  return { complete: true };
}

interface WindowBase {
  base?: string;
  gaps: string[];
}

function resolveWindowBase(
  options: AuditRunOptions,
  env: Record<string, string | undefined>,
  root: string,
): WindowBase {
  if (options.mode !== "nightly") return { gaps: [] };
  if (options.windowBase) return { base: options.windowBase, gaps: [] };
  if (options.previousNightlyHeadFetcher) {
    const base = options.previousNightlyHeadFetcher();
    return { ...(base ? { base } : {}), gaps: [] };
  }
  const repo = env.GITHUB_REPOSITORY;
  const token = env.GH_TOKEN;
  if (!repo || !token) return { gaps: [] };
  const checkpoint = previousNightlyHead(
    repo,
    env.GITHUB_RUN_ID,
    ghProcess({ GH_TOKEN: token }),
    undefined,
    gitPredatesAudit(root),
  );
  return {
    ...(checkpoint.head ? { base: checkpoint.head } : {}),
    gaps: checkpoint.complete
      ? []
      : [`previous nightly checkpoint: ${checkpoint.reason ?? "unavailable"}`],
  };
}

interface CollectedSelections {
  commits: CommitSelection[];
  skipped?: string;
  gaps: string[];
  /** Set when no commit was merged since the previous nightly checkpoint. */
  emptyWindow?: string;
}

function collectCommitSelections(
  root: string,
  headRef: string,
  headSha: string,
  options: AuditRunOptions,
  windowBase: WindowBase,
): CollectedSelections {
  if (options.mode === "main") {
    const baseRef = options.base ?? `${headRef}^1`;
    const baseSha = resolveCommit(root, baseRef);
    if (!baseSha)
      return {
        commits: [],
        skipped: `no parent commit ${baseRef}`,
        gaps: windowBase.gaps,
      };
    return {
      commits: [
        {
          sha: headSha,
          base: baseSha,
          subject: commitSubject(root, headSha),
          selection: selectionForCommit(root, headSha, baseSha, {
            useWorktree: headRef === "HEAD",
          }),
        },
      ],
      gaps: windowBase.gaps,
    };
  }
  const timeWindow = {
    sinceHours: options.sinceHours ?? 24,
    ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
  };
  const window = windowCommits(root, headSha, {
    ...timeWindow,
    ...(windowBase.base ? { sinceCommit: windowBase.base } : {}),
  });
  const gaps = [...windowBase.gaps, ...window.gaps];
  if (window.commits.length === 0 && windowBase.base !== undefined)
    return {
      commits: [],
      gaps,
      emptyWindow:
        "no commits were merged since the previous nightly checkpoint",
    };
  return {
    commits: window.commits.map((c) => ({
      sha: c.sha,
      base: c.parent,
      subject: c.subject,
      selection: selectionForCommit(root, c.sha, c.parent, {
        useWorktree: c.sha === headSha && headRef === "HEAD",
      }),
    })),
    gaps,
  };
}

function resolveFailedProducers(
  options: AuditRunOptions,
  root: string,
  env: Record<string, string | undefined>,
  mode: AuditRunOptions["mode"],
): FailedProducers {
  if (options.failedJobs)
    return { names: normalizeFailedJobs(options.failedJobs), complete: true };
  const repo = env.GITHUB_REPOSITORY;
  const run = env.GITHUB_RUN_ID;
  const token = env.GH_TOKEN;
  if (repo && run && token)
    return failedProducersFromRun(
      repo,
      run,
      env.GITHUB_RUN_ATTEMPT,
      ghProcess({ GH_TOKEN: token }),
      30_000,
      mode === "nightly" ? NIGHTLY_PRODUCER_STEP : MAIN_PRODUCER_STEP,
      configuredProducerJob(
        join(
          root,
          ".github/workflows",
          mode === "nightly" ? "nightly.yml" : "gates.yml",
        ),
        mode === "nightly" ? NIGHTLY_PRODUCER_STEP : MAIN_PRODUCER_STEP,
      ),
    );
  return { names: parseFailedJobsEnv(env[FAILED_JOBS_ENV]), complete: true };
}

function evidenceGaps(
  failures: AuditFailures,
  failed: FailedProducers,
  env: Record<string, string | undefined>,
): string[] {
  const gaps = producerEvidenceGaps(failures, failed, "the run's ");
  const download = env[DOWNLOAD_ENV]?.trim();
  if (download && download !== "success" && download !== "skipped")
    gaps.push(`the failure-record download ended ${download}`);
  return gaps;
}

function resolveFetcher(
  options: AuditRunOptions,
  root: string,
  env: Record<string, string | undefined>,
): FullRunFetcher {
  if (options.fullRunFetcher) return options.fullRunFetcher;
  const repo = env.GITHUB_REPOSITORY;
  const token = env.GH_TOKEN;
  if (repo && token)
    return githubFullRunFetcher(
      repo,
      ghProcess({ GH_TOKEN: token }),
      token,
      producerJobsAtRevision(
        root,
        ".github/workflows/gates.yml",
        MAIN_PRODUCER_STEP,
      ),
    );
  return () => ({ status: "missing" });
}

function maybeRunWeeklyReplay(
  root: string,
  headSha: string,
  commits: readonly CommitSelection[],
  options: AuditRunOptions,
  env: Record<string, string | undefined>,
): WeeklyReplayResult | undefined {
  const shouldReplay =
    options.mode === "nightly" &&
    (options.weeklyReplay === true ||
      (options.weeklyReplay !== false && isWeeklyReplayDay(options.nowMs)));
  if (!shouldReplay) return undefined;
  const candidates = selectReplayCommits(root, headSha, {
    limit: options.replayCount ?? 5,
  });
  const cached = new Map(commits.map((c) => [c.sha, c.selection]));
  return replayCommits(
    root,
    candidates,
    resolveFetcher(options, root, env),
    cached,
  );
}

async function maybeReconcileIssue(
  reportText: string,
  options: AuditRunOptions,
  env: Record<string, string | undefined>,
): Promise<SelectionTrackingResult | undefined> {
  if (options.noIssue) return undefined;
  let port = options.trackingPort;
  if (!port) {
    const repo = env.GITHUB_REPOSITORY;
    const token = env.GH_TOKEN;
    if (!repo || !token)
      throw new SelectionAuditError(
        "GH_TOKEN and GITHUB_REPOSITORY are required to report a selection miss to the tracking issue",
      );
    port = githubSelectionTracking(
      repo,
      "github-actions[bot]",
      ghProcess({ GH_TOKEN: token }),
    );
  }
  return reconcileSelectionMissIssue(port, {
    hasMiss: true,
    report: reportText,
  });
}

function buildRunUrl(
  env: Record<string, string | undefined>,
): string | undefined {
  if (!env.GITHUB_REPOSITORY || !env.GITHUB_RUN_ID) return undefined;
  return `${env.GITHUB_SERVER_URL ?? "https://github.com"}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
}

function skippedOutput(
  skipped: string,
  headSha: string,
  start: number,
  failures: AuditFailures,
  failed: FailedProducers,
  gaps: readonly string[],
): AuditRunOutput {
  const observed = failures.tests.length + failures.packages.length;
  const reasons = [...gaps];
  if (failures.unreadable.length)
    reasons.push(
      `unreadable failure record file(s): ${failures.unreadable.join(", ")}`,
    );
  if (observed > 0 || failed.names.length > 0)
    reasons.push(
      `observed ${observed} full-run failure(s) from failed job(s) ${failed.names.join(", ") || "unknown"}, but no base commit was resolved to compare them against`,
    );
  const unverified = reasons.length > 0;
  const headline = unverified
    ? "**UNVERIFIED** (the full-run evidence is incomplete)"
    : "no selection miss";
  const lines = [
    `## Selection audit (main): ${headline}`,
    "",
    `Commit ${code(headSha.slice(0, 12))} skipped (${cell(skipped)}).`,
  ];
  if (reasons.length)
    lines.push(
      "",
      "The full-run evidence is incomplete, so the audit cannot tell whether narrowed selection missed a failure:",
      "",
      ...reasons.map((reason) => `- ${cell(reason)}`),
    );
  return {
    hasMiss: false,
    skipped,
    ...(unverified ? { unverified: true } : {}),
    elapsedMs: performance.now() - start,
    reportText: `${lines.join("\n")}\n`,
    status: unverified ? 1 : 0,
  };
}

function readFailuresForAudit(options: AuditRunOptions): AuditFailures {
  return readAuditFailures({
    ...(options.resultsDir ? { auditDir: options.resultsDir } : {}),
    ...(options.nightlyResultsDir
      ? { nightlyDir: options.nightlyResultsDir }
      : {}),
  });
}

const EMPTY_COMPARISON: AuditComparison = {
  missedTests: [],
  missedPackages: [],
  coveredTests: [],
  coveredPackages: [],
  hasMiss: false,
};

/** The cumulative audit report for one run's collected evidence. */
function reportAudit(
  options: AuditRunOptions,
  env: Record<string, string | undefined>,
  input: {
    headSha: string;
    elapsedMs: number;
    commits: readonly CommitSelection[];
    comparison: AuditComparison;
    failures: AuditFailures;
    gaps: readonly string[];
    emptyWindow?: string;
    windowIncomplete: boolean;
    weeklyReplay?: WeeklyReplayResult;
  },
): AuditReport {
  const runUrl = buildRunUrl(env);
  return buildAuditReport({
    mode: options.mode,
    ...(runUrl ? { runUrl } : {}),
    sha: input.headSha,
    elapsedMs: input.elapsedMs,
    commits: input.commits,
    comparison: input.comparison,
    unreadable: input.failures.unreadable,
    ...(input.gaps.length ? { incomplete: input.gaps } : {}),
    ...(input.emptyWindow ? { emptyWindow: true } : {}),
    ...(input.windowIncomplete ? { windowIncomplete: true } : {}),
    ...(input.weeklyReplay ? { weeklyReplay: input.weeklyReplay } : {}),
  });
}

/** Run the selection audit in-process (injectable for tests). */
export async function runSelectionAudit(
  options: AuditRunOptions,
): Promise<AuditRunOutput> {
  const start = performance.now();
  const root = options.root ?? REPO_ROOT;
  const env = options.env ?? process.env;
  const headRef = options.head ?? "HEAD";
  const headSha = resolveCommit(root, headRef);
  if (!headSha)
    throw new SelectionAuditError(`cannot resolve head commit ${headRef}`);

  const failures = readFailuresForAudit(options);
  const failed = resolveFailedProducers(options, root, env, options.mode);
  const collected = collectCommitSelections(
    root,
    headRef,
    headSha,
    options,
    resolveWindowBase(options, env, root),
  );
  const { commits, skipped, gaps: selectionGaps, emptyWindow } = collected;
  const gaps = [...evidenceGaps(failures, failed, env), ...selectionGaps];
  if (skipped)
    return skippedOutput(skipped, headSha, start, failures, failed, gaps);

  const comparison = emptyWindow
    ? EMPTY_COMPARISON
    : compareSelection(
        commits.map((c) => c.selection),
        failures,
      );
  const weeklyReplay = maybeRunWeeklyReplay(
    root,
    headSha,
    commits,
    options,
    env,
  );
  const elapsedMs = performance.now() - start;
  const report = reportAudit(options, env, {
    headSha,
    elapsedMs,
    commits,
    comparison,
    failures,
    gaps,
    ...(emptyWindow ? { emptyWindow } : {}),
    windowIncomplete: options.mode === "nightly" && selectionGaps.length > 0,
    ...(weeklyReplay ? { weeklyReplay } : {}),
  });
  const tracked = report.hasMiss
    ? await maybeReconcileIssue(report.text, options, env)
    : undefined;
  return {
    hasMiss: report.hasMiss,
    ...(report.unverified ? { unverified: true } : {}),
    elapsedMs,
    reportText: report.text,
    ...(tracked ? { trackingAction: tracked.action } : {}),
    ...(tracked?.issue ? { trackingIssueId: tracked.issue.id } : {}),
    ...(tracked?.warnings ? { trackingWarnings: tracked.warnings } : {}),
    status: report.unverified ? 1 : 0,
  };
}

function parsePositiveInt(
  raw: string | undefined,
  name: string,
): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0)
    throw new SelectionAuditError(`${name} must be a positive integer`);
  return n;
}

function parseWeeklyReplayFlag(
  enabled: boolean | undefined,
  disabled: boolean | undefined,
): boolean | undefined {
  if (enabled && disabled)
    throw new SelectionAuditError(
      "choose at most one of --weekly-replay and --no-weekly-replay",
    );
  if (enabled) return true;
  if (disabled) return false;
  return undefined;
}

function parseCliArgs(args: string[]): AuditRunOptions {
  const { values } = strictOptions(
    {
      args,
      options: {
        mode: { type: "string" },
        results: { type: "string" },
        "nightly-results": { type: "string" },
        base: { type: "string" },
        head: { type: "string" },
        "since-hours": { type: "string" },
        "window-base": { type: "string" },
        "failed-job": { type: "string", multiple: true },
        "weekly-replay": { type: "boolean" },
        "no-weekly-replay": { type: "boolean" },
        "replay-count": { type: "string" },
        "no-issue": { type: "boolean" },
      },
    },
    USAGE,
  );
  if (values.mode !== "main" && values.mode !== "nightly")
    throw new SelectionAuditError("--mode must be 'main' or 'nightly'");
  const weeklyReplay = parseWeeklyReplayFlag(
    values["weekly-replay"],
    values["no-weekly-replay"],
  );
  const sinceHours = parsePositiveInt(values["since-hours"], "--since-hours");
  const replayCount = parsePositiveInt(
    values["replay-count"],
    "--replay-count",
  );
  return {
    mode: values.mode,
    ...(values.results ? { resultsDir: values.results } : {}),
    ...(values["nightly-results"]
      ? { nightlyResultsDir: values["nightly-results"] }
      : {}),
    ...(values.base ? { base: values.base } : {}),
    ...(values.head ? { head: values.head } : {}),
    ...(sinceHours !== undefined ? { sinceHours } : {}),
    ...(values["window-base"] ? { windowBase: values["window-base"] } : {}),
    ...(values["failed-job"]
      ? { failedJobs: normalizeFailedJobs(values["failed-job"]) }
      : {}),
    ...(weeklyReplay !== undefined ? { weeklyReplay } : {}),
    ...(replayCount !== undefined ? { replayCount } : {}),
    ...(values["no-issue"] ? { noIssue: true } : {}),
  };
}

function emitOutput(result: AuditRunOutput): void {
  console.log(result.reportText);
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${result.reportText}\n`);
  if (result.hasMiss && process.env.GITHUB_ACTIONS === "true") {
    console.log(
      `::warning title=selection-audit miss::${escapeData("Narrowed CI selection missed at least one failure in the full run; see the step summary and tracking issue.")}`,
    );
  }
  if (result.trackingAction) {
    console.log(
      `selection-audit tracking issue: ${result.trackingAction}${result.trackingIssueId ? ` #${result.trackingIssueId}` : ""}`,
    );
  }
  for (const warning of result.trackingWarnings ?? [])
    console.log(
      `::warning title=selection-audit tracking issue::${escapeData(warning)}`,
    );
}

async function main(): Promise<number> {
  const result = await runSelectionAudit(parseCliArgs(process.argv.slice(2)));
  emitOutput(result);
  return result.status;
}

if (import.meta.main) cli(main);
