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
import type {
  RepairOrigin,
  RepairOriginResult,
} from "../../plugin/shared/repair-origin.ts";
import { type CommitMessage, readMessage } from "./commit-message.ts";
import { readGitRecords } from "./git-fields.ts";
import { repairOriginPullLink, repairRepositoryOf } from "./repair-origin.ts";
import {
  buildTargetResolver,
  type Change,
  type ChangeEdit,
  type History,
  isFixChange,
} from "./model.ts";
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

interface CommitMeta extends CommitMessage {
  sha: string;
  parents: string[];
  atMs: number;
  author: string;
}

interface PendingUnit extends Change {
  parentCommit: string | null;
  commits: string[];
  messages: readonly CommitMessage[];
}

interface OriginCorrection {
  note: Change;
  statement: RepairOriginResult;
}

export interface GitOptions {
  repo: string;
  branch?: string;
  until: number;
  since?: number;
  cohort?: ReadonlySet<string>;
  metadataOnly?: boolean;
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

function spawnGit(
  args: readonly string[],
  options: RunGitOptions,
  stop: AbortSignal,
) {
  try {
    return Bun.spawn(["git", ...args], {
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
}

async function collectGit<Output>(
  args: readonly string[],
  options: RunGitOptions,
  readStdout: (stream: ReadableStream<Uint8Array>) => Promise<Output>,
): Promise<{ status: number; stdout: Output }> {
  if (options.signal?.aborted)
    throw new ExitError(USAGE_EXIT, "git command cancelled");
  const stop = buildAbortSignal(options.deadlineMs, options.signal);
  const child = spawnGit(args, options, stop);
  const stdoutStream = child.stdout as ReadableStream<Uint8Array>;
  const stderrStream = child.stderr as ReadableStream<Uint8Array>;
  const [stdout, stderr, status] = await Promise.all([
    readStdout(stdoutStream).then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    ),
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
  if ("error" in stdout) throw stdout.error;
  return { status, stdout: stdout.value };
}

function runGit(args: readonly string[], options: RunGitOptions) {
  return collectGit(args, options, (stream) => new Response(stream).text());
}

function readGitMetadata<Parsed>(
  args: readonly string[],
  options: RunGitOptions,
  width: number,
  parse: (fields: readonly string[], index: number) => Parsed,
) {
  return collectGit(args, options, (stream) =>
    readGitRecords(stream, width, parse),
  );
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

function commitTypes(messages: readonly CommitMessage[]): Set<string> {
  const types = new Set<string>();
  for (const { commitType } of messages) {
    if (commitType !== undefined) types.add(commitType);
  }
  return types;
}

function originIssue(unit: Change, detail: string): void {
  unit.repairOriginIssues ??= [];
  unit.repairOriginIssues.push(detail);
}

function usableOrigin(
  unit: Change,
  statements: readonly RepairOriginResult[],
  earlierOrder: (target: string) => number | undefined,
): RepairOrigin | undefined {
  const [statement] = statements;
  if (!statement) return undefined;
  if (statements.length > 1 || !statement.ok) {
    const code = statement.ok ? "multiple" : statement.problem.code;
    const problem =
      statements.length > 1 || code === "multiple" ? "repeated" : code;
    originIssue(unit, `Repair-Origin: ${problem} statement`);
    return undefined;
  }
  const { origin } = statement;
  if (origin.kind !== "change" || earlierOrder(origin.change) !== undefined)
    return origin;
  originIssue(
    unit,
    `Repair-Origin: ${origin.change} does not name an earlier landed change`,
  );
  return undefined;
}

function usableLegacy(
  unit: Change,
  legacy: CommitMessage["legacyRepairs"],
  earlierOrder: (target: string) => number | undefined,
): RepairOrigin | undefined {
  const [first] = legacy;
  if (!first) return undefined;
  const repeated = legacy.some(
    ({ key, value }) =>
      key.toLowerCase() !== first.key.toLowerCase() || value !== first.value,
  );
  if (!repeated && earlierOrder(first.value) !== undefined)
    return { kind: "change", change: first.value, evidence: "" };
  originIssue(
    unit,
    repeated
      ? `${first.key}: repeated historical repair statement`
      : `${first.key}: ${first.value} does not name an earlier landed change`,
  );
  return undefined;
}

export function selectRepairOrigin(
  unit: Change & Pick<PendingUnit, "messages">,
  corrections: readonly OriginCorrection[],
  earlierOrder: (target: string) => number | undefined,
): void {
  const messages = unit.messages.filter(
    ({ commitType, origin }) =>
      commitType !== "chore" || origin.correctionTarget === undefined,
  );
  const modern = usableOrigin(
    unit,
    messages
      .map(({ origin }) => origin.statement)
      .filter(
        (statement) => statement.ok || statement.problem.code !== "missing",
      ),
    earlierOrder,
  );
  const legacy = usableLegacy(
    unit,
    messages.flatMap(({ legacyRepairs }) => legacyRepairs),
    earlierOrder,
  );

  // Named origins win. Within either tier use the fix's own evidence first,
  // then corrections in branch order. Equivalent statements agree.
  const statements = [
    modern,
    legacy,
    ...corrections.map(({ note, statement }) =>
      usableOrigin(note, [statement], earlierOrder),
    ),
  ];
  const chosen =
    statements.find((origin) => origin?.kind === "change") ??
    statements.find((origin) => origin !== undefined);
  const status =
    chosen?.kind ?? (unit.repairOriginIssues ? "malformed" : undefined);
  if (status) unit.repairOrigin = status;
  if (!chosen) return;
  if (chosen.kind === "change") {
    if (chosen === modern || chosen === legacy) unit.repairs = chosen.change;
    else unit.correctedRepair = chosen.change;
  }
  const value = (origin: RepairOrigin) =>
    origin.kind === "change" ? origin.change : origin.kind;
  const identity = (origin: RepairOrigin) =>
    origin.kind === "change" ? earlierOrder(origin.change) : origin.kind;
  const kept = identity(chosen);
  for (const other of statements) {
    if (!other || identity(other) === kept) continue;
    unit.repairOriginConflicts ??= [];
    unit.repairOriginConflicts.push({
      kept: value(chosen),
      passedOver: value(other),
    });
  }
}

function applyOriginCorrections(
  landed: readonly PendingUnit[],
  repository: string | undefined,
): void {
  const resolveTarget = buildTargetResolver(
    landed.map((change, order) => ({ change, order })),
  );
  const fixes = new Map<string, OriginCorrection[]>();
  for (const unit of landed) {
    unit.messages.forEach(({ commitType, origin }) => {
      const target = origin.correctionTarget;
      if (target === undefined) return;
      const corrections =
        target && commitType === "chore" ? fixes.get(target) : undefined;
      if (corrections)
        corrections.push({ note: unit, statement: origin.statement });
      else
        originIssue(
          unit,
          "Repair-Origin-For: expected one earlier landed fix ID on a chore commit",
        );
    });
    if (isFixChange(unit)) fixes.set(unit.mergeCommit, []);
  }
  landed.forEach((unit, index) => {
    selectRepairOrigin(unit, fixes.get(unit.mergeCommit) ?? [], (target) => {
      const { order } = resolveTarget(localRepairTarget(target, repository));
      return order !== undefined && order < index ? order : undefined;
    });
  });
}

function parseMetadataRecord(
  fields: readonly string[],
  index: number,
): CommitMeta {
  const [sha, parents, ct, author, subject, body] = fields as [
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  const seconds = Number(ct);
  if (!FULL_OID.test(sha) || !Number.isFinite(seconds))
    throw new ExitError(
      USAGE_EXIT,
      `malformed commit metadata record at index ${index}`,
    );
  return {
    sha,
    parents: parents === "" ? [] : parents.split(" "),
    atMs: seconds * 1000,
    author,
    ...readMessage(subject, body),
  };
}

function buildMergeUnit(first: CommitMeta): PendingUnit {
  const { prNumber: n, commitType: type } = first;
  const reverts = first.revertedCommit ?? first.revertedPr;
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
    messages: [first],
    ...(reverts ? { reverts } : {}),
  };
}

function buildPrGroupUnit(
  n: string,
  group: readonly CommitMeta[],
): PendingUnit {
  const first = group[0] as CommitMeta;
  const last = group[group.length - 1] as CommitMeta;
  const types = commitTypes(group);
  const type = types.size === 1 ? [...types][0] : undefined;
  const reverts =
    group.findLast(({ revertedCommit }) => revertedCommit !== undefined)
      ?.revertedCommit ??
    group.findLast(({ revertedPr }) => revertedPr !== undefined)?.revertedPr;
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
    ...(types.has("fix") && type !== "fix" ? { hasFixCommit: true } : {}),
    messages: group,
  };
}

function buildDirectUnit(first: CommitMeta): PendingUnit {
  const type = first.commitType;
  const reverts = first.revertedCommit ?? first.revertedPr;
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
    messages: [first],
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
    const n = first.prNumber;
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
      (records[j] as CommitMeta).prNumber === n
    ) {
      group.push(records[j] as CommitMeta);
      j++;
    }
    units.push(buildPrGroupUnit(n, group));
    i = j;
  }
  return units;
}

async function readMergeMessages(
  firstParent: string,
  mergeCommit: string,
  options: RunGitOptions,
): Promise<CommitMessage[]> {
  const { stdout } = await readGitMetadata(
    [
      ...COMMON_GIT_FLAGS,
      "log",
      "--reverse",
      "--topo-order",
      "--no-merges",
      "--no-patch",
      "-z",
      "--format=%s%x00%B",
      `${firstParent}..${mergeCommit}`,
      "--",
    ],
    options,
    2,
    ([subject = "", message = ""]) => readMessage(subject, message),
  );
  return stdout;
}

async function resolveMergeMetadata(
  root: string,
  units: readonly PendingUnit[],
  deadlineMs: number,
  signal?: AbortSignal,
): Promise<void> {
  const options = { cwd: root, deadlineMs, signal };
  for (const unit of units) {
    if (unit.mapping !== "merge" || unit.parentCommit === null) continue;
    const messages = await readMergeMessages(
      unit.parentCommit,
      unit.mergeCommit,
      options,
    );
    const types = commitTypes(messages);
    if (unit.commitType === undefined && types.size === 1) {
      const [inferred] = types;
      if (inferred !== undefined) unit.commitType = inferred;
    }
    if (types.has("fix") && unit.commitType !== "fix") unit.hasFixCommit = true;
    unit.messages = [...messages, ...unit.messages];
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

function localRepairTarget(
  raw: string,
  repository: string | undefined,
): string {
  const link = repairOriginPullLink(raw);
  return link && link.repository === repository ? `#${link.number}` : raw;
}

function toChange(
  unit: PendingUnit,
  edits: ChangeEdit[] | undefined,
  repairRepository: string | undefined,
): Change {
  const {
    parentCommit: _parentCommit,
    messages: _messages,
    ...metadata
  } = unit;
  const change: Change = metadata;
  if (change.repairs !== undefined)
    change.repairs = localRepairTarget(change.repairs, repairRepository);
  if (change.correctedRepair !== undefined)
    change.correctedRepair = localRepairTarget(
      change.correctedRepair,
      repairRepository,
    );
  if (edits !== undefined) change.edits = edits;
  return change;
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
  const metaRes = await readGitMetadata(
    [
      ...COMMON_GIT_FLAGS,
      "log",
      "--first-parent",
      "--reverse",
      "--no-patch",
      "-z",
      "--format=%H%x00%P%x00%ct%x00%an%x00%s%x00%B",
      branch.oid,
      "--",
    ],
    { cwd: root, deadlineMs, signal: options.signal },
    6,
    parseMetadataRecord,
  );
  const commits = metaRes.stdout;
  if (commits.length > 0 && (commits[0] as CommitMeta).parents.length > 0)
    throw new ExitError(
      USAGE_EXIT,
      "incomplete first-parent history: earliest commit still has a parent",
    );
  const allUnits = unitizeMetadata(commits);
  const last = allUnits.findLastIndex((unit) => unit.mergedAt <= options.until);
  const replay = allUnits.slice(0, last + 1);
  const inDates = (unit: PendingUnit) =>
    unit.mergedAt <= options.until &&
    (options.since === undefined || unit.mergedAt >= options.since);
  const cohort = options.cohort;
  if (cohort !== undefined) {
    const found = new Set(
      replay.filter(inDates).map((unit) => unit.mergeCommit),
    );
    const missing = [...cohort].find((commit) => !found.has(commit));
    if (missing !== undefined)
      throw new ExitError(
        USAGE_EXIT,
        `cohort commit ${missing} is not a landed change within the selected dates`,
      );
  }
  const remote = await runGit(
    [...COMMON_GIT_FLAGS, "config", "--local", "--get", "remote.origin.url"],
    { cwd: root, deadlineMs, signal: options.signal, allowFailure: true },
  );
  const repairRepository =
    remote.status === 0 ? repairRepositoryOf(remote.stdout.trim()) : undefined;
  const landed = replay.filter((unit) => unit.mergedAt <= options.until);
  await resolveMergeMetadata(root, landed, deadlineMs, options.signal);
  applyOriginCorrections(landed, repairRepository);
  const editsByUnit = options.metadataOnly
    ? []
    : await readUnitEdits(root, replay, deadlineMs, options.signal);
  const snapshotOid = replay.at(-1)?.mergeCommit ?? branch.oid;
  const declaredLeftOutExactPaths = await readSnapshotExclusions(
    root,
    snapshotOid,
    editsByUnit,
    deadlineMs,
    options.signal,
  );
  const changes = replay.map((unit, index) => {
    const change = toChange(unit, editsByUnit[index], repairRepository);
    if (
      !inDates(unit) ||
      (cohort !== undefined && !cohort.has(unit.mergeCommit))
    )
      change.replayOnly = true;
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
