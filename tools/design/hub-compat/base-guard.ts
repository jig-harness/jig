// Scope: protects stored release copies against candidate-branch tampering or
// deletion by reading active snapshots from the protected base commit and
// validating any added or modified stored copy against its recorded git commit
// and (for releases) its authoritative git release tag and date.
import { spawnSync } from "node:child_process";
import type { SnapshotMeta } from "./snapshot.ts";
import type { ContractSnapshot } from "./types.ts";
import {
  activeSnapshots,
  COMPATIBILITY_WINDOW_DAYS,
  releaseAgeDays,
  validateSnapshot,
} from "./window.ts";
import {
  assertSafeGitRev,
  extractSnapshotFromGitCommit,
  GIT,
} from "./worktree-extract.ts";

const RELEASES_PREFIX = "packages/protocol/compatibility/releases";
const SAFE_TAG_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

export interface BaseGuardOptions {
  readonly baseRef?: string;
  readonly env?: Record<string, string | undefined>;
  readonly extractCommit?: (
    root: string,
    rev: string,
    meta: SnapshotMeta,
  ) => ContractSnapshot;
}

export interface BaseGuardResult {
  readonly enforcedSnapshots: readonly ContractSnapshot[];
  readonly errors: readonly string[];
}

function runGit(
  root: string,
  args: string[],
  extraEnv?: Record<string, string>,
): { ok: boolean; stdout: string; stderr: string } {
  const run = spawnSync(GIT, ["-C", root, ...args], {
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 64 * 1024 * 1024,
    ...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {}),
  });
  return {
    ok: run.error === undefined && run.status === 0,
    stdout: run.stdout ?? "",
    stderr: run.error?.message ?? run.stderr ?? "",
  };
}

function isCi(env: Record<string, string | undefined>): boolean {
  return env.CI === "true" || env.CI === "1" || Boolean(env.GITHUB_ACTIONS);
}

function resolveCommitSha(
  root: string,
  ref: string,
): { sha?: string; error?: string } {
  try {
    assertSafeGitRev(ref);
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  const res = runGit(root, ["rev-parse", "--verify", `${ref}^{commit}`]);
  if (!res.ok) {
    return {
      error: `could not resolve protected base "${ref}": ${res.stderr.trim()}`,
    };
  }
  return { sha: res.stdout.trim() };
}

function resolveMergeBase(
  root: string,
  ref: string,
  required: boolean,
): { sha?: string; error?: string } {
  const res = runGit(root, ["merge-base", "HEAD", ref]);
  if (res.ok && res.stdout.trim().length > 0) {
    return { sha: res.stdout.trim() };
  }
  return required
    ? {
        error: `could not resolve protected merge-base with "${ref}": ${res.stderr.trim()}`,
      }
    : {};
}

function resolveBaseCommit(
  root: string,
  options: BaseGuardOptions,
): { sha?: string; error?: string } {
  const env = options.env ?? process.env;
  if (options.baseRef !== undefined) {
    return resolveCommitSha(root, options.baseRef);
  }
  const gatesBase = env.JIG_GATES_BASE?.trim();
  if (gatesBase) return resolveCommitSha(root, gatesBase);
  const prBase = env.GITHUB_BASE_REF?.trim();
  if (prBase) return resolveMergeBase(root, `origin/${prBase}`, isCi(env));
  return resolveMergeBase(root, "origin/main", false);
}

function parseBaseSnapshotEntry(
  root: string,
  sha: string,
  relPath: string,
  snapshots: ContractSnapshot[],
  errors: string[],
): void {
  const shown = runGit(root, ["show", `${sha}:${relPath}`]);
  if (!shown.ok) {
    errors.push(`base ${sha.slice(0, 10)} ${relPath}: could not read snapshot`);
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(shown.stdout);
  } catch (error) {
    errors.push(
      `base ${sha.slice(0, 10)} ${relPath}: invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
    return;
  }
  const validated = validateSnapshot(
    parsed,
    `base ${sha.slice(0, 10)} ${relPath}`,
  );
  if (validated.error !== undefined || validated.snapshot === undefined) {
    if (validated.error !== undefined) errors.push(validated.error);
    return;
  }
  snapshots.push(validated.snapshot);
}

function loadSnapshotsAtCommit(
  root: string,
  sha: string,
): { snapshots: ContractSnapshot[]; errors: string[] } {
  const ls = runGit(root, [
    "ls-tree",
    "-r",
    "--name-only",
    sha,
    "--",
    RELEASES_PREFIX,
  ]);
  if (!ls.ok) {
    return {
      snapshots: [],
      errors: [
        `base ${sha.slice(0, 10)}: git ls-tree failed: ${ls.stderr.trim() || "unknown error"}`,
      ],
    };
  }
  const files = ls.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.endsWith(".json"))
    .sort((a, b) => a.localeCompare(b, "en"));
  const snapshots: ContractSnapshot[] = [];
  const errors: string[] = [];
  for (const relPath of files) {
    parseBaseSnapshotEntry(root, sha, relPath, snapshots, errors);
  }
  return { snapshots, errors };
}

function hasActivePublishedRelease(
  snapshots: readonly ContractSnapshot[],
  today: Temporal.PlainDate,
): boolean {
  return snapshots.some((s) => {
    if (s.kind !== "release") return false;
    const age = releaseAgeDays(s.releasedAt, today);
    return age !== undefined && age >= 0 && age <= COMPATIBILITY_WINDOW_DAYS;
  });
}

function checkProtectedBaseRetention(
  baseActive: readonly ContractSnapshot[],
  candidateSnapshots: readonly ContractSnapshot[],
  candidateById: ReadonlyMap<string, ContractSnapshot>,
  baseSha: string,
  today: Temporal.PlainDate,
  errors: string[],
): void {
  const shortBase = baseSha.slice(0, 10);
  const candidateHasActiveRelease = hasActivePublishedRelease(
    candidateSnapshots,
    today,
  );
  for (const baseCopy of baseActive) {
    const candidate = candidateById.get(baseCopy.id);
    if (candidate === undefined) {
      if (baseCopy.kind === "release") {
        errors.push(
          `active release copy "${baseCopy.id}" (within 8-week window) was removed relative to base ${shortBase}`,
        );
      } else if (!candidateHasActiveRelease) {
        errors.push(
          `active baseline copy "${baseCopy.id}" was removed relative to base ${shortBase} without an active published release replacing it`,
        );
      }
      continue;
    }
    if (!Bun.deepEquals(baseCopy, candidate, true)) {
      errors.push(
        `active stored copy "${baseCopy.id}" was modified relative to base ${shortBase}`,
      );
    }
  }
}

function utcCommitDate(root: string, sha: string): string | undefined {
  const res = runGit(
    root,
    [
      "show",
      "-s",
      "--format=%cd",
      "--date=format-local:%Y-%m-%d",
      "--end-of-options",
      sha,
      "--",
    ],
    { TZ: "UTC" },
  );
  return res.ok && res.stdout.trim().length > 0 ? res.stdout.trim() : undefined;
}

function verifyReleaseDateAgainstTag(
  root: string,
  tagRef: string,
  candidate: ContractSnapshot,
  commitSha: string,
  errors: string[],
): void {
  const tagTypeRes = runGit(root, ["cat-file", "-t", tagRef]);
  if (!tagTypeRes.ok) {
    errors.push(
      `stored release copy "${candidate.id}": could not inspect git tag "${candidate.id}"`,
    );
    return;
  }
  if (tagTypeRes.stdout.trim() === "tag") {
    const tagDateRes = runGit(
      root,
      ["for-each-ref", "--format=%(taggerdate:format:%Y-%m-%d)", tagRef],
      { TZ: "UTC" },
    );
    const tagDate = tagDateRes.stdout.trim();
    if (!tagDateRes.ok || tagDate.length === 0) {
      errors.push(
        `stored release copy "${candidate.id}": could not read release tag date`,
      );
    } else if (candidate.releasedAt !== tagDate) {
      errors.push(
        `stored release copy "${candidate.id}" date ${candidate.releasedAt} does not match release tag date ${tagDate}`,
      );
    }
    return;
  }
  const commitDate = utcCommitDate(root, commitSha);
  if (commitDate === undefined) {
    errors.push(
      `stored release copy "${candidate.id}": could not read commit date for ${commitSha.slice(0, 10)}`,
    );
  } else if (candidate.releasedAt < commitDate) {
    errors.push(
      `stored release copy "${candidate.id}" date ${candidate.releasedAt} precedes commit date ${commitDate}`,
    );
  }
}

function verifyReleaseTagAndDate(
  root: string,
  candidate: ContractSnapshot,
  commitSha: string,
  baseSha: string,
  today: Temporal.PlainDate,
  errors: string[],
): void {
  if (!SAFE_TAG_ID_RE.test(candidate.id) || candidate.id.includes("..")) {
    errors.push(
      `stored release copy "${candidate.id}" has an invalid release tag id`,
    );
    return;
  }
  const tagRef = `refs/tags/${candidate.id}`;
  const tagCommit = runGit(root, [
    "rev-parse",
    "--verify",
    `${tagRef}^{commit}`,
  ]);
  if (!tagCommit.ok || tagCommit.stdout.trim() !== commitSha) {
    errors.push(
      `stored release copy "${candidate.id}" requires git tag "${candidate.id}" pointing to commit ${commitSha.slice(0, 10)}`,
    );
    return;
  }
  const ancestor = runGit(root, [
    "merge-base",
    "--is-ancestor",
    commitSha,
    baseSha,
  ]);
  if (!ancestor.ok) {
    errors.push(
      `stored release copy "${candidate.id}" names commit ${commitSha.slice(0, 10)} which is not on protected base ${baseSha.slice(0, 10)}`,
    );
    return;
  }
  const age = releaseAgeDays(candidate.releasedAt, today);
  if (age === undefined || age < 0 || age > COMPATIBILITY_WINDOW_DAYS) {
    errors.push(
      `stored release copy "${candidate.id}" date ${candidate.releasedAt} is outside the active 8-week release window for ${today.toString()}`,
    );
    return;
  }
  verifyReleaseDateAgainstTag(root, tagRef, candidate, commitSha, errors);
}

function verifySnapshotMatchesCommit(
  root: string,
  candidate: ContractSnapshot,
  baseSha: string,
  baseHasSnapshots: boolean,
  today: Temporal.PlainDate,
  extractCommit: NonNullable<BaseGuardOptions["extractCommit"]>,
  errors: string[],
): void {
  if (candidate.kind === "baseline" && baseHasSnapshots) {
    errors.push(
      `stored baseline copy "${candidate.id}" cannot be added once protected base ${baseSha.slice(0, 10)} already holds stored copies`,
    );
    return;
  }
  const resolved = resolveCommitSha(root, candidate.commit);
  if (resolved.error !== undefined || resolved.sha === undefined) {
    errors.push(
      `stored copy "${candidate.id}": commit ${candidate.commit} could not be resolved in git history`,
    );
    return;
  }
  if (candidate.kind === "release") {
    verifyReleaseTagAndDate(
      root,
      candidate,
      resolved.sha,
      baseSha,
      today,
      errors,
    );
  }
  try {
    const expected = extractCommit(root, resolved.sha, {
      id: candidate.id,
      kind: candidate.kind,
      commit: resolved.sha,
      releasedAt: candidate.releasedAt,
    });
    if (!Bun.deepEquals(expected, candidate, true)) {
      errors.push(
        `stored copy "${candidate.id}" does not match the contract extracted from commit ${resolved.sha.slice(0, 10)}`,
      );
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    errors.push(
      `stored copy "${candidate.id}" could not be verified against commit ${resolved.sha.slice(0, 10)}: ${detail}`,
    );
  }
}

/**
 * Compare candidate stored release copies against the protected base commit
 * and verify any added or modified stored copies against their recorded commits.
 */
export function verifyAgainstProtectedBase(
  root: string,
  candidateSnapshots: readonly ContractSnapshot[],
  today: Temporal.PlainDate,
  options: BaseGuardOptions = {},
): BaseGuardResult {
  const resolved = resolveBaseCommit(root, options);
  if (resolved.error !== undefined) {
    return { enforcedSnapshots: [], errors: [resolved.error] };
  }
  if (resolved.sha === undefined) {
    return { enforcedSnapshots: [], errors: [] };
  }

  const { snapshots: baseSnapshots, errors } = loadSnapshotsAtCommit(
    root,
    resolved.sha,
  );
  const baseActive = activeSnapshots(baseSnapshots, today);
  const baseById = new Map(baseSnapshots.map((s) => [s.id, s]));
  const candidateById = new Map(candidateSnapshots.map((s) => [s.id, s]));
  const baseHasSnapshots = baseSnapshots.length > 0;

  if (baseHasSnapshots) {
    checkProtectedBaseRetention(
      baseActive,
      candidateSnapshots,
      candidateById,
      resolved.sha,
      today,
      errors,
    );
  }

  const extractCommit = options.extractCommit ?? extractSnapshotFromGitCommit;
  for (const candidate of candidateSnapshots) {
    const baseCopy = baseById.get(candidate.id);
    if (baseCopy !== undefined && Bun.deepEquals(baseCopy, candidate, true)) {
      continue;
    }
    verifySnapshotMatchesCommit(
      root,
      candidate,
      resolved.sha,
      baseHasSnapshots,
      today,
      extractCommit,
      errors,
    );
  }

  return { enforcedSnapshots: baseActive, errors };
}
