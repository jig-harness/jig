// Scope: weekly replay of recent merged pull requests on main. For a bounded
// set of recent merged PR commits, recomputes each commit's narrowed CI
// selection using the current selection code and compares it against the
// completed full `gates.yml` run for that same commit, expecting no miss.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRecord } from "../../lib/record.ts";
import type { GhTransport } from "../../modules/M10-environments-deploy/reference/external-preconditions/deadline.ts";
import { swallow } from "../../plugin/shared/errors.ts";
import { git } from "../../tools/plugin/artifact.ts";
import { RUN_STATUSES } from "../nightly/results.ts";
import { code } from "../report-format.ts";
import {
  type AuditComparison,
  batchReadAtRev,
  compareSelection,
  type ComputedSelection,
  selectionForCommit,
} from "./compare.ts";
import {
  type AuditFailures,
  failedProducersFromRun,
  MAIN_PRODUCER_STEP,
  type PackageTaskFailure,
  producerEvidenceGaps,
  type ProducerMatcher,
  producerJobMatcher,
  readAuditFailures,
  type TestFailure,
} from "./records.ts";

/** One recent merged PR commit eligible for replay. */
export interface ReplayCandidate {
  sha: string;
  parent: string;
  subject: string;
}

/** Full-run evidence retrieved for a single historical commit on main. */
export interface FullRunOutcome {
  /** `error` means the lookup failed. `unknown` means the conclusion could not be classified. */
  status: "passed" | "failed" | "missing" | "error" | "unknown";
  runUrl?: string;
  /** What the GitHub API said when a lookup of the run or its artifacts failed. */
  error?: string;
  failures?: AuditFailures;
  /** True when the full run failed but uploaded no selection-audit artifacts (e.g. non-test check or pre-audit run). */
  noArtifacts?: boolean;
  /** Why the evidence is incomplete (conclusion, download, extraction, parse or producer gaps). */
  evidenceGaps?: string[];
}

export type FullRunFetcher = (sha: string) => FullRunOutcome;

/** Replay verdict for a single commit. */
export interface ReplayEntry {
  candidate: ReplayCandidate;
  selection: ComputedSelection;
  fullRun: FullRunOutcome;
  comparison?: AuditComparison;
}

/** A replayed commit whose full run could not be compared. */
export interface UnverifiedReplayEntry {
  candidate: ReplayCandidate;
  reason: string;
}

/** Aggregated result across all replayed commits. */
export interface WeeklyReplayResult {
  entries: ReplayEntry[];
  missedTests: Array<TestFailure & { commit: string }>;
  missedPackages: Array<PackageTaskFailure & { commit: string }>;
  /** Commits whose full run had no evidence to compare (missing run or no failure records). */
  unverified: UnverifiedReplayEntry[];
  hasMiss: boolean;
}

const RELEASE_COMMIT = /^chore\(release\):/;

/**
 * Pick up to `limit` recent merged PR commits reachable from `head` via
 * first-parent history, skipping automated release commits and root commits.
 */
export function selectReplayCommits(
  root: string,
  head = "HEAD",
  options: { limit?: number; lookback?: number } = {},
): ReplayCandidate[] {
  const limit = options.limit ?? 5;
  const lookback = options.lookback ?? 30;
  const raw = git(root, [
    "log",
    "--first-parent",
    `--max-count=${lookback}`,
    "--format=%H%x1f%P%x1f%s",
    head,
  ]);
  const selected: ReplayCandidate[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line) continue;
    const [sha, parents, ...rest] = line.split("\x1f");
    const parent = (parents ?? "").trim().split(/\s+/)[0];
    const subject = rest.join("\x1f");
    if (!sha || !parent || RELEASE_COMMIT.test(subject)) continue;
    selected.push({ sha, parent, subject });
    if (selected.length >= limit) break;
  }
  return selected;
}

/** Why a full run's status leaves nothing to compare, when it does. */
function statusReason(fullRun: FullRunOutcome): string | undefined {
  if (fullRun.status === "missing")
    return "no completed gates.yml push run on main was found";
  if (fullRun.status === "error")
    return `the full run could not be looked up: ${fullRun.error ?? "no detail"}`;
  if (fullRun.status === "unknown" && !fullRun.evidenceGaps?.length)
    return "the full run's conclusion could not be classified";
  if (fullRun.status === "failed" && !fullRun.failures)
    return "the full run failed with no failure records (artifacts missing or expired after 7 days)";
  return undefined;
}

/**
 * Why the evidence of a full run is incomplete, from what its records hold:
 * the one place that describes record contents, so a fetcher reports only
 * what its transport could not get.
 */
function recordReasons(failures: AuditFailures): string[] {
  const reasons = failures.unreadable.map(
    (name) => `failure record ${name} could not be read`,
  );
  for (const gap of failures.recordedGaps)
    reasons.push(`failure the records could not name: ${gap}`);
  if (
    failures.tests.length +
      failures.packages.length +
      failures.recordedGaps.length ===
    0
  )
    reasons.push("the full run's artifacts held no failure records");
  return reasons;
}

function unverifiedReasons(fullRun: FullRunOutcome): string[] {
  const reasons: string[] = [...(fullRun.evidenceGaps ?? [])];
  const status = statusReason(fullRun);
  if (status) reasons.unshift(status);
  if (fullRun.failures) {
    for (const reason of recordReasons(fullRun.failures))
      if (!reasons.includes(reason)) reasons.push(reason);
  }
  return reasons;
}

interface CandidateOutcome {
  comparison?: AuditComparison;
  missedTests: Array<TestFailure & { commit: string }>;
  missedPackages: Array<PackageTaskFailure & { commit: string }>;
  unverified?: UnverifiedReplayEntry;
}

function compareCandidate(
  candidate: ReplayCandidate,
  selection: ComputedSelection,
  fullRun: FullRunOutcome,
): CandidateOutcome {
  const reasons = unverifiedReasons(fullRun);
  const comparison =
    fullRun.status === "failed" && fullRun.failures
      ? compareSelection([selection], fullRun.failures)
      : undefined;
  return {
    ...(comparison ? { comparison } : {}),
    missedTests: (comparison?.missedTests ?? []).map((t) => ({
      ...t,
      commit: candidate.sha,
    })),
    missedPackages: (comparison?.missedPackages ?? []).map((p) => ({
      ...p,
      commit: candidate.sha,
    })),
    ...(reasons.length
      ? { unverified: { candidate, reason: reasons.join("; ") } }
      : {}),
  };
}

/**
 * Replay the current selection code for each `candidate` and compare with its
 * full-run outcome on the same commit.
 */
export function replayCommits(
  root: string,
  candidates: readonly ReplayCandidate[],
  fetchFullRun: FullRunFetcher,
  cachedSelections?: ReadonlyMap<string, ComputedSelection>,
): WeeklyReplayResult {
  const entries: ReplayEntry[] = [];
  const missedTests: Array<TestFailure & { commit: string }> = [];
  const missedPackages: Array<PackageTaskFailure & { commit: string }> = [];
  const unverified: UnverifiedReplayEntry[] = [];

  for (const candidate of candidates) {
    const selection =
      cachedSelections?.get(candidate.sha) ??
      selectionForCommit(root, candidate.sha, candidate.parent);
    const fullRun = fetchFullRun(candidate.sha);
    const outcome = compareCandidate(candidate, selection, fullRun);
    missedTests.push(...outcome.missedTests);
    missedPackages.push(...outcome.missedPackages);
    if (outcome.unverified) unverified.push(outcome.unverified);
    entries.push({
      candidate,
      selection,
      fullRun,
      ...(outcome.comparison ? { comparison: outcome.comparison } : {}),
    });
  }

  return {
    entries,
    missedTests,
    missedPackages,
    unverified,
    hasMiss: missedTests.length > 0 || missedPackages.length > 0,
  };
}

const API_DEADLINE_MS = 30_000;

const FULL_RUN_CONCLUSIONS = new Map<string, "passed" | "failed">([
  ["success", "passed"],
  ["failure", "failed"],
  ["cancelled", "failed"],
  ["timed_out", "failed"],
  ["action_required", "failed"],
  ["startup_failure", "failed"],
  ["stale", "failed"],
]);

interface WorkflowRunSummary {
  id: number;
  status: string;
  conclusion: string | null;
  html_url?: string;
  run_attempt?: number;
}

/** A completed run, whose conclusion `isRunSummary` has already required to be a string. */
type CompletedRunSummary = WorkflowRunSummary & { conclusion: string };

const isCompletedRun = (r: WorkflowRunSummary): r is CompletedRunSummary =>
  r.status === "completed";

export interface ArtifactSummary {
  id: number;
  name: string;
  expired?: boolean;
}

function parseJsonSafe(stdout: string): unknown {
  try {
    return JSON.parse(stdout);
  } catch (error) {
    swallow(error, "selection-audit: malformed JSON from GitHub API");
    return undefined;
  }
}

/** A lookup's answer, or the API error that kept it from answering. */
type Lookup<T> = { ok: true; value: T } | { ok: false; error: string };

/** The API's own words for a failed call, with the call named. */
function apiError(what: string, stderr: string): string {
  return `${what} failed: ${stderr.trim() || "no detail"}`;
}

/**
 * The array a listing response holds under `key`, or why the call gave none.
 * Every entry must be well formed and the listing complete (`total_count`
 * equal to what came back): a malformed or missing entry could hide the very
 * run or artifact the verdict depends on.
 */
function listing<T extends { id: number }>(
  what: string,
  res: ReturnType<GhTransport>,
  key: string,
  isEntry: (item: unknown) => item is T,
): Lookup<T[]> {
  if (!res.ok) return { ok: false, error: apiError(what, res.stderr) };
  const value = parseJsonSafe(res.stdout);
  const items = isRecord(value) ? value[key] : undefined;
  if (!isRecord(value) || !Array.isArray(items))
    return { ok: false, error: `${what} returned an unreadable response` };
  if (
    value.total_count !== items.length ||
    !items.every(isEntry) ||
    !hasDistinctIds(items)
  )
    return {
      ok: false,
      error: `${what} returned a malformed or incomplete listing`,
    };
  return { ok: true, value: items };
}

const isPositiveInteger = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n > 0;

/** True when no id repeats: a repeated entry fills the count a missing one leaves open. */
function hasDistinctIds<T extends { id: number }>(
  items: readonly T[],
): boolean {
  return new Set(items.map((item) => item.id)).size === items.length;
}

const isRunSummary = (r: unknown): r is WorkflowRunSummary =>
  isRecord(r) &&
  isPositiveInteger(r.id) &&
  typeof r.status === "string" &&
  RUN_STATUSES.has(r.status) &&
  (r.status === "completed"
    ? typeof r.conclusion === "string"
    : r.conclusion === null || typeof r.conclusion === "string") &&
  (r.run_attempt === undefined || isPositiveInteger(r.run_attempt));

const isArtifactSummary = (a: unknown): a is ArtifactSummary =>
  isRecord(a) &&
  isPositiveInteger(a.id) &&
  typeof a.name === "string" &&
  (a.expired === undefined || typeof a.expired === "boolean");

function latestCompletedRun(
  repository: string,
  sha: string,
  api: GhTransport,
): Lookup<CompletedRunSummary | undefined> {
  const what = `listing the gates.yml push runs for ${sha.slice(0, 12)}`;
  const res = api(
    [
      `repos/${repository}/actions/workflows/gates.yml/runs?head_sha=${encodeURIComponent(sha)}&event=push&branch=main&per_page=100`,
    ],
    API_DEADLINE_MS,
  );
  const list = listing(what, res, "workflow_runs", isRunSummary);
  if (!list.ok) return list;
  return {
    ok: true,
    value: list.value.filter(isCompletedRun).sort((a, b) => b.id - a.id)[0],
  };
}

function listAuditArtifacts(
  repository: string,
  runId: number,
  api: GhTransport,
): Lookup<ArtifactSummary[]> {
  const what = `listing the artifacts of run ${runId}`;
  const res = api(
    [`repos/${repository}/actions/runs/${runId}/artifacts?per_page=100`],
    API_DEADLINE_MS,
  );
  const list = listing(what, res, "artifacts", isArtifactSummary);
  if (!list.ok) return list;
  return {
    ok: true,
    value: list.value.filter(
      (a) =>
        a.name.startsWith("selection-audit-results-") && a.expired !== true,
    ),
  };
}

function extractZip(zipBytes: Uint8Array, destDir: string): boolean {
  const zipPath = join(destDir, `artifact-${crypto.randomUUID()}.zip`);
  writeFileSync(zipPath, zipBytes);
  const proc =
    process.platform === "win32"
      ? Bun.spawnSync([
          "pwsh",
          "-NoProfile",
          "-Command",
          `Expand-Archive -LiteralPath '${zipPath.replaceAll("'", "''")}' -DestinationPath '${destDir.replaceAll("'", "''")}' -Force`,
        ])
      : Bun.spawnSync(["unzip", "-oq", zipPath, "-d", destDir]);
  rmSync(zipPath, { force: true });
  return proc.exitCode === 0;
}

export interface DownloadedFailures {
  failures: AuditFailures;
  /** Why the downloaded evidence is incomplete; any entry keeps the run unverified. */
  gaps: string[];
}

/** Downloads and reads a run's failure-record artifacts. */
export type ArtifactDownloader = (
  repository: string,
  artifacts: readonly ArtifactSummary[],
  token: string,
) => DownloadedFailures;

const downloadRunFailures: ArtifactDownloader = (
  repository,
  artifacts,
  token,
) => {
  const work = mkdtempSync(join(tmpdir(), "jig-selection-replay-"));
  try {
    let extracted = 0;
    const gaps: string[] = [];
    for (const art of artifacts) {
      const dl = Bun.spawnSync(
        ["gh", "api", `repos/${repository}/actions/artifacts/${art.id}/zip`],
        {
          env: { ...process.env, GH_TOKEN: token },
          stdout: "pipe",
          stderr: "pipe",
          timeout: API_DEADLINE_MS,
        },
      );
      if (dl.exitCode !== 0 || dl.stdout.length === 0) {
        gaps.push(`artifact ${art.name} could not be downloaded`);
        continue;
      }
      if (!extractZip(new Uint8Array(dl.stdout), work)) {
        gaps.push(`artifact ${art.name} could not be extracted`);
        continue;
      }
      extracted++;
    }
    if (extracted === 0)
      return {
        failures: {
          tests: [],
          packages: [],
          unreadable: [],
          producers: [],
          recordedGaps: [],
        },
        gaps,
      };
    return { failures: readAuditFailures({ auditDir: work }), gaps };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
};

/**
 * Fetch the completed full `gates.yml` push run on `main` for a commit, and
 * download its `selection-audit-results-*` artifacts if that run failed.
 */
export function githubFullRunFetcher(
  repository: string,
  api: GhTransport,
  token: string,
  configuredProducer?: (sha: string) => ProducerMatcher | undefined,
  options: { download?: ArtifactDownloader } = {},
): FullRunFetcher {
  const download = options.download ?? downloadRunFailures;
  return (sha: string): FullRunOutcome => {
    const lookup = latestCompletedRun(repository, sha, api);
    if (!lookup.ok) return { status: "error", error: lookup.error };
    const completed = lookup.value;
    if (!completed) return { status: "missing" };
    const urlPart = completed.html_url ? { runUrl: completed.html_url } : {};
    const status = FULL_RUN_CONCLUSIONS.get(completed.conclusion);
    if (!status)
      return {
        status: "unknown",
        ...urlPart,
        evidenceGaps: [
          `full run ${completed.id} has an unrecognised conclusion ${code(JSON.stringify(completed.conclusion))}`,
        ],
      };
    if (status === "passed") return { status, ...urlPart };
    const listed = listAuditArtifacts(repository, completed.id, api);
    if (!listed.ok) return { status: "error", ...urlPart, error: listed.error };
    const artifacts = listed.value;
    if (!artifacts.length)
      return { status: "failed", ...urlPart, noArtifacts: true };
    const downloaded = download(repository, artifacts, token);
    const gaps = [...downloaded.gaps];
    const failed = failedProducersFromRun(
      repository,
      String(completed.id),
      String(completed.run_attempt ?? 1),
      api,
      API_DEADLINE_MS,
      MAIN_PRODUCER_STEP,
      configuredProducer?.(sha),
    );
    // The comparison describes what the records hold; this lists what the
    // job listing adds.
    gaps.push(
      ...producerEvidenceGaps(
        { ...downloaded.failures, recordedGaps: [] },
        failed,
        "the full run's ",
      ),
    );
    return {
      status: "failed",
      ...urlPart,
      failures: downloaded.failures,
      ...(gaps.length ? { evidenceGaps: gaps } : {}),
    };
  };
}

/**
 * A reader of the producer jobs a commit's own workflow definition names: the
 * workflow file at that commit, or undefined when the commit or the file
 * cannot be read, so a job renamed since is still named as it was then.
 */
export function producerJobsAtRevision(
  root: string,
  workflow: string,
  producerStep: string,
): (sha: string) => ProducerMatcher | undefined {
  return (sha) => {
    try {
      const text = batchReadAtRev(root, sha, [workflow]).get(workflow);
      return text === undefined
        ? undefined
        : producerJobMatcher(text, producerStep);
    } catch (error) {
      swallow(
        error,
        `${workflow} at ${sha} is unreadable; its producer jobs are unknown`,
      );
      return undefined;
    }
  };
}
