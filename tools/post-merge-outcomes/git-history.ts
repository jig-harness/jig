/**
 * Read one branch's merged changes from the local git history alone. A
 * change is one merged unit on the branch, mapped from commit shape and
 * message: merge commit, squash merge, rebase merge, or direct commit.
 *
 * Every Git command runs offline (`GIT_NO_LAZY_FETCH=1`, Git >= 2.45), with
 * textconv and external diff drivers disabled, bounded by a deadline, and
 * reading only local objects from the verified snapshot.
 */
import { randomBytes } from "node:crypto";
import { basename, resolve } from "node:path";
import { ExitError, USAGE_EXIT } from "../../plugin/shared/cli.ts";
import { withoutLeakyGitEnv } from "../../plugin/shared/guarded-git-spawn.ts";
import { parseRepairOrigin } from "../../plugin/shared/repair-origin.ts";
import type { Change, ChangeEdit, History, MergeMapping } from "./model.ts";
import {
  mergeRawAndPatch,
  parsePatch,
  parseRawDiffTree,
} from "./patch-parser.ts";

const OLDEST_GIT = [2, 45] as const;
const DEFAULT_DEADLINE_MS = 60_000;
const FULL_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

const COMMON_GIT_FLAGS = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.untrackedCache=false",
  "-c",
  "core.quotepath=false",
] as const;

interface CommitMeta {
  sha: string;
  parents: string[];
  atMs: number;
  author: string;
  subject: string;
  body: string;
}

interface PendingUnit {
  id: string;
  mergeCommit: string;
  parentCommit: string | null;
  commits: string[];
  mergedAt: number;
  author: string;
  mapping: MergeMapping;
  subject: string;
  commitType?: string;
  mergeMessage?: string;
  reverts?: string;
  repairs?: string;
}

export interface GitOptions {
  repo: string;
  branch?: string;
  until: number;
  since?: number;
  repository?: string;
  deadlineMs?: number;
  signal?: AbortSignal;
}

/** Build an offline, leak-free environment matching the repository's offline policy. */
export function offlineGitEnv(): Record<string, string> {
  return {
    ...withoutLeakyGitEnv(),
    LC_ALL: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ATTR_NOSYSTEM: "1",
    // An index entry can let diff-tree substitute worktree bytes for a blob.
    GIT_INDEX_FILE: "",
    GIT_ALLOW_PROTOCOL: "",
    GIT_NO_LAZY_FETCH: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
}

/** Check whether `stated` (`git --version`) supports `GIT_NO_LAZY_FETCH` (>= 2.45). */
export function usableGitVersion(stated: string): string | null {
  const found = /^git version ((\d+)\.(\d+)\S*)/.exec(stated.trim());
  if (found === null) return null;
  const major = Number(found[2]);
  const minor = Number(found[3]);
  const [oldMajor, oldMinor] = OLDEST_GIT;
  const ok = major > oldMajor || (major === oldMajor && minor >= oldMinor);
  return ok ? (found[1] ?? null) : null;
}

interface RunGitOptions {
  cwd: string;
  input?: string | undefined;
  deadlineMs: number;
  signal?: AbortSignal | undefined;
  allowFailure?: boolean | undefined;
}

function buildAbortSignal(
  deadlineMs: number,
  caller?: AbortSignal,
): AbortSignal {
  const timeout = AbortSignal.timeout(deadlineMs);
  return caller ? AbortSignal.any([timeout, caller]) : timeout;
}

async function runGit(
  args: readonly string[],
  options: RunGitOptions,
): Promise<{ status: number; stdout: string; stderr: string }> {
  if (options.signal?.aborted)
    throw new ExitError(USAGE_EXIT, "git command cancelled");
  const stop = buildAbortSignal(options.deadlineMs, options.signal);
  let child: ReturnType<typeof Bun.spawn>;
  try {
    child = Bun.spawn(["git", ...args], {
      cwd: options.cwd,
      env: offlineGitEnv(),
      stdin:
        options.input === undefined ? "ignore" : Buffer.from(options.input),
      stdout: "pipe",
      stderr: "pipe",
      signal: stop,
      killSignal: "SIGKILL",
    });
  } catch (error) {
    if (options.signal?.aborted)
      throw new ExitError(USAGE_EXIT, "git command cancelled");
    throw new ExitError(
      USAGE_EXIT,
      `failed to spawn git: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const stdoutStream = child.stdout as ReadableStream<Uint8Array>;
  const stderrStream = child.stderr as ReadableStream<Uint8Array>;
  const [stdout, stderr, status] = await Promise.all([
    new Response(stdoutStream).text(),
    new Response(stderrStream).text(),
    child.exited,
  ]);
  if (stop.aborted) {
    const why = options.signal?.aborted
      ? "git command cancelled"
      : `git command timed out after ${options.deadlineMs} ms`;
    throw new ExitError(USAGE_EXIT, why);
  }
  if (status !== 0 && !options.allowFailure) {
    const message = stderr.trim() || `git exited with ${status}`;
    throw new ExitError(USAGE_EXIT, message);
  }
  return { status, stdout, stderr };
}

async function assertGitVersion(
  cwd: string,
  deadlineMs: number,
  signal?: AbortSignal,
): Promise<void> {
  const version = await runGit(["--version"], { cwd, deadlineMs, signal });
  if (usableGitVersion(version.stdout) === null)
    throw new ExitError(
      USAGE_EXIT,
      `git 2.45 or newer is required for offline reads (found: ${version.stdout.trim()})`,
    );
}

async function resolveRepoRoot(
  repo: string,
  deadlineMs: number,
  signal?: AbortSignal,
): Promise<{ root: string; label: string }> {
  const bare = await runGit(
    [...COMMON_GIT_FLAGS, "rev-parse", "--is-bare-repository"],
    {
      cwd: repo,
      deadlineMs,
      signal,
      allowFailure: true,
    },
  );
  if (bare.status !== 0)
    throw new ExitError(USAGE_EXIT, `${repo} is not a git repository`);
  if (bare.stdout.trim() === "true") {
    const gitDir = await runGit(
      [...COMMON_GIT_FLAGS, "rev-parse", "--git-dir"],
      {
        cwd: repo,
        deadlineMs,
        signal,
      },
    );
    const root = resolve(repo, gitDir.stdout.trim());
    return { root, label: basename(root) };
  }
  const top = await runGit(
    [...COMMON_GIT_FLAGS, "rev-parse", "--show-toplevel"],
    {
      cwd: repo,
      deadlineMs,
      signal,
    },
  );
  const root = resolve(top.stdout.trim());
  return { root, label: basename(root) };
}

async function assertCompleteHistory(
  root: string,
  deadlineMs: number,
  signal?: AbortSignal,
): Promise<void> {
  const shallow = await runGit(
    [...COMMON_GIT_FLAGS, "rev-parse", "--is-shallow-repository"],
    { cwd: root, deadlineMs, signal },
  );
  if (shallow.stdout.trim() === "true")
    throw new ExitError(
      USAGE_EXIT,
      "cannot study a shallow repository: history is incomplete",
    );
}

function validateExplicitBranch(branch: string): void {
  if (branch.trim() === "" || branch.startsWith("-"))
    throw new ExitError(USAGE_EXIT, `invalid branch or revision: ${branch}`);
  for (let i = 0; i < branch.length; i++) {
    const code = branch.charCodeAt(i);
    if (code < 0x20 || code === 0x7f)
      throw new ExitError(
        USAGE_EXIT,
        "branch name contains control characters",
      );
  }
}

async function verifyCommitOid(
  root: string,
  ref: string,
  deadlineMs: number,
  signal?: AbortSignal,
): Promise<string | null> {
  const probe = await runGit(
    [
      ...COMMON_GIT_FLAGS,
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      `${ref}^{commit}`,
    ],
    { cwd: root, deadlineMs, signal, allowFailure: true },
  );
  if (probe.status !== 0) return null;
  const oid = probe.stdout.trim();
  return FULL_OID.test(oid) ? oid : null;
}

async function resolveBranch(
  root: string,
  branch: string | undefined,
  deadlineMs: number,
  signal?: AbortSignal,
): Promise<{ name: string; oid: string }> {
  if (branch !== undefined) {
    validateExplicitBranch(branch);
    const oid = await verifyCommitOid(root, branch, deadlineMs, signal);
    if (oid === null)
      throw new ExitError(
        USAGE_EXIT,
        `cannot resolve branch or commit: ${branch}`,
      );
    return { name: branch, oid };
  }
  const lookup = { cwd: root, deadlineMs, signal };
  const remoteHead = await runGit(
    [
      ...COMMON_GIT_FLAGS,
      "symbolic-ref",
      "--quiet",
      "refs/remotes/origin/HEAD",
    ],
    { ...lookup, allowFailure: true },
  );
  const target = remoteHead.stdout.trim();
  const remotePrefix = "refs/remotes/origin/";
  if (remoteHead.status === 0 && target.startsWith(remotePrefix)) {
    const oid = await verifyCommitOid(root, target, deadlineMs, signal);
    if (oid !== null)
      return { name: target.slice("refs/remotes/".length), oid };
  }
  for (const name of ["main", "master"]) {
    const oid = await verifyCommitOid(
      root,
      `refs/heads/${name}`,
      deadlineMs,
      signal,
    );
    if (oid !== null) return { name, oid };
  }
  const local = await runGit(
    [
      ...COMMON_GIT_FLAGS,
      "for-each-ref",
      "--count=2",
      "--format=%(refname)",
      "refs/heads",
    ],
    lookup,
  );
  const ref = local.stdout.trim();
  if (ref !== "" && !ref.includes("\n")) {
    const oid = await verifyCommitOid(root, ref, deadlineMs, signal);
    if (oid !== null) return { name: ref.slice("refs/heads/".length), oid };
  }
  throw new ExitError(
    USAGE_EXIT,
    "cannot determine the integration branch from local refs; specify --branch",
  );
}

function prNumberOf(subject: string): string | null {
  const trailing = /\(#(\d+)\)\s*$/.exec(subject);
  if (trailing) return trailing[1] as string;
  const merged = /Merge pull request #(\d+)/.exec(subject);
  if (merged) return merged[1] as string;
  return null;
}

function commitTypeOf(subject: string): string | undefined {
  const match = /^([A-Za-z][A-Za-z0-9-]*)(?:\([^)]*\))?!?:\s/.exec(subject);
  return match ? (match[1] as string).toLowerCase() : undefined;
}

function unanimousCommitType(subjects: readonly string[]): string | undefined {
  const types = new Set<string>();
  for (const subject of subjects) {
    const found = commitTypeOf(subject);
    if (found !== undefined) types.add(found);
  }
  return types.size === 1 ? [...types][0] : undefined;
}

function revertTarget(subject: string, body: string): string | undefined {
  const text = `${subject}\n${body}`;
  const commit = /This reverts commit ([0-9a-fA-F]{7,64})/.exec(text);
  if (commit) return (commit[1] as string).toLowerCase();
  const line = /(?:^|\n)\s*Reverts?:?\s*(?:pr)?#(\d+)/i.exec(text);
  if (line) return `pr#${line[1]}`;
  return undefined;
}

function repairTarget(messages: readonly string[]): string | undefined {
  const statements = messages
    .map(parseRepairOrigin)
    .filter((result) => result.ok || result.problem.code !== "missing");
  if (statements.length > 0) {
    const statement = statements.length === 1 ? statements[0] : undefined;
    return statement?.ok && statement.origin.kind === "change"
      ? statement.origin.change
      : undefined;
  }
  const text = messages.join("\n");
  const line = /(?:^|\n)\s*(?:Repairs|Repair-For):\s*(.+)$/im.exec(text);
  if (!line) return undefined;
  const value = (line[1] as string).trim().split(/\s+/)[0] ?? "";
  return value === "" ? undefined : value;
}

function parseMetadataStream(output: string): CommitMeta[] {
  if (output === "") return [];
  const fields = output.split("\0");
  if (fields.pop() !== "")
    throw new ExitError(
      USAGE_EXIT,
      "malformed git log metadata stream: missing NUL terminator",
    );
  if (fields.length % 6 !== 0)
    throw new ExitError(
      USAGE_EXIT,
      "malformed git log metadata stream: unexpected field count",
    );
  const commits: CommitMeta[] = [];
  for (let i = 0; i < fields.length; i += 6) {
    const sha = (fields[i] as string).trim();
    const parentsRaw = (fields[i + 1] as string).trim();
    const ct = fields[i + 2] as string;
    const author = fields[i + 3] as string;
    const subject = fields[i + 4] as string;
    const body = fields[i + 5] as string;
    const seconds = Number(ct);
    if (!FULL_OID.test(sha) || !Number.isFinite(seconds))
      throw new ExitError(
        USAGE_EXIT,
        `malformed commit metadata record at index ${i / 6}`,
      );
    commits.push({
      sha,
      parents: parentsRaw === "" ? [] : parentsRaw.split(/\s+/),
      atMs: seconds * 1000,
      author,
      subject,
      body,
    });
  }
  return commits;
}

function buildMergeUnit(first: CommitMeta): PendingUnit {
  const n = prNumberOf(first.subject);
  const type = commitTypeOf(first.subject);
  const reverts = revertTarget(first.subject, first.body);
  return {
    id: n ? `pr#${n}` : `commit:${first.sha.slice(0, 12)}`,
    mergeCommit: first.sha,
    parentCommit: first.parents[0] ?? null,
    commits: [first.sha],
    mergedAt: first.atMs,
    author: first.author,
    mapping: "merge",
    subject: first.subject,
    ...(type ? { commitType: type } : {}),
    mergeMessage: `${first.subject}\n\n${first.body}`,
    ...(reverts ? { reverts } : {}),
  };
}

function buildPrGroupUnit(
  n: string,
  group: readonly CommitMeta[],
): PendingUnit {
  const first = group[0] as CommitMeta;
  const last = group[group.length - 1] as CommitMeta;
  const type = unanimousCommitType(group.map((c) => c.subject));
  const messages = [...group].reverse().map((c) => `${c.subject}\n\n${c.body}`);
  const reverts = revertTarget("", messages.join("\n"));
  const repairs = repairTarget(messages);
  return {
    id: `pr#${n}`,
    mergeCommit: last.sha,
    parentCommit: first.parents[0] ?? null,
    commits: group.map((c) => c.sha),
    mergedAt: last.atMs,
    author: last.author,
    mapping: group.length >= 2 ? "rebase" : "squash",
    subject: first.subject,
    ...(type ? { commitType: type } : {}),
    ...(reverts ? { reverts } : {}),
    ...(repairs ? { repairs } : {}),
  };
}

function buildDirectUnit(first: CommitMeta): PendingUnit {
  const type = commitTypeOf(first.subject);
  const reverts = revertTarget(first.subject, first.body);
  const repairs = repairTarget([`${first.subject}\n\n${first.body}`]);
  return {
    id: `commit:${first.sha.slice(0, 12)}`,
    mergeCommit: first.sha,
    parentCommit: first.parents[0] ?? null,
    commits: [first.sha],
    mergedAt: first.atMs,
    author: first.author,
    mapping: "direct",
    subject: first.subject,
    ...(type ? { commitType: type } : {}),
    ...(reverts ? { reverts } : {}),
    ...(repairs ? { repairs } : {}),
  };
}

function unitizeMetadata(records: readonly CommitMeta[]): PendingUnit[] {
  const units: PendingUnit[] = [];
  let i = 0;
  while (i < records.length) {
    const first = records[i] as CommitMeta;
    if (first.parents.length > 1) {
      units.push(buildMergeUnit(first));
      i++;
      continue;
    }
    const n = prNumberOf(first.subject);
    if (n === null) {
      units.push(buildDirectUnit(first));
      i++;
      continue;
    }
    const group: CommitMeta[] = [first];
    let j = i + 1;
    while (
      j < records.length &&
      (records[j] as CommitMeta).parents.length <= 1 &&
      prNumberOf((records[j] as CommitMeta).subject) === n
    ) {
      group.push(records[j] as CommitMeta);
      j++;
    }
    units.push(buildPrGroupUnit(n, group));
    i = j;
  }
  return units;
}

async function resolveMergeMetadata(
  root: string,
  units: readonly PendingUnit[],
  deadlineMs: number,
  signal?: AbortSignal,
): Promise<void> {
  for (const unit of units) {
    if (unit.mergeMessage === undefined || unit.parentCommit === null) continue;
    const res = await runGit(
      [
        ...COMMON_GIT_FLAGS,
        "log",
        "--no-merges",
        "--no-patch",
        "-z",
        "--format=%B",
        `${unit.parentCommit}..${unit.mergeCommit}`,
        "--",
      ],
      { cwd: root, deadlineMs, signal },
    );
    const messages = res.stdout.split("\0").filter((message) => message !== "");
    if (unit.commitType === undefined) {
      const inferred = unanimousCommitType(
        messages.map((message) => message.split("\n", 1)[0] ?? ""),
      );
      if (inferred !== undefined) unit.commitType = inferred;
    }
    const repairs = repairTarget([unit.mergeMessage, ...messages]);
    if (repairs !== undefined) unit.repairs = repairs;
  }
}

async function emptyTreeSha(
  root: string,
  deadlineMs: number,
  signal?: AbortSignal,
): Promise<string> {
  const res = await runGit(
    [...COMMON_GIT_FLAGS, "hash-object", "-t", "tree", "--stdin"],
    { cwd: root, input: "", deadlineMs, signal },
  );
  const sha = res.stdout.trim();
  if (!FULL_OID.test(sha))
    throw new ExitError(USAGE_EXIT, "could not compute empty tree object id");
  return sha;
}

function splitPatchByUnit(
  output: string,
  nonce: string,
  expectedShas: readonly string[],
): string[] {
  const marker = `\0${nonce}:`;
  const parts = output.split(marker);
  if (parts.length !== expectedShas.length + 1 || parts[0] !== "")
    throw new ExitError(
      USAGE_EXIT,
      "malformed git diff-tree patch stream: unit boundary mismatch",
    );
  const patches: string[] = [];
  for (let i = 0; i < expectedShas.length; i++) {
    const chunk = parts[i + 1] as string;
    const end = chunk.indexOf("\0");
    if (end === -1)
      throw new ExitError(
        USAGE_EXIT,
        "malformed git diff-tree patch stream: missing unit header terminator",
      );
    const sha = chunk.slice(0, end);
    if (sha !== expectedShas[i])
      throw new ExitError(
        USAGE_EXIT,
        `git diff-tree patch stream misaligned at ${expectedShas[i]}`,
      );
    patches.push(chunk.slice(end + 1));
  }
  return patches;
}

const DIFF_TREE = [...COMMON_GIT_FLAGS, "diff-tree", "-r", "-M"] as const;
const RAW_DIFF = ["--raw", "-z"] as const;
const PATCH_DIFF = [
  "--unified=0",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "-p",
] as const;

async function readInitialRebaseEdits(
  root: string,
  unit: PendingUnit,
  deadlineMs: number,
  signal?: AbortSignal,
): Promise<ChangeEdit[]> {
  // The initial unit has no parent commit. Compare its final tree with the
  // empty tree directly, outside the stream of commit/parent pairs.
  const emptyTree = await emptyTreeSha(root, deadlineMs, signal);
  const trees = [emptyTree, `${unit.mergeCommit}^{tree}`];
  const options = { cwd: root, deadlineMs, signal };
  const [raw, patch] = await Promise.all([
    runGit([...DIFF_TREE, ...RAW_DIFF, ...trees], options),
    runGit([...DIFF_TREE, ...PATCH_DIFF, ...trees], options),
  ]);
  const [entries = []] = parseRawDiffTree(
    `${unit.mergeCommit}\0${raw.stdout}`,
    [unit.mergeCommit],
  );
  return mergeRawAndPatch(entries, parsePatch(patch.stdout));
}

async function readUnitEdits(
  root: string,
  units: readonly PendingUnit[],
  deadlineMs: number,
  signal?: AbortSignal,
): Promise<ChangeEdit[][]> {
  const first = units[0];
  const initialRebase =
    first?.parentCommit === null && first.commits.length > 1 ? first : null;
  const batched = initialRebase === null ? units : units.slice(1);
  const edits =
    initialRebase === null
      ? []
      : [await readInitialRebaseEdits(root, initialRebase, deadlineMs, signal)];
  if (batched.length === 0) return edits;

  const stdinLines = batched.map((unit) =>
    unit.parentCommit === null
      ? unit.mergeCommit
      : `${unit.mergeCommit} ${unit.parentCommit}`,
  );
  const input = `${stdinLines.join("\n")}\n`;
  const expectedShas = batched.map((unit) => unit.mergeCommit);
  const nonce = randomBytes(16).toString("hex");
  const streamArgs = [...DIFF_TREE, "--stdin", "--always", "--root"];
  const options = { cwd: root, input, deadlineMs, signal };
  const [rawRes, patchRes] = await Promise.all([
    runGit([...streamArgs, ...RAW_DIFF], options),
    runGit(
      [...streamArgs, ...PATCH_DIFF, `--format=%x00${nonce}:%H%x00`],
      options,
    ),
  ]);
  const rawByUnit = parseRawDiffTree(rawRes.stdout, expectedShas);
  const patchesByUnit = splitPatchByUnit(patchRes.stdout, nonce, expectedShas);
  for (let index = 0; index < batched.length; index++) {
    edits.push(
      mergeRawAndPatch(
        rawByUnit[index] ?? [],
        parsePatch(patchesByUnit[index] ?? ""),
      ),
    );
  }
  return edits;
}

async function readSnapshotExclusions(
  root: string,
  snapshotOid: string,
  editsByUnit: readonly ChangeEdit[][],
  deadlineMs: number,
  signal?: AbortSignal,
): Promise<string[]> {
  const uniquePaths = new Set<string>();
  for (const edits of editsByUnit) {
    for (const edit of edits) {
      uniquePaths.add(edit.path);
      if (edit.oldPath !== undefined) uniquePaths.add(edit.oldPath);
    }
  }
  if (uniquePaths.size === 0) return [];
  const pathList = [...uniquePaths];
  const res = await runGit(
    [
      ...COMMON_GIT_FLAGS,
      "-c",
      "core.attributesFile=/dev/null",
      "check-attr",
      `--source=${snapshotOid}`,
      "--stdin",
      "-z",
      "linguist-generated",
      "linguist-vendored",
    ],
    {
      cwd: root,
      input: `${pathList.join("\0")}\0`,
      deadlineMs,
      signal,
    },
  );
  const tokens = res.stdout.split("\0");
  if (tokens.pop() !== "" || tokens.length % 3 !== 0)
    throw new ExitError(
      USAGE_EXIT,
      "malformed git check-attr -z output while reading snapshot attributes",
    );
  const excluded = new Set<string>();
  for (let i = 0; i < tokens.length; i += 3) {
    const filePath = tokens[i] as string;
    const value = tokens[i + 2] as string;
    if (value === "set" || value === "true") excluded.add(filePath);
  }
  return [...excluded].sort((a, b) => a.localeCompare(b));
}

function toChange(unit: PendingUnit, edits: ChangeEdit[]): Change {
  return {
    id: unit.id,
    mergeCommit: unit.mergeCommit,
    commits: unit.commits,
    mergedAt: unit.mergedAt,
    author: unit.author,
    mapping: unit.mapping,
    subject: unit.subject,
    edits,
    ...(unit.commitType !== undefined ? { commitType: unit.commitType } : {}),
    ...(unit.reverts !== undefined ? { reverts: unit.reverts } : {}),
    ...(unit.repairs !== undefined ? { repairs: unit.repairs } : {}),
  };
}

export async function readGitHistory(options: GitOptions): Promise<History> {
  const deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS;
  const repoPath = resolve(options.repo);
  await assertGitVersion(repoPath, deadlineMs, options.signal);
  const { root, label } = await resolveRepoRoot(
    repoPath,
    deadlineMs,
    options.signal,
  );
  await assertCompleteHistory(root, deadlineMs, options.signal);
  const branch = await resolveBranch(
    root,
    options.branch,
    deadlineMs,
    options.signal,
  );
  const metaRes = await runGit(
    [
      ...COMMON_GIT_FLAGS,
      "log",
      "--first-parent",
      "--reverse",
      "--no-patch",
      "-z",
      "--format=%H%x00%P%x00%ct%x00%an%x00%s%x00%b",
      branch.oid,
      "--",
    ],
    { cwd: root, deadlineMs, signal: options.signal },
  );
  const commits = parseMetadataStream(metaRes.stdout);
  if (commits.length > 0 && (commits[0] as CommitMeta).parents.length > 0)
    throw new ExitError(
      USAGE_EXIT,
      "incomplete first-parent history: earliest commit still has a parent",
    );
  const allUnits = unitizeMetadata(commits);
  const last = allUnits.findLastIndex((unit) => unit.mergedAt <= options.until);
  const replay = allUnits.slice(0, last + 1);
  const inCohort = (unit: PendingUnit) =>
    unit.mergedAt <= options.until &&
    (options.since === undefined || unit.mergedAt >= options.since);
  await resolveMergeMetadata(
    root,
    replay.filter((unit) => unit.mergedAt <= options.until),
    deadlineMs,
    options.signal,
  );
  const editsByUnit = await readUnitEdits(
    root,
    replay,
    deadlineMs,
    options.signal,
  );
  const snapshotOid = replay.at(-1)?.mergeCommit ?? branch.oid;
  const declaredLeftOutExactPaths = await readSnapshotExclusions(
    root,
    snapshotOid,
    editsByUnit,
    deadlineMs,
    options.signal,
  );
  const changes = replay.map((unit, index) => {
    const change = toChange(unit, editsByUnit[index] ?? []);
    if (!inCohort(unit)) change.replayOnly = true;
    return change;
  });
  return {
    repository: options.repository ?? label,
    branch: branch.name,
    cut: options.until,
    changes,
    declaredLeftOutExactPaths,
  };
}

export { parsePatch };
