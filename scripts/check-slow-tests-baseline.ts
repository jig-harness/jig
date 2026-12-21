// Scope: the slow-tests baseline (`.config/slow-tests-baseline.yaml`).
// Validates its format, checks that every listed file exists in the working
// tree, and enforces that the baseline can only shrink compared to the merge
// base: an entry added since then fails unless git recognises its file as the
// rename of a baselined one (the same entry at its new path, also when the
// base itself moved the file, followed through its later moves) or a
// `Ratchet-Loosen: slow-tests-baseline: <reason>` trailer accepts it, as the M1
// reference ratchet does for its counters. On a push event the trailer may also
// stand on any line of the pushed commit's message, which is where a squash
// merge carries the pull request's commit messages. Exit 1 on a finding, 2 when
// the baseline or required base commit cannot be read.
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cli } from "../lib/cli.ts";
import { isRecord } from "../lib/record.ts";
import {
  couldNotCheck,
  type Finding,
  oneLine,
  reportFindings,
} from "../lib/findings.ts";
import { trailers } from "../modules/M1-gates-enforcement-ladder/reference/ratchet/ratchet-common.ts";
import { checkBase } from "../plugin/shared/changelog/branches.ts";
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
):
  | { ok: true; stdout: string; stderr: string }
  | { ok: false; detail: string; code: number | null } {
  const result = Bun.spawnSync(["git", ...args], {
    cwd: root,
    env: withoutLeakyGitEnv(env),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode === 0)
    return {
      ok: true,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
    };
  const ended = result.signalCode
    ? `git was stopped by ${result.signalCode}`
    : `git exited ${result.exitCode}`;
  return {
    ok: false,
    detail: result.stderr.toString().trim() || ended,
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
  if (!listed.ok)
    return {
      error: `could not read HEAD's parents: ${listed.detail}`,
    };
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
    error: `could not check whether the merge's base parent ${first} descends from the event base ${base}: ${descends.detail}`,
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
    const why = `could not resolve merge-base with ${ref}: ${mergeBase.detail}`;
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
      error: `could not inspect ${SLOW_TESTS_BASELINE_FILE} at ${sha}: ${listed.detail}`,
    };
  if (!listed.stdout.trim()) return { text: null };
  const shown = gitOutput(
    root,
    ["show", `${sha}:${SLOW_TESTS_BASELINE_FILE}`],
    env,
  );
  if (!shown.ok)
    return {
      error: `could not read ${SLOW_TESTS_BASELINE_FILE} at ${sha}: ${shown.detail}`,
    };
  return { text: shown.stdout };
}

const TEST_FILE = /\.test\.tsx?$/;

/** Why `path` is not a regular file reached inside `root` without a symlink, or null when it is. */
function pathProblem(root: string, path: string): string | null {
  const parts = path.split("/");
  let at = root;
  for (const [index, part] of parts.entries()) {
    at = join(at, part);
    const stat = lstatSync(at, { throwIfNoEntry: false });
    if (stat === undefined) return `${path} does not exist`;
    if (stat.isSymbolicLink()) return `${path} is a symlink`;
    if (index === parts.length - 1 && !stat.isFile())
      return `${path} is not a regular file`;
  }
  return null;
}

/** Why `path` is not a tracked regular file in git, or null when it is. */
function trackedProblem(root: string, path: string, env: Env): string | null {
  const listed = gitOutput(root, ["ls-files", "-s", "-z", "--", path], env);
  if (!listed.ok)
    return `could not check whether ${path} is tracked: ${listed.detail}`;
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

/**
 * Paths renamed since the merge base, from the old path to the new one;
 * `complete` is false when git skipped pairing edited files because too many
 * files changed, so a rename it would have found may be missing.
 */
type Renames = { map: ReadonlyMap<string, string>; complete: boolean };

const NO_RENAMES: Renames = { map: new Map(), complete: true };

/** Candidate files git pairs exhaustively, set here so no git configuration lowers it. */
export const RENAME_LIMIT = 4000;

/**
 * Renames git detects between `sha` and the working tree. Only renames within
 * what git can pair are found (exact moves, and edits git still sees as the
 * same file); a moved file rewritten past recognition is an add and a delete.
 */
export function renamesSince(
  root: string,
  sha: string,
  env: Env,
  limit = RENAME_LIMIT,
): { renames: Renames } | { error: string } {
  const diffed = gitOutput(
    root,
    [
      "diff",
      "--name-status",
      "-z",
      "-M",
      `-l${limit}`,
      "--diff-filter=R",
      sha,
      "--",
    ],
    { ...env, LC_ALL: "C" },
  );
  if (!diffed.ok)
    return {
      error: `could not list renames since ${sha}: ${diffed.detail}`,
    };
  // `-z` output is `R<score>\0<old>\0<new>\0` per rename.
  const fields = diffed.stdout.split("\0");
  const map = new Map<string, string>();
  for (let i = 0; i + 2 < fields.length; i += 3) {
    const from = fields[i + 1];
    const to = fields[i + 2];
    if (from && to) map.set(from, to);
  }
  return {
    renames: {
      map,
      complete: !/rename detection was skipped/.test(diffed.stderr),
    },
  };
}

type RenamesResult = { renames: Renames } | { error: string };
type GetRenames = () => RenamesResult;

function missingRemedy(
  path: string,
  listed: ReadonlySet<string>,
  renames: Renames,
): string {
  const movedTo = renames.map.get(path);
  if (movedTo === undefined || !TEST_FILE.test(movedTo))
    return `remove ${path} from ${SLOW_TESTS_BASELINE_FILE}`;
  return listed.has(movedTo)
    ? `${path} was renamed to ${movedTo}, which ${SLOW_TESTS_BASELINE_FILE} already lists: remove the obsolete ${path} entry`
    : `${path} was renamed to ${movedTo}: change its path in ${SLOW_TESTS_BASELINE_FILE} to ${movedTo} in the same change`;
}

/** Findings for entries that do not name a tracked test file inside `root`. */
function missingFileFindings(
  root: string,
  entries: readonly SlowTestEntry[],
  getRenames: GetRenames,
  env: Env,
): { findings: Finding[]; errors: string[]; renameError?: string } {
  const findings: Finding[] = [];
  const errors: string[] = [];
  let renameError: string | undefined;
  const listed = new Set(entries.map((entry) => entry.path));
  for (const entry of entries) {
    const problem = fileProblem(root, entry.path, env);
    if (problem === null) continue;
    if (problem.startsWith("could not check whether ")) {
      errors.push(problem);
      continue;
    }
    const found = getRenames();
    if ("error" in found) renameError ??= found.error;
    const renames = "renames" in found ? found.renames : NO_RENAMES;
    findings.push({
      rule: RULE,
      file: SLOW_TESTS_BASELINE_FILE,
      problem,
      remedy: missingRemedy(entry.path, listed, renames),
    });
  }
  return {
    findings,
    errors,
    ...(renameError === undefined ? {} : { renameError }),
  };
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
 * The path HEAD holds the file of each base entry whose path HEAD no longer
 * holds, keyed by that final path: the commit that last touched the base path,
 * if it renamed the file (a move the base itself made reaches the branch
 * through a merge), followed through its later moves. A different file created
 * at a path the entry passed through does not inherit it, and a git error
 * carries nothing over, so the entry still counts as added.
 */
function baseMoves(
  root: string,
  base: readonly SlowTestEntry[],
  env: Env,
): Map<string, string> {
  const moved = new Map<string, string>();
  for (const { path } of base) {
    const hop = lastMove(root, path, env);
    const final = hop ? finalPath(root, hop.to, hop.sha, env) : null;
    if (final) moved.set(final, path);
  }
  return moved;
}

/**
 * Findings for entries added compared to the merge base's baseline. An entry
 * at the new path of a renamed baselined file is the same entry, once: the
 * old path must be gone from the baseline, or the rename covers nobody. The
 * same holds for an entry at the path a base move left a baselined file at.
 */
function addedEntryFindings(
  current: readonly SlowTestEntry[],
  base: readonly SlowTestEntry[],
  renames: Renames,
  moved: ReadonlyMap<string, string>,
): { finding: Finding; path: string }[] {
  const allowed = new Set(base.map((entry) => entry.path));
  const kept = new Set(current.map((entry) => entry.path));
  const claimed = new Set<string>();
  const sources = new Map([
    ...moved,
    ...[...renames.map].map(([from, to]): [string, string] => [to, from]),
  ]);
  const findings: { finding: Finding; path: string }[] = [];
  for (const entry of current) {
    if (allowed.has(entry.path)) continue;
    const from = sources.get(entry.path);
    if (
      from !== undefined &&
      allowed.has(from) &&
      !kept.has(from) &&
      !claimed.has(from)
    ) {
      claimed.add(from);
      continue;
    }
    findings.push({
      path: entry.path,
      finding: {
        rule: RULE,
        file: SLOW_TESTS_BASELINE_FILE,
        problem: `${entry.path} was added to the slow-tests baseline, which may only shrink`,
        remedy: `split ${entry.path} so it runs in 90s or less instead of adding it to ${SLOW_TESTS_BASELINE_FILE}`,
      },
    });
  }
  return findings;
}

/** The `Ratchet-Loosen` trailer values git parses from `paragraph` read as a trailer block of its own. */
function paragraphValues(paragraph: string, env: Env): string[] {
  // A leading subject line keeps git from reading the paragraph as one.
  const parsed = Bun.spawnSync(
    ["git", "interpret-trailers", "--only-trailers", "--only-input"],
    {
      env: withoutLeakyGitEnv(env),
      stdin: new TextEncoder().encode(`subject\n\n${paragraph}\n`),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  if (parsed.exitCode !== 0) return [];
  return parsed.stdout
    .toString()
    .split("\n")
    .map((line) => /^ratchet-loosen[ \t]*:(.*)$/i.exec(line)?.[1]?.trim() ?? "")
    .filter(Boolean);
}

/**
 * The trailer values git finds in a squash commit's message, which holds the
 * squashed commits' messages one after another, each trailer block its own
 * paragraph rather than the message's last.
 */
function squashedValues(
  root: string,
  sha: string,
  env: Env,
): { values: string[] } | { error: string } {
  const logged = gitOutput(
    root,
    ["log", "--format=%B%x00", `${sha}..HEAD`],
    env,
  );
  if (!logged.ok)
    return {
      error: `could not read the commit messages since ${sha}: ${logged.detail}`,
    };
  const values = logged.stdout
    .split("\0")
    .flatMap((message) => message.split(/\n[ \t]*\n/))
    .filter((paragraph) => /ratchet-loosen/i.test(paragraph))
    .flatMap((paragraph) => paragraphValues(paragraph, env));
  return { values };
}

/**
 * The names `Ratchet-Loosen: <name>: <reason>` trailers in the range
 * `sha..HEAD` accept: the trailers git parses from each message's last
 * paragraph and, with `squashed`, from any paragraph that git reads as a
 * trailer block of its own.
 */
function loosenNames(
  root: string,
  sha: string,
  squashed: boolean,
  env: Env,
): { names: Set<string> } | { error: string } {
  const logged = gitOutput(
    root,
    [
      "log",
      "--format=%(trailers:key=Ratchet-Loosen,valueonly,separator=%x0A)",
      `${sha}..HEAD`,
    ],
    env,
  );
  if (!logged.ok)
    return {
      error: `could not read the commit trailers since ${sha}: ${logged.detail}`,
    };
  const names = trailers(logged.stdout);
  if (!squashed) return { names };
  const found = squashedValues(root, sha, env);
  if ("error" in found) return found;
  for (const name of trailers(found.values.join("\n"))) names.add(name);
  return { names };
}

type BaseComparison = { findings: Finding[]; note: string } | { error: string };

/** What the merge base's baseline gives to compare with: its entries, or why there are none. */
type BaseState =
  | { sha: string; entries: readonly SlowTestEntry[] }
  | { note: string }
  | { error: string };

function loadBase(root: string, explicit: string | null, env: Env): BaseState {
  const base = resolveBaseCommit(root, explicit, env);
  if ("error" in base) return base;
  if ("skipped" in base)
    return { note: ` (shrink-only check skipped locally: ${base.skipped})` };
  const atBase = readAtBase(root, base.sha, env);
  if ("error" in atBase) return atBase;
  if (atBase.text === null)
    return {
      note: " (baseline introduced on this branch; shrink-only starts after merge)",
    };
  const parsedBase = readSlowTestsBaseline(atBase.text);
  if (parsedBase.problems.length)
    return {
      error: `base ${SLOW_TESTS_BASELINE_FILE} at ${base.sha} is malformed: ${parsedBase.problems[0]?.problem}`,
    };
  return { sha: base.sha, entries: parsedBase.entries };
}

const LOOSEN_TRAILER = `Ratchet-Loosen: ${RULE}: <reason>`;

function unrenamedAdditions(
  root: string,
  entries: readonly SlowTestEntry[],
  base: { sha: string; entries: readonly SlowTestEntry[] },
  getRenames: GetRenames,
  env: Env,
):
  | { added: { finding: Finding; path: string }[]; complete: boolean }
  | { error: string } {
  const allowed = new Set(base.entries.map((entry) => entry.path));
  if (entries.every((entry) => allowed.has(entry.path)))
    return { added: [], complete: true };
  const found = getRenames();
  if ("error" in found) return found;
  return {
    added: addedEntryFindings(
      entries,
      base.entries,
      found.renames,
      baseMoves(root, base.entries, env),
    ),
    complete: found.renames.complete,
  };
}

function incompleteRenamesError(added: readonly { path: string }[]): {
  error: string;
} {
  const plural = added.length === 1 ? "y" : "ies";
  const names = added.map(({ path }) => oneLine(path)).join(", ");
  return {
    error: `git skipped rename detection because more than ${RENAME_LIMIT} files changed, so ${added.length} added baseline entr${plural} (${names}) cannot be told from a move; split the change or add the commit trailer "${LOOSEN_TRAILER}" if a person asked for it`,
  };
}

function compareWithMergeBase(
  root: string,
  entries: readonly SlowTestEntry[],
  base: BaseState,
  getRenames: GetRenames,
  env: Env,
): BaseComparison {
  if ("error" in base) return base;
  if ("note" in base) return { findings: [], note: base.note };
  const checked = unrenamedAdditions(root, entries, base, getRenames, env);
  if ("error" in checked) return checked;
  if (checked.added.length === 0) return { findings: [], note: "" };
  const added = checked.added.map(({ finding }) => ({
    ...finding,
    remedy: `${finding.remedy}; only if a person asked for the addition, add the commit trailer "${LOOSEN_TRAILER}"`,
  }));
  const loosened = loosenNames(
    root,
    base.sha,
    env.GITHUB_EVENT_NAME === "push",
    env,
  );
  if ("error" in loosened) return loosened;
  if (!loosened.names.has(RULE)) {
    return checked.complete
      ? { findings: added, note: "" }
      : incompleteRenamesError(checked.added);
  }
  for (const finding of added)
    console.log(
      `${RULE}: LOOSENED with a Ratchet-Loosen trailer: ${oneLine(finding.problem)}`,
    );
  const plural = added.length === 1 ? "y" : "ies";
  return {
    findings: [],
    note: ` except ${added.length} entr${plural} accepted by a Ratchet-Loosen trailer`,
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
  const explicit = options.base ?? (env[BASE_ENV]?.trim() || null);
  const base = loadBase(root, explicit, env);
  let cachedRenames: RenamesResult | undefined;
  const getRenames: GetRenames = () => {
    cachedRenames ??=
      "sha" in base
        ? renamesSince(root, base.sha, env)
        : { renames: NO_RENAMES };
    return cachedRenames;
  };
  const checkedFiles = missingFileFindings(root, entries, getRenames, env);
  findings.push(...checkedFiles.findings);
  const compared =
    checkedFiles.renameError !== undefined
      ? { error: checkedFiles.renameError }
      : compareWithMergeBase(root, entries, base, getRenames, env);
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
