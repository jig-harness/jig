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
  type PackageTaskFailure,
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
  status: "passed" | "failed" | "missing";
  runUrl?: string;
  failures?: AuditFailures;
  /** True when the full run failed but uploaded no selection-audit artifacts (e.g. non-test check or pre-audit run). */
  noArtifacts?: boolean;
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

function unverifiedReason(fullRun: FullRunOutcome): string | undefined {
  if (fullRun.status === "missing")
    return "no completed gates.yml push run on main was found";
  if (fullRun.status === "failed" && !fullRun.failures)
    return "the full run failed with no failure records (artifacts missing or expired after 7 days)";
  return undefined;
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
  if (fullRun.status === "failed" && fullRun.failures) {
    const comparison = compareSelection([selection], fullRun.failures);
    return {
      comparison,
      missedTests: comparison.missedTests.map((t) => ({
        ...t,
        commit: candidate.sha,
      })),
      missedPackages: comparison.missedPackages.map((p) => ({
        ...p,
        commit: candidate.sha,
      })),
    };
  }
  const reason = unverifiedReason(fullRun);
  return {
    missedTests: [],
    missedPackages: [],
    ...(reason ? { unverified: { candidate, reason } } : {}),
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

function latestCompletedRun(
  repository: string,
  sha: string,
  api: GhTransport,
): WorkflowRunSummary | undefined {
  const res = api(
    [
      `repos/${repository}/actions/workflows/gates.yml/runs?head_sha=${encodeURIComponent(sha)}&event=push&branch=main&per_page=10`,
    ],
    API_DEADLINE_MS,
  );
  if (!res.ok) return undefined;
  const value = parseJsonSafe(res.stdout);
  if (!isRecord(value) || !Array.isArray(value.workflow_runs)) return undefined;
  const runs = value.workflow_runs.filter(
    (r): r is WorkflowRunSummary =>
      isRecord(r) &&
      typeof r.id === "number" &&
      typeof r.status === "string" &&
      (r.conclusion === null || typeof r.conclusion === "string"),
  );
  return runs
    .filter((r) => r.status === "completed")
    .sort((a, b) => b.id - a.id)[0];
}

function listAuditArtifacts(
  repository: string,
  runId: number,
  api: GhTransport,
): ArtifactSummary[] {
  const res = api(
    [`repos/${repository}/actions/runs/${runId}/artifacts?per_page=100`],
    API_DEADLINE_MS,
  );
  if (!res.ok) return [];
  const value = parseJsonSafe(res.stdout);
  if (!isRecord(value) || !Array.isArray(value.artifacts)) return [];
  return value.artifacts.filter(
    (a): a is ArtifactSummary =>
      isRecord(a) &&
      typeof a.id === "number" &&
      typeof a.name === "string" &&
      a.name.startsWith("selection-audit-results-") &&
      a.expired !== true,
  );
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

function downloadRunFailures(
  repository: string,
  artifacts: readonly ArtifactSummary[],
  token: string,
): AuditFailures | undefined {
  const work = mkdtempSync(join(tmpdir(), "jig-selection-replay-"));
  try {
    let extracted = 0;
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
      if (dl.exitCode === 0 && dl.stdout.length > 0) {
        if (extractZip(new Uint8Array(dl.stdout), work)) extracted++;
      }
    }
    return extracted > 0 ? readAuditFailures({ auditDir: work }) : undefined;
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
    const completed = latestCompletedRun(repository, sha, api);
    if (!completed) return { status: "missing" };
    const urlPart = completed.html_url ? { runUrl: completed.html_url } : {};
    if (completed.conclusion === "success")
      return { status: "passed", ...urlPart };
    const artifacts = listAuditArtifacts(repository, completed.id, api);
    if (!artifacts.length)
      return { status: "failed", ...urlPart, noArtifacts: true };
    const failures = downloadRunFailures(repository, artifacts, token);
    return failures
      ? { status: "failed", ...urlPart, failures }
      : { status: "failed", ...urlPart, noArtifacts: true };
  };
}
