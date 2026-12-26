// Scope: compute what a pull request's narrowed CI selection covers for a
// commit range (`base..head`) by invoking the real selection code directly
// (`planChange` from scripts/change-areas.ts and `selectEvidence` from
// tools/packages/select.ts), and compare that selection with the test and
// package failures observed in a full run. Any failure outside the selection
// is a selection miss.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { repoFiles } from "../../lib/files.ts";
import { load as loadYaml } from "../../lib/vendor/js-yaml.mjs";
import { currentMs } from "../../plugin/shared/time.ts";
import { git, gitEnv } from "../../tools/plugin/artifact.ts";
import {
  MAP_PATH,
  readSnapshot,
  type Snapshot,
  type Source,
} from "../../tools/packages/boundaries.ts";
import {
  type Change,
  parseNameStatusDiff,
} from "../../tools/packages/git-source.ts";
import { keyId, selectEvidence } from "../../tools/packages/select.ts";
import { ownTestDirs, runsWholeSuite } from "../area-validation.ts";
import {
  CATALOG,
  catalogProblems,
  type Document,
  planChange,
  validDocument,
} from "../change-areas.ts";
import { fileReader, type ReadFile } from "../test-reach.ts";
import {
  normalizePath,
  type PackageTaskFailure,
  type TestFailure,
} from "./records.ts";

/** Raised when the selection audit cannot inspect a git revision or catalog. */
export class SelectionCompareError extends Error {}

/** Code-point ordering so sorted listings never depend on the host locale. */
export const compareText = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0;

/** What a commit's narrowed PR selection covers for both tests and packages. */
export interface ComputedSelection {
  /** Changed files between base and head (old and new paths for renames). */
  changedFiles: string[];
  /** Change areas selected by `planChange` (including owed separate suites). */
  areas: string[];
  /** True when the gate-set test matrix ran every shard of the whole suite. */
  wholeTestSuite: boolean;
  /** Test directories (trailing `/`, no leading `./`) in the narrowed gate-set legs. */
  testDirs: string[];
  /** Specific test files (no leading `./`) in the narrowed gate-set legs. */
  testFiles: string[];
  /** Directories of areas marked `validation.separateSuite: true` (skipped by gate-set). */
  separateSuiteDirs: string[];
  /** Separate-suite directories whose dedicated CI job was selected. */
  selectedSeparateSuiteDirs: string[];
  /** True when package evidence selection ran every package. */
  allPackages: boolean;
  /** Selected package names. */
  packages: string[];
  /** Selected package evidence keys (`<package>#<task>`). */
  packageTasks: string[];
}

/** One commit and its computed selection. */
export interface CommitSelection {
  sha: string;
  base: string;
  subject: string;
  selection: ComputedSelection;
}

/** Result of comparing observed full-run failures against one or more selections. */
export interface AuditComparison {
  missedTests: TestFailure[];
  missedPackages: PackageTaskFailure[];
  coveredTests: TestFailure[];
  coveredPackages: PackageTaskFailure[];
  hasMiss: boolean;
}

/**
 * The jobs of gates.yml whose test files the gate set lists too, but where it
 * skips the runs that need Lean, Apalache or PostgreSQL, each with the job's
 * own `if`. A failure that such a job saw is covered only where it ran.
 */
const EQUIPPED_JOBS: [
  job: RegExp,
  selected: (selection: ComputedSelection) => boolean,
][] = [
  [
    /^formal proofs \(/,
    ({ areas, changedFiles }) =>
      areas.includes("formal-proofs") || changedFiles.includes(CATALOG),
  ],
  [/^packages \(/, ({ areas }) => areas.includes("packages")],
];

/** Pure test coverage check against a computed selection; `job` saw the failure. */
export function isTestCovered(
  file: string,
  selection: ComputedSelection,
  job?: string,
): boolean {
  const equipped = EQUIPPED_JOBS.find(([name]) => name.test(job ?? ""));
  if (equipped) return equipped[1](selection);
  const path = normalizePath(file);
  if (selection.wholeTestSuite) return true;
  if (selection.separateSuiteDirs.some((dir) => path.startsWith(dir)))
    return selection.selectedSeparateSuiteDirs.some((dir) =>
      path.startsWith(dir),
    );
  return (
    selection.testFiles.includes(path) ||
    selection.testDirs.some((dir) => path.startsWith(dir))
  );
}

/** Pure package task coverage check against a computed selection. */
export function isPackageTaskCovered(
  task: Pick<PackageTaskFailure, "package" | "task">,
  selection: ComputedSelection,
): boolean {
  if (selection.allPackages) return true;
  return selection.packageTasks.includes(keyId(task));
}

/**
 * Compare observed full-run failures against the union of one or more
 * selections (one commit on push to main, or the window of commits merged
 * before a nightly run).
 */
export function compareSelection(
  selections: readonly ComputedSelection[],
  failures: {
    tests: readonly TestFailure[];
    packages: readonly PackageTaskFailure[];
  },
): AuditComparison {
  const missedTests: TestFailure[] = [];
  const coveredTests: TestFailure[] = [];
  for (const test of failures.tests) {
    if (selections.some((s) => isTestCovered(test.file, s, test.job)))
      coveredTests.push(test);
    else missedTests.push(test);
  }
  const missedPackages: PackageTaskFailure[] = [];
  const coveredPackages: PackageTaskFailure[] = [];
  for (const pkg of failures.packages) {
    if (selections.some((s) => isPackageTaskCovered(pkg, s)))
      coveredPackages.push(pkg);
    else missedPackages.push(pkg);
  }
  return {
    missedTests,
    missedPackages,
    coveredTests,
    coveredPackages,
    hasMiss: missedTests.length > 0 || missedPackages.length > 0,
  };
}

function collectMatrixPaths(plan: ReturnType<typeof planChange>): {
  testDirs: string[];
  testFiles: string[];
} {
  const testDirs = new Set<string>();
  const testFiles = new Set<string>();
  for (const leg of plan.matrix.include) {
    if (leg.part !== "tests" || !leg.paths) continue;
    for (const raw of leg.paths.trim().split(/\s+/)) {
      const normalized = normalizePath(raw);
      if (!normalized) continue;
      if (normalized.endsWith("/")) testDirs.add(normalized);
      else testFiles.add(normalized);
    }
  }
  return {
    testDirs: [...testDirs].sort(compareText),
    testFiles: [...testFiles].sort(compareText),
  };
}

function collectSeparateSuites(
  doc: Document,
  selectedAreas: ReadonlySet<string>,
): { separateSuiteDirs: string[]; selectedSeparateSuiteDirs: string[] } {
  const all = new Set<string>();
  const selected = new Set<string>();
  for (const [id, area] of Object.entries(doc.areas)) {
    if (area.validation?.separateSuite !== true) continue;
    for (const dir of ownTestDirs(area)) {
      all.add(dir);
      if (selectedAreas.has(id)) selected.add(dir);
    }
  }
  return {
    separateSuiteDirs: [...all].sort(compareText),
    selectedSeparateSuiteDirs: [...selected].sort(compareText),
  };
}

/**
 * Derive a `ComputedSelection` from the real outputs of `planChange` and
 * `selectEvidence`, plus the change-area catalog document. Pure.
 */
export function buildSelection(input: {
  changedFiles: string[];
  doc: Document;
  plan: ReturnType<typeof planChange>;
  packageSelection: ReturnType<typeof selectEvidence>;
}): ComputedSelection {
  const { changedFiles, doc, plan, packageSelection } = input;
  const { testDirs, testFiles } = collectMatrixPaths(plan);
  const { separateSuiteDirs, selectedSeparateSuiteDirs } =
    collectSeparateSuites(doc, new Set(plan.areas));
  return {
    changedFiles: [...changedFiles].sort(compareText),
    areas: plan.areas,
    wholeTestSuite: runsWholeSuite(plan.matrix),
    testDirs,
    testFiles,
    separateSuiteDirs,
    selectedSeparateSuiteDirs,
    allPackages: packageSelection.all,
    packages: [...packageSelection.packages].sort(compareText),
    packageTasks: packageSelection.required.map(keyId).sort(compareText),
  };
}

/** Changed file paths between `base` and `head` without rename detection (matches `change-areas.ts`). */
export function diffPaths(root: string, base: string, head: string): string[] {
  return git(root, ["diff", "--name-only", "--no-renames", "-z", base, head])
    .split("\0")
    .filter(Boolean);
}

/** Changed files with rename detection between `base` and `head` (matches `tools/packages/git-source.ts`). */
export function diffChanges(
  root: string,
  base: string,
  head: string,
): Change[] {
  return parseNameStatusDiff(
    git(root, [
      "diff",
      "--name-status",
      "-z",
      "-M",
      "--no-ext-diff",
      base,
      head,
    ]),
  );
}

/**
 * Read multiple files at `rev` in a single `git cat-file --batch` invocation.
 * Far faster than one `git show` subprocess per file when scanning a historical
 * revision's code graph or package snapshots.
 */
export function batchReadAtRev(
  root: string,
  rev: string,
  paths: readonly string[],
): Map<string, string> {
  const result = new Map<string, string>();
  if (!paths.length) return result;
  const input = `${paths.map((p) => `${rev}:${p}`).join("\n")}\n`;
  const proc = Bun.spawnSync(["git", "-C", root, "cat-file", "--batch"], {
    env: gitEnv(),
    stdin: Buffer.from(input, "utf8"),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0)
    throw new SelectionCompareError(
      `git cat-file --batch at ${rev} failed: ${proc.stderr.toString().trim()}`,
    );
  const buf = Buffer.from(proc.stdout);
  let offset = 0;
  for (const path of paths) {
    const nl = buf.indexOf(0x0a, offset);
    if (nl < 0) break;
    const header = buf.subarray(offset, nl).toString("utf8");
    offset = nl + 1;
    if (header.endsWith(" missing")) continue;
    const parts = header.split(" ");
    const size = Number(parts[2]);
    if (!Number.isFinite(size) || size < 0) continue;
    const content = buf.subarray(offset, offset + size).toString("utf8");
    // Each entry is followed by a trailing LF.
    offset += size + 1;
    result.set(path, content);
  }
  return result;
}

const SNAPSHOT_PATHS = (files: readonly string[]): string[] =>
  files.filter(
    (f) =>
      f === MAP_PATH ||
      f === CATALOG ||
      /^packages\/[^/]+\/package\.json$/.test(f),
  );

/** A revision `Source` backed by one `git ls-tree` and one `git cat-file --batch`. */
export function fastRevisionSource(root: string, rev: string): Source {
  let listing: string[] | undefined;
  let preloaded: Map<string, string> | undefined;
  const files = (): string[] => {
    listing ??= git(root, [
      "ls-tree",
      "-r",
      "-z",
      "--name-only",
      "--full-tree",
      rev,
    ])
      .split("\0")
      .filter(Boolean);
    return listing;
  };
  return {
    files,
    read: (path) => {
      const list = files();
      if (!list.includes(path)) return undefined;
      if (preloaded === undefined)
        preloaded = batchReadAtRev(root, rev, SNAPSHOT_PATHS(list));
      if (preloaded.has(path)) return preloaded.get(path);
      return batchReadAtRev(root, rev, [path]).get(path);
    },
  };
}

const SCAN_EXT = /\.(?:tsx?|mts|cts|jsx?|mjs|cjs)$/;
const IS_DECL = /\.d\.[cm]?ts$/;

/** Fast `ReadFile` for a historical git revision: preloads all code files + bunfig in one batch call. */
function fastRevReader(root: string, rev: string, tracked: string[]): ReadFile {
  const needed = tracked.filter(
    (f) =>
      f === "bunfig.toml" ||
      f === CATALOG ||
      (SCAN_EXT.test(f) && !IS_DECL.test(f)),
  );
  const cache = batchReadAtRev(root, rev, needed);
  return (file: string) => {
    const cached = cache.get(file);
    if (cached !== undefined) return cached;
    const fetched = batchReadAtRev(root, rev, [file]).get(file);
    if (fetched === undefined)
      throw new SelectionCompareError(`${file} not found at ${rev}`);
    cache.set(file, fetched);
    return fetched;
  };
}

function readDocAtSource(
  source: Source,
  root: string,
  useWorktree: boolean,
): Document {
  if (useWorktree) return validDocument(root);
  const raw = source.read(CATALOG);
  if (raw === undefined)
    throw new SelectionCompareError(`${CATALOG} missing in revision`);
  const parsed = loadYaml(raw);
  const problems = catalogProblems(parsed);
  if (problems.length)
    throw new SelectionCompareError(`${CATALOG}: ${problems.join("; ")}`);
  return parsed as Document;
}

function safeSnapshot(
  source: Source,
  reasons: string[],
  label: string,
): Snapshot | undefined {
  const files = source.files();
  if (!files.includes(MAP_PATH)) {
    reasons.push(`${label} predates ${MAP_PATH}`);
    return undefined;
  }
  try {
    return readSnapshot(source);
  } catch (error) {
    reasons.push(
      `${label} snapshot unreadable: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

function worktreeSourceWithFiles(root: string, files: string[]): Source {
  return {
    files: () => files,
    read: (path) => {
      const full = join(root, path);
      return existsSync(full) ? readFileSync(full, "utf8") : undefined;
    },
  };
}

/**
 * Compute the narrowed CI selection (`planChange` + `selectEvidence`) for the
 * diff `base..head` in `root`. When `useWorktree` is true, reads `head` from
 * disk (fastest for push to main where HEAD is already checked out).
 */
export function selectionForCommit(
  root: string,
  head: string,
  base: string,
  options: { useWorktree?: boolean } = {},
): ComputedSelection {
  const useWorktree = options.useWorktree === true;
  const files = diffPaths(root, base, head);
  const changes = diffChanges(root, base, head);

  const revHead = useWorktree ? undefined : fastRevisionSource(root, head);
  const tracked = useWorktree ? repoFiles(root) : (revHead?.files() ?? []);
  const headSource = useWorktree
    ? worktreeSourceWithFiles(root, tracked)
    : (revHead as Source);
  const baseSource = fastRevisionSource(root, base);

  const doc = readDocAtSource(headSource, root, useWorktree);
  const read = useWorktree
    ? fileReader(root)
    : fastRevReader(root, head, tracked);

  const plan = planChange(files, doc, tracked, read);

  const reasons: string[] = [];
  const candidate = safeSnapshot(headSource, reasons, "candidate");
  const baseSnap = safeSnapshot(baseSource, reasons, "base");
  const packageSelection = selectEvidence({
    base: baseSnap,
    candidate,
    changes,
    unavailable: reasons,
  });

  return buildSelection({
    changedFiles: files,
    doc,
    plan,
    packageSelection,
  });
}

/** Resolve a git ref to its full SHA, or `undefined` when it does not exist (e.g. root commit's `HEAD^1`). */
export function resolveCommit(root: string, ref: string): string | undefined {
  const proc = Bun.spawnSync(
    ["git", "-C", root, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
    { env: gitEnv(), stdout: "pipe", stderr: "pipe" },
  );
  if (proc.exitCode !== 0) return undefined;
  return proc.stdout.toString().trim() || undefined;
}

/**
 * Whether `path` exists at `rev`: `undefined` when that cannot be told, which
 * is a revision that cannot be read or a read that outlived `timeoutMs`.
 */
export function pathExistsAtRevision(
  root: string,
  rev: string,
  path: string,
  timeoutMs?: number,
): boolean | undefined {
  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs < 1))
    return undefined;
  const options = {
    env: gitEnv(),
    stdout: "pipe" as const,
    stderr: "pipe" as const,
  };
  const deadline =
    timeoutMs === undefined ? undefined : performance.now() + timeoutMs;
  const commit = Bun.spawnSync(
    ["git", "-C", root, "rev-parse", "--verify", "--quiet", `${rev}^{commit}`],
    {
      ...options,
      ...(timeoutMs === undefined ? {} : { timeout: Math.floor(timeoutMs) }),
    },
  );
  const sha = commit.exitCode === 0 ? commit.stdout.toString().trim() : "";
  if (sha === "") return undefined;
  const remaining =
    deadline === undefined
      ? undefined
      : Math.floor(deadline - performance.now());
  if (remaining !== undefined && remaining < 1) return undefined;
  // `ls-tree` reads the commit just verified, so a ref that moves in between
  // cannot answer for another commit. It answers an absent path with an empty
  // listing and success; a tree that cannot be read, or a read that outlived
  // the budget, is a failure. The child's own timeout leaves out the time
  // spent around the spawn, so the budget is checked again once it returns.
  const proc = Bun.spawnSync(
    ["git", "-C", root, "ls-tree", "--name-only", sha, "--", path],
    { ...options, ...(remaining === undefined ? {} : { timeout: remaining }) },
  );
  if (proc.exitCode !== 0) return undefined;
  if (deadline !== undefined && performance.now() > deadline) return undefined;
  return proc.stdout.toString().trim() !== "";
}

/** Commit subject line for `rev`. */
export function commitSubject(root: string, rev: string): string {
  return git(root, ["log", "-1", "--format=%s", rev]).trim();
}

type Ancestry = "ancestor" | "unrelated" | "error";

/**
 * Whether `ancestor` is an ancestor of `descendant`. Exit `1` is the only
 * "not an ancestor": any other failure (a missing object in a shallow clone,
 * a bad revision) cannot be told apart from it and is an error.
 */
function ancestorRelation(
  root: string,
  ancestor: string,
  descendant: string,
): Ancestry {
  const proc = Bun.spawnSync(
    ["git", "-C", root, "merge-base", "--is-ancestor", ancestor, descendant],
    { env: gitEnv(), stdout: "pipe", stderr: "pipe" },
  );
  if (proc.exitCode === 0) return "ancestor";
  if (proc.exitCode === 1) return "unrelated";
  return "error";
}

/** Whether the checkout has truncated history (a shallow clone). */
function isShallowRepo(root: string): boolean {
  const proc = Bun.spawnSync(
    ["git", "-C", root, "rev-parse", "--is-shallow-repository"],
    { env: gitEnv(), stdout: "pipe", stderr: "pipe" },
  );
  return proc.exitCode === 0 && proc.stdout.toString().trim() === "true";
}

interface WindowCommit {
  sha: string;
  parent: string;
  timestamp: number;
  subject: string;
}

interface WindowPage {
  commits: WindowCommit[];
  reachedBase: boolean;
  /** The first parent of the page's last commit (start of the next page). */
  next?: { parent: string };
  /** A commit with no parent (the repository root or a shallow-clone boundary). */
  boundary: boolean;
  full: boolean;
}

function readWindowPage(
  root: string,
  cursor: string,
  pageSize: number,
  sinceCommit: string | undefined,
): WindowPage {
  const raw = git(root, [
    "log",
    "--first-parent",
    `--max-count=${pageSize}`,
    "--format=%H%x1f%P%x1f%ct%x1f%s",
    cursor,
  ]);
  const lines = raw.split(/\r?\n/).filter(Boolean);
  const commits: WindowCommit[] = [];
  let reachedBase = false;
  let boundary = false;
  let next: WindowPage["next"];
  for (const line of lines) {
    const [sha, parents, ct, ...rest] = line.split("\x1f");
    const parent = (parents ?? "").trim().split(/\s+/)[0] ?? "";
    if (!sha) continue;
    if (sha === sinceCommit) {
      reachedBase = true;
      break;
    }
    // A commit with no parent ends the available history; the caller cannot
    // tell a repository root from a shallow clone's grafted boundary.
    if (!parent) {
      boundary = true;
      break;
    }
    next = { parent };
    commits.push({
      sha,
      parent,
      timestamp: Number(ct),
      subject: rest.join("\x1f"),
    });
  }
  return {
    commits,
    reachedBase,
    boundary,
    full: lines.length >= pageSize,
    ...(next ? { next } : {}),
  };
}

function mergeWindowPage(
  page: WindowPage,
  seen: Set<string>,
  all: WindowCommit[],
): void {
  for (const commit of page.commits) {
    if (seen.has(commit.sha)) continue;
    seen.add(commit.sha);
    all.push(commit);
  }
}

export interface WindowCommits {
  commits: Array<{ sha: string; parent: string; subject: string }>;
  /** Reasons the window cannot be established as complete (missing or unreachable checkpoint, shallow history). */
  gaps: string[];
}

/** Resolve a checkpoint ref to a local ancestor of `head`, or record why not. */
function resolveCheckpoint(
  root: string,
  head: string,
  ref: string,
  gaps: string[],
): string | undefined {
  const resolved = resolveCommit(root, ref);
  if (!resolved) {
    gaps.push(`window checkpoint ${ref} does not resolve`);
    return undefined;
  }
  const relation = ancestorRelation(root, resolved, head);
  if (relation === "ancestor") return resolved;
  gaps.push(
    relation === "unrelated"
      ? `window checkpoint ${ref} is not an ancestor of ${head}; fell back to the time window`
      : `cannot tell whether window checkpoint ${ref} is an ancestor of ${head}; fell back to the time window`,
  );
  return undefined;
}

interface FirstParentWalk {
  commits: WindowCommit[];
  reachedBase: boolean;
  boundary: boolean;
}

/** Page the first-parent history until the checkpoint, the end of history, or a partial page. */
function walkFirstParent(
  root: string,
  head: string,
  sinceCommit: string | undefined,
  pageSize: number,
): FirstParentWalk {
  const seen = new Set<string>();
  const walk: FirstParentWalk = {
    commits: [],
    reachedBase: false,
    boundary: false,
  };
  let cursor: string | undefined = head;
  while (cursor) {
    const page = readWindowPage(root, cursor, pageSize, sinceCommit);
    walk.reachedBase ||= page.reachedBase;
    walk.boundary ||= page.boundary;
    mergeWindowPage(page, seen, walk.commits);
    if (page.reachedBase || page.boundary || !page.full || !page.next?.parent)
      break;
    cursor = page.next.parent;
  }
  return walk;
}

/**
 * Commits merged onto `head` in the window — since `sinceCommit` (exclusive)
 * when it resolves to an ancestor of `head`, otherwise within the last
 * `sinceHours` hours — each paired with its first parent. The walk pages
 * `pageSize` commits at a time and continues until it reaches the checkpoint,
 * the available history ends, or the page is not full: first-parent commit
 * timestamps are not guaranteed to descend, so a timestamp alone never ends
 * the walk. `gaps` names every reason the window cannot be called complete.
 */
export function windowCommits(
  root: string,
  head: string,
  options: {
    sinceHours?: number;
    sinceCommit?: string;
    pageSize?: number;
    nowMs?: number;
  } = {},
): WindowCommits {
  const sinceHours = options.sinceHours ?? 24;
  const pageSize = options.pageSize ?? 100;
  const nowSec = Math.floor((options.nowMs ?? currentMs()) / 1000);
  const cutoffSec = nowSec - Math.max(1, sinceHours) * 3600;
  const gaps: string[] = [];
  const sinceCommit = options.sinceCommit
    ? resolveCheckpoint(root, head, options.sinceCommit, gaps)
    : undefined;
  const walk = walkFirstParent(root, head, sinceCommit, pageSize);
  if (sinceCommit && !walk.reachedBase)
    gaps.push(
      `first-parent history ends before window checkpoint ${options.sinceCommit}; the window may be incomplete`,
    );
  if (!sinceCommit && walk.boundary && isShallowRepo(root))
    gaps.push(
      "first-parent history is shallow; the time window may be incomplete",
    );
  const inWindow = sinceCommit
    ? walk.commits
    : walk.commits.filter((c) => c.timestamp >= cutoffSec);
  const chosen = inWindow.length
    ? inWindow
    : sinceCommit
      ? []
      : walk.commits.slice(0, 1);
  return {
    commits: chosen.map(({ sha, parent, subject }) => ({
      sha,
      parent,
      subject,
    })),
    gaps,
  };
}

/** `windowCommits(...).commits`, for callers that need only the commits. */
export function commitsInWindow(
  root: string,
  head: string,
  options: {
    sinceHours?: number;
    sinceCommit?: string;
    pageSize?: number;
    nowMs?: number;
  } = {},
): Array<{ sha: string; parent: string; subject: string }> {
  return windowCommits(root, head, options).commits;
}

export const REPO_ROOT = join(import.meta.dir, "..", "..");
