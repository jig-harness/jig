// Scope: CLI entrypoint for the CI selection audit on push to main and on the
// nightly run (including the weekly replay of recent merged pull requests).
// Reports only — never weakens or skips a gate.
//
// Usage:
//   bun scripts/selection-audit/audit.ts --mode main [--results <dir>] [--base <ref>] [--head <ref>] [--failed-job <name>] [--no-issue]
//   bun scripts/selection-audit/audit.ts --mode nightly [--nightly-results <dir>] [--results <dir>] [--since-hours <n>] [--window-base <ref>] [--weekly-replay | --no-weekly-replay] [--replay-count <n>] [--no-issue]
import { appendFileSync } from "node:fs";
import { cli, strictOptions } from "../../lib/cli.ts";
import { isRecord } from "../../lib/record.ts";
import { swallow } from "../../plugin/shared/errors.ts";
import {
  type GhTransport,
  ghProcess,
} from "../../modules/M10-environments-deploy/reference/external-preconditions/deadline.ts";
import { currentMs } from "../../plugin/shared/time.ts";
import {
  type CommitSelection,
  commitSubject,
  commitsInWindow,
  compareSelection,
  REPO_ROOT,
  resolveCommit,
  selectionForCommit,
} from "./compare.ts";
import {
  type AuditFailures,
  FAILED_JOBS_ENV,
  readAuditFailures,
} from "./records.ts";
import {
  type FullRunFetcher,
  githubFullRunFetcher,
  replayCommits,
  selectReplayCommits,
  type WeeklyReplayResult,
} from "./replay.ts";
import { buildAuditReport } from "./report.ts";
import {
  githubSelectionTracking,
  reconcileSelectionMissIssue,
  type SelectionTrackingPort,
  type SelectionTrackingResult,
} from "./tracking.ts";

const USAGE =
  "usage: bun scripts/selection-audit/audit.ts --mode <main|nightly> [--results <dir>] [--nightly-results <dir>] [--base <ref>] [--head <ref>] [--since-hours <n>] [--window-base <ref>] [--failed-job <name>] [--weekly-replay] [--no-weekly-replay] [--replay-count <n>] [--no-issue]";

/** Upstream jobs whose failure left no failure records for the audit. */
export { FAILED_JOBS_ENV };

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
  /** Reads the previous nightly run's head commit, when available. */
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
    (a, b) => a.localeCompare(b),
  );
}

function parseFailedJobsEnv(raw: string | undefined): string[] {
  return raw ? normalizeFailedJobs(raw.split(/\s+/)) : [];
}

/** The previous completed nightly run's head on main, or `undefined`. */
export function previousNightlyHead(
  repo: string,
  currentRunId: string | undefined,
  api: GhTransport,
  deadlineMs = 30_000,
): string | undefined {
  const res = api(
    [
      `repos/${repo}/actions/workflows/nightly.yml/runs?branch=main&status=completed&per_page=50`,
    ],
    deadlineMs,
  );
  if (!res.ok) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(res.stdout);
  } catch (error) {
    swallow(error, "selection-audit: malformed JSON from GitHub API");
    return undefined;
  }
  if (!isRecord(value) || !Array.isArray(value.workflow_runs)) return undefined;
  for (const run of value.workflow_runs) {
    if (
      !isRecord(run) ||
      typeof run.id !== "number" ||
      typeof run.head_sha !== "string" ||
      run.status !== "completed"
    )
      continue;
    if (currentRunId && String(run.id) === currentRunId) continue;
    return run.head_sha;
  }
  return undefined;
}

function resolveWindowBase(
  options: AuditRunOptions,
  env: Record<string, string | undefined>,
): string | undefined {
  if (options.mode !== "nightly") return undefined;
  if (options.windowBase) return options.windowBase;
  if (options.previousNightlyHeadFetcher)
    return options.previousNightlyHeadFetcher();
  const repo = env.GITHUB_REPOSITORY;
  const token = env.GH_TOKEN;
  if (!repo || !token) return undefined;
  return previousNightlyHead(
    repo,
    env.GITHUB_RUN_ID,
    ghProcess({ GH_TOKEN: token }),
  );
}

function collectCommitSelections(
  root: string,
  headRef: string,
  headSha: string,
  options: AuditRunOptions,
  windowBase: string | undefined,
): { commits: CommitSelection[]; skipped?: string } {
  if (options.mode === "main") {
    const baseRef = options.base ?? `${headRef}^1`;
    const baseSha = resolveCommit(root, baseRef);
    if (!baseSha)
      return { commits: [], skipped: `no parent commit ${baseRef}` };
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
    };
  }
  const timeWindow = {
    sinceHours: options.sinceHours ?? 24,
    ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
  };
  let windowCommits = windowBase
    ? commitsInWindow(root, headSha, {
        ...timeWindow,
        sinceCommit: windowBase,
      })
    : [];
  if (!windowCommits.length)
    windowCommits = commitsInWindow(root, headSha, timeWindow);
  return {
    commits: windowCommits.map((c) => ({
      sha: c.sha,
      base: c.parent,
      subject: c.subject,
      selection: selectionForCommit(root, c.sha, c.parent, {
        useWorktree: c.sha === headSha && headRef === "HEAD",
      }),
    })),
  };
}

function resolveFetcher(
  options: AuditRunOptions,
  env: Record<string, string | undefined>,
): FullRunFetcher {
  if (options.fullRunFetcher) return options.fullRunFetcher;
  const repo = env.GITHUB_REPOSITORY;
  const token = env.GH_TOKEN;
  if (repo && token)
    return githubFullRunFetcher(repo, ghProcess({ GH_TOKEN: token }), token);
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
  return replayCommits(root, candidates, resolveFetcher(options, env), cached);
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
): AuditRunOutput {
  return {
    hasMiss: false,
    skipped,
    elapsedMs: performance.now() - start,
    reportText: `## Selection audit (main): skipped\n\nCommit \`${headSha.slice(0, 12)}\` skipped (${skipped}).\n`,
    status: 0,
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

  const failedJobs = normalizeFailedJobs(
    options.failedJobs ?? parseFailedJobsEnv(env[FAILED_JOBS_ENV]),
  );
  const { commits, skipped } = collectCommitSelections(
    root,
    headRef,
    headSha,
    options,
    resolveWindowBase(options, env),
  );
  if (skipped) return skippedOutput(skipped, headSha, start);

  const failures = readFailuresForAudit(options);
  const comparison = compareSelection(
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
  const runUrl = buildRunUrl(env);
  const report = buildAuditReport({
    mode: options.mode,
    ...(runUrl ? { runUrl } : {}),
    sha: headSha,
    elapsedMs,
    commits,
    comparison,
    unreadable: failures.unreadable,
    ...(failedJobs.length ? { failedJobs } : {}),
    ...(weeklyReplay ? { weeklyReplay } : {}),
  });
  const tracked = report.hasMiss
    ? await maybeReconcileIssue(report.text, options, env)
    : undefined;
  const unreadable = failures.unreadable.length > 0;
  return {
    hasMiss: report.hasMiss,
    ...(report.unverified ? { unverified: true } : {}),
    elapsedMs,
    reportText: report.text,
    ...(tracked ? { trackingAction: tracked.action } : {}),
    ...(tracked?.issue ? { trackingIssueId: tracked.issue.id } : {}),
    status: unreadable || report.unverified ? 1 : 0,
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
}

async function main(): Promise<number> {
  const result = await runSelectionAudit(parseCliArgs(process.argv.slice(2)));
  emitOutput(result);
  return result.status;
}

if (import.meta.main) cli(main);
