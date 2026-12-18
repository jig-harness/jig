// Scope: the slow-tests baseline (`.config/slow-tests-baseline.yaml`).
// Validates its format, checks that every listed file exists in the working
// tree, and enforces that the baseline can only shrink compared to the merge
// base (adding any new file entry fails; an entry whose file git records as
// renamed may follow it to its new path). Exit 1 on a finding, 2 when the
// baseline or required base commit cannot be read.
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cli } from "../lib/cli.ts";
import { isRecord } from "../lib/record.ts";
import {
  couldNotCheck,
  type Finding,
  reportFindings,
} from "../lib/findings.ts";
import { checkBase } from "../plugin/skills/changelog/scripts/branches.ts";
import { withoutLeakyGitEnv } from "../plugin/shared/guarded-git-spawn.ts";
import {
  readSlowTestsBaseline,
  SLOW_TESTS_BASELINE_FILE,
  type SlowTestEntry,
} from "./test-durations.ts";

export const BASE_ENV = "JIG_SLOW_TESTS_BASE";
const RULE = "slow-tests-baseline";

type Env = Record<string, string | undefined>;

function gitOutput(
  root: string,
  args: string[],
  env: Env,
): { ok: true; stdout: string } | { ok: false; stderr: string; code: number } {
  const result = Bun.spawnSync(["git", ...args], {
    cwd: root,
    env: withoutLeakyGitEnv(env),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode === 0)
    return { ok: true, stdout: result.stdout.toString() };
  return {
    ok: false,
    stderr: result.stderr.toString().trim(),
    code: result.exitCode,
  };
}

const COMMIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ZERO_SHA = /^0+$/;

/** The event payload at `GITHUB_EVENT_PATH`, when this is a push or pull request event. */
function eventPayload(
  env: Env,
):
  | { name: "pull_request" | "push"; payload: unknown }
  | { error: string }
  | null {
  const name = env.GITHUB_EVENT_NAME;
  if (name !== "pull_request" && name !== "push") return null;
  const path = env.GITHUB_EVENT_PATH;
  if (!path)
    return {
      error: `could not read the ${name} event payload: $GITHUB_EVENT_PATH is not set`,
    };
  let payload: unknown;
  try {
    payload = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return {
      error: `could not read the ${name} event payload ${path}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  return { name, payload };
}

/** The commit SHA in `value`, or why the event lacks one. */
function eventSha(
  value: unknown,
  what: string,
): { sha: string } | { error: string } {
  if (typeof value !== "string" || !COMMIT_SHA.test(value))
    return {
      error: `${what} (found ${JSON.stringify(value) ?? "nothing"})`,
    };
  return { sha: value };
}

/** The base parent of HEAD when HEAD is the forge's merge of `head` into a descendant of `base`; null when it is not. */
function mergeParent(
  root: string,
  base: string,
  head: unknown,
  env: Env,
): { sha: string } | { error: string } | null {
  if (typeof head !== "string" || !COMMIT_SHA.test(head)) return null;
  const listed = gitOutput(
    root,
    ["rev-list", "--parents", "-n", "1", "HEAD"],
    env,
  );
  if (!listed.ok) return null;
  const [, first, second, ...more] = listed.stdout.trim().split(" ");
  if (first === undefined || second !== head || more.length > 0) return null;
  const descends = gitOutput(
    root,
    ["merge-base", "--is-ancestor", base, first],
    env,
  );
  if (descends.ok) return { sha: first };
  if (descends.code === 1) return null;
  return {
    error: `could not check whether the merge's base parent ${first} descends from the event base ${base}: ${descends.stderr || `git exited ${descends.code}`}`,
  };
}

/**
 * The pull request event's comparison commit. A run checks out the merge of
 * the head into the base, whose first parent is the base it was merged into;
 * the event's base commit can be older than that parent, and compared with
 * it every change the base gained since would count as the pull request's.
 * When HEAD is not that merge, the event's base commit is what remains.
 */
function pullRequestCommit(
  root: string,
  payload: Record<string, unknown>,
  env: Env,
): { sha: string } | { error: string } {
  const pullRequest = payload.pull_request;
  const base = isRecord(pullRequest) ? pullRequest.base : undefined;
  const head = isRecord(pullRequest) ? pullRequest.head : undefined;
  const found = eventSha(
    isRecord(base) ? base.sha : undefined,
    "the pull_request event payload has no base commit SHA",
  );
  if ("error" in found) return found;
  const headSha = isRecord(head) ? head.sha : undefined;
  return mergeParent(root, found.sha, headSha, env) ?? found;
}

/** The push event's trusted pre-push tip, or the branch-creation initialization. */
function pushCommit(
  payload: Record<string, unknown>,
): { sha: string } | { skipped: string } | { error: string } {
  const before = payload.before;
  if (typeof before !== "string" || !COMMIT_SHA.test(before))
    return {
      error: `the push event payload has no pre-push commit SHA (found ${JSON.stringify(before) ?? "nothing"})`,
    };
  return ZERO_SHA.test(before)
    ? {
        skipped: "the push created its branch, so there is no previous commit",
      }
    : { sha: before };
}

/**
 * The immutable commit a CI event compares against: the base parent of a
 * pull request's merge, or a push's pre-push tip. A push that created its
 * branch has no previous commit, which is an initialization to state plainly.
 */
function eventCommit(
  root: string,
  env: Env,
): { sha: string } | { skipped: string } | { error: string } | null {
  const event = eventPayload(env);
  if (event === null || "error" in event) return event;
  if (!isRecord(event.payload))
    return { error: `the ${event.name} event payload is not an object` };
  return event.name === "pull_request"
    ? pullRequestCommit(root, event.payload, env)
    : pushCommit(event.payload);
}

/** The merge base of `ref` against HEAD, or why it could not be read. */
function mergedWith(
  root: string,
  ref: string,
  strict: boolean,
  env: Env,
): { sha: string } | { skipped: string } | { error: string } {
  const mergeBase = gitOutput(root, ["merge-base", ref, "HEAD"], env);
  if (!mergeBase.ok) {
    const why = `could not resolve merge-base with ${ref}: ${mergeBase.stderr || `git exited ${mergeBase.code}`}`;
    return strict ? { error: why } : { skipped: why };
  }
  const sha = mergeBase.stdout.trim();
  return sha ? { sha } : { error: `empty merge-base with ${ref}` };
}

/** The merge base of a branch or explicit base ref against HEAD. */
function mergeBaseFor(
  root: string,
  explicit: string | null,
  env: Env,
): { sha: string } | { skipped: string } | { error: string } {
  const strict = explicit !== null || env.CI === "true" || env.CI === "1";
  const ref = explicit || checkBase(root, null, env);
  if (!ref) {
    const why = "could not determine base branch for slow-tests baseline check";
    return strict ? { error: why } : { skipped: why };
  }
  return mergedWith(root, ref, strict, env);
}

/** Resolve the immutable comparison commit to check `.config/slow-tests-baseline.yaml` against. */
function resolveBaseCommit(
  root: string,
  explicit: string | null,
  env: Env,
): { sha: string } | { skipped: string } | { error: string } {
  if (explicit) return mergeBaseFor(root, explicit, env);
  return eventCommit(root, env) ?? mergeBaseFor(root, null, env);
}

/** Read `.config/slow-tests-baseline.yaml` at `sha`: text when present, null when absent at base. */
function readAtBase(
  root: string,
  sha: string,
  env: Env,
): { text: string | null } | { error: string } {
  // Check whether the file exists in the tree at `sha` before reading it, so a
  // real git error is never mistaken for a file that has not been added yet.
  const listed = gitOutput(
    root,
    ["ls-tree", "-z", sha, "--", SLOW_TESTS_BASELINE_FILE],
    env,
  );
  if (!listed.ok)
    return {
      error: `could not inspect ${SLOW_TESTS_BASELINE_FILE} at ${sha}: ${listed.stderr}`,
    };
  if (!listed.stdout.trim()) return { text: null };
  const shown = gitOutput(
    root,
    ["show", `${sha}:${SLOW_TESTS_BASELINE_FILE}`],
    env,
  );
  if (!shown.ok)
    return {
      error: `could not read ${SLOW_TESTS_BASELINE_FILE} at ${sha}: ${shown.stderr}`,
    };
  return { text: shown.stdout };
}

const TEST_FILE = /\.test\.tsx?$/;

/** Why `path` is not a regular file reached inside `root` without a symlink, or null when it is. */
function pathProblem(root: string, path: string): string | null {
  const parts = path.split("/");
  let at = root;
  for (const part of parts) {
    at = join(at, part);
    const stat = lstatSync(at, { throwIfNoEntry: false });
    if (stat === undefined) return `${path} does not exist`;
    if (stat.isSymbolicLink()) return `${path} is a symlink`;
    if (part === parts.at(-1) && !stat.isFile())
      return `${path} is not a regular file`;
  }
  return null;
}

/** Why `path` is not a tracked regular file in git, or null when it is. */
function trackedProblem(root: string, path: string, env: Env): string | null {
  const listed = gitOutput(root, ["ls-files", "-s", "-z", "--", path], env);
  if (!listed.ok)
    return `could not check whether ${path} is tracked: ${listed.stderr || `git exited ${listed.code}`}`;
  const tracked = listed.stdout
    .split("\0")
    .find((line) => line.endsWith(`\t${path}`));
  if (tracked === undefined) return `${path} is not tracked by git`;
  const mode = tracked.slice(0, 6);
  return mode === "100644" || mode === "100755"
    ? null
    : `${path} is not a regular file in git`;
}

/** Why `entry.path` is not a current test file inside `root`, or null when it is. */
function fileProblem(root: string, path: string, env: Env): string | null {
  const present = pathProblem(root, path);
  if (present !== null) return present;
  if (!TEST_FILE.test(path)) return `${path} is not a test file`;
  return trackedProblem(root, path, env);
}

/** Findings for entries that do not name a tracked test file inside `root`. */
function missingFileFindings(
  root: string,
  entries: readonly SlowTestEntry[],
  env: Env,
): { findings: Finding[]; errors: string[] } {
  const findings: Finding[] = [];
  const errors: string[] = [];
  for (const entry of entries) {
    const problem = fileProblem(root, entry.path, env);
    if (problem === null) continue;
    const remedy = `remove ${entry.path} from ${SLOW_TESTS_BASELINE_FILE}`;
    if (problem.startsWith("could not check whether ")) errors.push(problem);
    else
      findings.push({
        rule: RULE,
        file: SLOW_TESTS_BASELINE_FILE,
        problem,
        remedy,
      });
  }
  return { findings, errors };
}

type NameStatus = { status: string; from: string; to: string };

/**
 * The records of a `--name-status -z` listing, in order. A rename or copy
 * record names two paths, any other one path in `from`; a `git log` listing's
 * commit header fields are skipped.
 */
function nameStatusRecords(listing: string): NameStatus[] {
  const fields = listing.split("\0");
  const records: NameStatus[] = [];
  for (let at = 0; at < fields.length; ) {
    const status = (fields[at] ?? "").trim();
    if (!status || status.startsWith("\u0001")) {
      at += 1;
      continue;
    }
    const pair = /^[RC]\d*$/.test(status);
    records.push({
      status,
      from: fields[at + 1] ?? "",
      to: pair ? (fields[at + 2] ?? "") : "",
    });
    at += pair ? 3 : 2;
  }
  return records;
}

/** The targets git's rename detection pairs with each source in `sources`, from one `--name-status -z` listing. */
function renameTargets(
  listing: string,
  sources: ReadonlySet<string>,
): string[] {
  return nameStatusRecords(listing)
    .filter((r) => r.status.startsWith("R") && sources.has(r.from) && r.to)
    .map((r) => r.to);
}

/** The commit that last touched `path` and the path it moved it to, for a `path` HEAD no longer holds. */
function lastMove(
  root: string,
  path: string,
  env: Env,
): { to: string; sha: string } | null {
  if (gitOutput(root, ["cat-file", "-e", `HEAD:${path}`], env).ok) return null;
  const last = gitOutput(
    root,
    [
      "log",
      "-1",
      "--full-history",
      "--no-merges",
      "--topo-order",
      "--format=%H",
      "HEAD",
      "--",
      path,
    ],
    env,
  );
  const sha = last.ok ? last.stdout.trim() : "";
  if (!sha) return null;
  const change = gitOutput(
    root,
    ["diff", "-M", "--name-status", "-z", `${sha}^`, sha],
    env,
  );
  const to = change.ok
    ? renameTargets(change.stdout, new Set([path]))[0]
    : undefined;
  return to ? { to, sha } : null;
}

/**
 * The path HEAD holds the file at that sat at `path` after commit `sha`: each
 * later commit that renames the file moves it on, and a commit that deletes it
 * ends it. A different file created at a path the file left is never the file,
 * so only the final identity is returned, and null when the file is gone.
 */
function finalPath(
  root: string,
  path: string,
  sha: string,
  env: Env,
): string | null {
  const log = gitOutput(
    root,
    [
      "log",
      "--reverse",
      "--no-merges",
      "--full-history",
      "--topo-order",
      "-M",
      "--name-status",
      "-z",
      "--format=%x01%H",
      `${sha}..HEAD`,
    ],
    env,
  );
  if (!log.ok) return null;
  let current = path;
  for (const record of nameStatusRecords(log.stdout)) {
    if (record.from !== current) continue;
    if (record.status === "D") return null;
    if (record.status.startsWith("R") && record.to) current = record.to;
  }
  return gitOutput(root, ["cat-file", "-e", `HEAD:${current}`], env).ok
    ? current
    : null;
}

/**
 * The paths base entries moved to: a renamed test file keeps its entry under
 * its new path. A move is read from git's rename detection, between the
 * comparison commit and the working tree, and in the commit that last touched
 * each base path missing from HEAD (a move the base itself made), followed
 * through its later moves to the path HEAD holds the file at. A different file
 * created at a path the entry passed through does not inherit it. A git error
 * carries nothing over, so the entry still counts as added.
 */
function movedEntryPaths(
  root: string,
  baseSha: string,
  base: readonly SlowTestEntry[],
  env: Env,
): Set<string> {
  const sources = new Set(base.map((entry) => entry.path));
  const moved = new Set<string>();
  const sinceBase = gitOutput(
    root,
    ["diff", "-M", "--name-status", "-z", baseSha],
    env,
  );
  if (sinceBase.ok)
    for (const to of renameTargets(sinceBase.stdout, sources)) moved.add(to);
  for (const path of sources) {
    const hop = lastMove(root, path, env);
    const final = hop ? finalPath(root, hop.to, hop.sha, env) : null;
    if (final) moved.add(final);
  }
  return moved;
}

/** Findings for entries added compared to the merge base's baseline, other than moved ones. */
function addedEntryFindings(
  current: readonly SlowTestEntry[],
  base: readonly SlowTestEntry[],
  moved: ReadonlySet<string>,
): Finding[] {
  const allowed = new Set([...base.map((entry) => entry.path), ...moved]);
  const findings: Finding[] = [];
  for (const entry of current) {
    if (allowed.has(entry.path)) continue;
    findings.push({
      rule: RULE,
      file: SLOW_TESTS_BASELINE_FILE,
      problem: `${entry.path} was added to the slow-tests baseline, which may only shrink`,
      remedy: `split ${entry.path} so it runs in 90s or less instead of adding it to ${SLOW_TESTS_BASELINE_FILE}`,
    });
  }
  return findings;
}

type BaseComparison = { findings: Finding[]; note: string } | { error: string };

function compareWithMergeBase(
  root: string,
  entries: readonly SlowTestEntry[],
  explicit: string | null,
  env: Env,
): BaseComparison {
  const base = resolveBaseCommit(root, explicit, env);
  if ("error" in base) return base;
  if ("skipped" in base)
    return {
      findings: [],
      note: ` (shrink-only check skipped locally: ${base.skipped})`,
    };
  const atBase = readAtBase(root, base.sha, env);
  if ("error" in atBase) return atBase;
  if (atBase.text === null)
    return {
      findings: [],
      note: " (baseline introduced on this branch; shrink-only starts after merge)",
    };
  const parsedBase = readSlowTestsBaseline(atBase.text);
  if (parsedBase.problems.length)
    return {
      error: `base ${SLOW_TESTS_BASELINE_FILE} at ${base.sha} is malformed: ${parsedBase.problems[0]?.problem}`,
    };
  return {
    findings: addedEntryFindings(
      entries,
      parsedBase.entries,
      movedEntryPaths(root, base.sha, parsedBase.entries, env),
    ),
    note: "",
  };
}

/** Report each finding and unchecked entry, and answer the gate's exit status. */
function reportBaseline(
  compared: BaseComparison,
  findings: readonly Finding[],
  errors: readonly string[],
  env: Env,
): number {
  const reported =
    "findings" in compared
      ? [...findings, ...compared.findings]
      : [...findings];
  if (reported.length) reportFindings(reported, env);
  for (const error of errors) couldNotCheck(RULE, error, env);
  if ("error" in compared) {
    couldNotCheck(RULE, compared.error, env);
    return reported.length ? 1 : 2;
  }
  if (reported.length) return 1;
  return errors.length ? 2 : 0;
}

export function checkSlowTestsBaseline(
  root = ".",
  options: { base?: string | null; env?: Env } = {},
): number {
  const env = options.env ?? process.env;
  let raw: string;
  try {
    raw = readFileSync(join(root, SLOW_TESTS_BASELINE_FILE), "utf8");
  } catch (error) {
    return couldNotCheck(
      RULE,
      `${SLOW_TESTS_BASELINE_FILE}: ${String(error)}`,
      env,
    );
  }
  const { entries, problems } = readSlowTestsBaseline(raw);
  const findings: Finding[] = problems.map(({ where, problem }) => ({
    rule: RULE,
    file: SLOW_TESTS_BASELINE_FILE,
    problem: `${where}: ${problem}`,
    remedy: `follow the format ${SLOW_TESTS_BASELINE_FILE}'s header describes`,
  }));
  const checkedFiles = missingFileFindings(root, entries, env);
  findings.push(...checkedFiles.findings);
  const explicit = options.base ?? (env[BASE_ENV]?.trim() || null);
  const compared = compareWithMergeBase(root, entries, explicit, env);
  const status = reportBaseline(compared, findings, checkedFiles.errors, env);
  if (status !== 0 || "error" in compared) return status;
  console.log(
    `${RULE}: OK — ${entries.length} baselined slow test file(s), each exists and no entries were added${compared.note}`,
  );
  return 0;
}

if (import.meta.main)
  cli(() => {
    const args = process.argv.slice(2);
    let root = ".";
    let base: string | null = null;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === "--base") {
        const value = args[++i];
        if (!value)
          return couldNotCheck(
            RULE,
            "usage: check-slow-tests-baseline.ts [--base <ref>] [root]",
          );
        base = value;
      } else if (arg?.startsWith("--base=")) {
        const value = arg.slice("--base=".length);
        if (!value)
          return couldNotCheck(
            RULE,
            "usage: check-slow-tests-baseline.ts [--base <ref>] [root]",
          );
        base = value;
      } else if (arg) {
        root = arg;
      }
    }
    return checkSlowTestsBaseline(root, { base });
  });
