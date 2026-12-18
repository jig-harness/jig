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
import {
  type AuditComparison,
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
  /** `error`: the lookup itself failed (see `error`), so the commit's run is unknown, not absent. */
  status: "passed" | "failed" | "missing" | "error";
  runUrl?: string;
  /** What the GitHub API said when a lookup of the run or its artifacts failed. */
  error?: string;
  failures?: AuditFailures;
  /** True when the full run failed but uploaded no selection-audit artifacts (e.g. non-test check or pre-audit run). */
  noArtifacts?: boolean;
  /** Why the evidence is incomplete (download, extraction, parse or producer gaps). */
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
  if (fullRun.status === "failed" && !fullRun.failures)
    return "the full run failed with no failure records (artifacts missing or expired after 7 days)";
  return undefined;
}

function unverifiedReasons(fullRun: FullRunOutcome): string[] {
  const reasons: string[] = [...(fullRun.evidenceGaps ?? [])];
  const status = statusReason(fullRun);
  if (status) reasons.unshift(status);
  if (fullRun.failures) {
    for (const name of fullRun.failures.unreadable)
      reasons.push(`failure record ${name} could not be read`);
    if (fullRun.failures.tests.length + fullRun.failures.packages.length === 0)
      reasons.push("the full run's artifacts held no failure records");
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

interface WorkflowRunSummary {
  id: number;
  status: string;
  conclusion: string | null;
  html_url?: string;
  run_attempt?: number;
}

interface ArtifactSummary {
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

/** The array a listing response holds under `key`, or why the call gave none. */
function listing(
  what: string,
  res: ReturnType<GhTransport>,
  key: string,
): Lookup<unknown[]> {
  if (!res.ok) return { ok: false, error: apiError(what, res.stderr) };
  const value = parseJsonSafe(res.stdout);
  const items = isRecord(value) ? value[key] : undefined;
  if (!Array.isArray(items))
    return { ok: false, error: `${what} returned an unreadable response` };
  return { ok: true, value: items };
}

function latestCompletedRun(
  repository: string,
  sha: string,
  api: GhTransport,
): Lookup<WorkflowRunSummary | undefined> {
  const what = `listing the gates.yml push runs for ${sha.slice(0, 12)}`;
  const res = api(
    [
      `repos/${repository}/actions/workflows/gates.yml/runs?head_sha=${encodeURIComponent(sha)}&event=push&branch=main&per_page=10`,
    ],
    API_DEADLINE_MS,
  );
  const list = listing(what, res, "workflow_runs");
  if (!list.ok) return list;
  const runs = list.value.filter(
    (r): r is WorkflowRunSummary =>
      isRecord(r) &&
      typeof r.id === "number" &&
      typeof r.status === "string" &&
      (r.conclusion === null || typeof r.conclusion === "string") &&
      (r.run_attempt === undefined || typeof r.run_attempt === "number"),
  );
  return {
    ok: true,
    value: runs
      .filter((r) => r.status === "completed")
      .sort((a, b) => b.id - a.id)[0],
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
  const list = listing(what, res, "artifacts");
  if (!list.ok) return list;
  return {
    ok: true,
    value: list.value.filter(
      (a): a is ArtifactSummary =>
        isRecord(a) &&
        typeof a.id === "number" &&
        typeof a.name === "string" &&
        a.name.startsWith("selection-audit-results-") &&
        a.expired !== true,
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

interface DownloadedFailures {
  failures: AuditFailures;
  /** Why the downloaded evidence is incomplete; any entry keeps the run unverified. */
  gaps: string[];
}

function downloadRunFailures(
  repository: string,
  artifacts: readonly ArtifactSummary[],
  token: string,
): DownloadedFailures {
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
    const failures = readAuditFailures({ auditDir: work });
    for (const name of failures.unreadable)
      gaps.push(`failure record ${name} could not be read`);
    if (failures.tests.length + failures.packages.length === 0)
      gaps.push("the full run's artifacts held no failure records");
    return { failures, gaps };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/**
 * Fetch the completed full `gates.yml` push run on `main` for a commit, and
 * download its `selection-audit-results-*` artifacts if that run failed.
 */
export function githubFullRunFetcher(
  repository: string,
  api: GhTransport,
  token: string,
): FullRunFetcher {
  return (sha: string): FullRunOutcome => {
    const lookup = latestCompletedRun(repository, sha, api);
    if (!lookup.ok) return { status: "error", error: lookup.error };
    const completed = lookup.value;
    if (!completed) return { status: "missing" };
    const urlPart = completed.html_url ? { runUrl: completed.html_url } : {};
    if (completed.conclusion === "success")
      return { status: "passed", ...urlPart };
    const listed = listAuditArtifacts(repository, completed.id, api);
    if (!listed.ok) return { status: "error", ...urlPart, error: listed.error };
    const artifacts = listed.value;
    if (!artifacts.length)
      return { status: "failed", ...urlPart, noArtifacts: true };
    const downloaded = downloadRunFailures(repository, artifacts, token);
    const gaps = [...downloaded.gaps];
    const failed = failedProducersFromRun(
      repository,
      String(completed.id),
      String(completed.run_attempt ?? 1),
      api,
      API_DEADLINE_MS,
      MAIN_PRODUCER_STEP,
    );
    gaps.push(
      ...producerEvidenceGaps(downloaded.failures, failed, "the full run's "),
    );
    return {
      status: "failed",
      ...urlPart,
      failures: downloaded.failures,
      ...(gaps.length ? { evidenceGaps: gaps } : {}),
    };
  };
}
